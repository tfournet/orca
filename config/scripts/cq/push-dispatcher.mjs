import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  resolveGitCommonDir,
  resolveObjectHashLength,
  resolveRepoRoot,
  runGit
} from './git-commands.mjs'
import {
  checkDestinationNotUpstream,
  parsePrePushStdin,
  readPrePushStdin,
  resolveForkBase,
  validatePushedRefs
} from './pre-push-refs.mjs'
import { GUARDRAIL_DIR, HOOKS_DIR } from './settings.mjs'
import { resolveTools } from './tools-runtime.mjs'
import { acquireWorktreeLock } from './worktree-lock.mjs'

function isExecutableFile(filePath) {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findChainedPrePushHook(repoRoot) {
  const hooksPath = runGit(repoRoot, ['config', '--get', 'core.hooksPath'])
  const active = hooksPath.status === 0 ? hooksPath.stdout.trim() : ''
  if (active !== HOOKS_DIR) {
    return null
  }
  const candidate = path.join(resolveGitCommonDir(repoRoot), 'hooks', 'pre-push')
  if (!existsSync(candidate) || !isExecutableFile(candidate)) {
    return null
  }
  const ownHook = path.join(repoRoot, HOOKS_DIR, 'pre-push')
  if (existsSync(ownHook) && realpathSync(candidate) === realpathSync(ownHook)) {
    return null
  }
  return candidate
}

function runChainedPrePushHook(hookPath, repoRoot, remoteName, remoteUrl, rawStdin) {
  const args = []
  if (remoteName !== undefined) {
    args.push(remoteName)
  }
  if (remoteUrl !== undefined) {
    args.push(remoteUrl)
  }
  const result = spawnSync(hookPath, args, {
    cwd: repoRoot,
    input: rawStdin,
    stdio: ['pipe', 'inherit', 'inherit'],
    windowsHide: true
  })
  if (result.error && result.error.code !== 'EPIPE') {
    throw new Error(`Chained pre-push hook failed to start: ${result.error.message}`)
  }
  if (result.signal) {
    throw new Error(`Chained pre-push hook terminated by signal ${result.signal}`)
  }
  if (result.status !== 0) {
    throw new Error(`Chained pre-push hook exited with status ${result.status}`)
  }
}

function changedGuardrailFiles(repoRoot, baseSha, headSha) {
  const diff = runGit(repoRoot, [
    'diff',
    '--name-only',
    '-z',
    baseSha,
    headSha,
    '--',
    GUARDRAIL_DIR
  ])
  if (diff.error || diff.status !== 0) {
    throw new Error(`Failed to diff guardrail files: ${(diff.stderr || '').trim()}`)
  }
  return diff.stdout.split('\0').filter(Boolean)
}

function guardrailTestFilesInRepo(repoRoot) {
  const listed = runGit(repoRoot, ['ls-files', '-z', '--', `${GUARDRAIL_DIR}/*.test.mjs`])
  if (listed.error || listed.status !== 0) {
    throw new Error(`Failed to list guardrail test files: ${(listed.stderr || '').trim()}`)
  }
  return listed.stdout.split('\0').filter(Boolean)
}

function resolveGuardrailRunnerPaths(repoRoot) {
  const vitestBin = path.join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs')
  const configPath = path.join(repoRoot, 'config', 'vitest.config.ts')
  if (!existsSync(vitestBin) || !existsSync(configPath)) {
    throw new Error(
      'Guardrail files changed, but root Vitest runner is missing. Run pnpm install first.'
    )
  }
  return { vitestBin, configPath }
}

function defaultRunGuardrailTests(repoRoot, testFiles) {
  const { vitestBin, configPath } = resolveGuardrailRunnerPaths(repoRoot)
  const result = spawnSync(
    process.execPath,
    [vitestBin, 'run', '--config', configPath, '--maxWorkers=2', ...testFiles],
    {
      cwd: repoRoot,
      env: { ...process.env, ORCA_VITEST_ISOLATE_EVERY_FILE: '1' },
      stdio: 'inherit',
      windowsHide: true
    }
  )
  if (result.status !== 0) {
    throw new Error(`Guardrail tests failed with status ${result.status ?? result.signal}`)
  }
}

async function loadDefaultRatchetRunner(repoRoot) {
  const ratchetPath = path.join(repoRoot, GUARDRAIL_DIR, 'ratchet.mjs')
  if (!existsSync(ratchetPath)) {
    throw new Error(`Missing required ratchet module at ${ratchetPath}`)
  }
  const mod = await import(pathToFileURL(ratchetPath).href)
  if (typeof mod.runPushRatchet !== 'function') {
    throw new Error(`Ratchet module at ${ratchetPath} does not export runPushRatchet`)
  }
  return mod.runPushRatchet
}

async function maybeRunGuardrailTests(repoRoot, baseSha, headSha, context, customRunner) {
  const touchedGuardrails = changedGuardrailFiles(repoRoot, baseSha, headSha)
  if (touchedGuardrails.length === 0) {
    return
  }
  const testFiles = guardrailTestFilesInRepo(repoRoot)
  if (testFiles.length === 0) {
    throw new Error(
      `Guardrail files changed, but no guardrail test files (${GUARDRAIL_DIR}/*.test.mjs) were found.`
    )
  }
  const runTests = customRunner ?? defaultRunGuardrailTests
  await runTests(repoRoot, testFiles, context)
}

async function runLockedChecks(repoRoot, parsed, params) {
  const { headSha } = validatePushedRefs(repoRoot, parsed, params.remoteName, params.remoteUrl)
  const { baseSha, forkMainTip, baseSource } = resolveForkBase(repoRoot, headSha, parsed.pushedRefs)
  const tools = resolveTools(repoRoot)
  const runRatchet = params.runRatchet ?? (await loadDefaultRatchetRunner(repoRoot))
  const context = Object.freeze({
    repoRoot,
    headSha,
    baseSha,
    forkMainTip,
    baseSource,
    tools,
    parsedRefs: parsed
  })

  const ratchetResult = await runRatchet(context)
  if (ratchetResult && ratchetResult.exitCode !== 0) {
    return 1
  }
  await maybeRunGuardrailTests(repoRoot, baseSha, headSha, context, params.runGuardrailTests)

  if (typeof params.runExtraCheck === 'function') {
    const extraResult = await params.runExtraCheck(context)
    if (extraResult && extraResult.exitCode !== 0) {
      return 1
    }
  }
  return 0
}

export async function dispatchPrePush(params) {
  const repoRoot = resolveRepoRoot(params.cwd ?? process.cwd())
  const hashLength = resolveObjectHashLength(repoRoot)
  const parsed =
    params.rawStdin !== undefined
      ? parsePrePushStdin(params.rawStdin, hashLength)
      : readPrePushStdin(repoRoot, params.stdinStream ?? process.stdin)

  checkDestinationNotUpstream(repoRoot, params.remoteName, params.remoteUrl)

  const chainedHook = findChainedPrePushHook(repoRoot)
  if (chainedHook) {
    runChainedPrePushHook(
      chainedHook,
      repoRoot,
      params.remoteName,
      params.remoteUrl,
      parsed.rawStdin
    )
  }

  if (parsed.deleteOnly) {
    console.log('cq pre-push: delete-only push, skipping code checks.')
    return { exitCode: 0, parsed, skipped: true }
  }

  const lock = acquireWorktreeLock(repoRoot)
  try {
    const exitCode = await runLockedChecks(repoRoot, parsed, params)
    return { exitCode, parsed, skipped: false }
  } finally {
    lock.release()
  }
}

function formatErrorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

async function runCli() {
  const [remoteName, remoteUrl] = process.argv.slice(2)
  try {
    const result = await dispatchPrePush({
      cwd: process.cwd(),
      remoteName,
      remoteUrl
    })
    process.exitCode = result.exitCode
  } catch (error) {
    console.error(`cq pre-push: ${formatErrorMessage(error)}`)
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await runCli()
}
