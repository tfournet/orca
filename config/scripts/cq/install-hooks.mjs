import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveGitPath, resolveRepoRoot, runGit, runGitOrThrow } from './git-commands.mjs'
import {
  EMPTY_STDIN_REFUSAL,
  EXCLUDE_MARKER_END,
  EXCLUDE_MARKER_START,
  HOOK_OWNERSHIP_MARKER,
  HOOKS_DIR,
  SUBPROCESS_TIMEOUTS_MS,
  TOOLS_MANIFEST_DIR
} from './settings.mjs'
import { runSubprocess } from './subprocess.mjs'
import {
  areToolsReady,
  loadPnpmInvocation,
  resolveTools,
  toolsInstallDir
} from './tools-runtime.mjs'

const HUSKY_SHIM_ENTRY = '.husky/pre-push'
const HUSKY_RUNNER_ENTRY = '.husky/_/pre-push'

function huskyShimContent() {
  return `${[
    '#!/bin/sh',
    HOOK_OWNERSHIP_MARKER,
    'ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || {',
    "  printf 'cq pre-push: failed to resolve repository root\\n' >&2",
    '  exit 1',
    '}',
    `HOOK="$ROOT/${HOOKS_DIR}/pre-push"`,
    'if [ ! -f "$HOOK" ]; then',
    '  printf \'cq pre-push: missing %s\\n\' "$HOOK" >&2',
    '  exit 1',
    'fi',
    'exec sh "$HOOK" "$@"'
  ].join('\n')}\n`
}

function huskyRunnerContent() {
  return `${[
    '#!/bin/sh',
    HOOK_OWNERSHIP_MARKER,
    '[ "${HUSKY:-}" = "0" ] && exit 0',
    'exec sh -e "$(dirname "$0")/../pre-push" "$@"'
  ].join('\n')}\n`
}

function writeOwnedScript(filePath, content) {
  if (!existsSync(filePath) || readFileSync(filePath, 'utf8') !== content) {
    mkdirSync(path.dirname(filePath), { recursive: true })
    writeFileSync(filePath, content, { mode: 0o755 })
    chmodSync(filePath, 0o755)
  }
}

function isHuskyPath(hooksPath) {
  const normalized = hooksPath.replaceAll('\\', '/').replace(/\/+$/, '')
  return normalized === '.husky/_' || normalized.endsWith('/.husky/_')
}

function readEffectiveHooksPath(repoRoot) {
  const res = runGit(repoRoot, ['config', '--show-scope', '--get', 'core.hooksPath'])
  if (res.status !== 0 || !res.stdout.trim()) {
    return { scope: null, value: null }
  }
  const [scope, ...rest] = res.stdout.trim().split(/\s+/)
  return { scope, value: rest.join(' ') }
}

function readLocalHooksPath(repoRoot) {
  const res = runGit(repoRoot, ['config', '--local', '--get', 'core.hooksPath'])
  return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null
}

function isOwnedHook(filePath) {
  if (!existsSync(filePath)) {
    return false
  }
  return readFileSync(filePath, 'utf8').includes(HOOK_OWNERSHIP_MARKER)
}

function ensureHuskyShim(repoRoot) {
  const shimPath = path.join(repoRoot, HUSKY_SHIM_ENTRY)
  if (existsSync(shimPath) && !isOwnedHook(shimPath)) {
    throw new Error(
      `Existing ${HUSKY_SHIM_ENTRY} is not guardrail-owned. Integrate config/scripts/cq/hooks/pre-push manually (see config/scripts/cq/README.md).`
    )
  }
  writeOwnedScript(shimPath, huskyShimContent())
  writeExcludeEntries(repoRoot, [HUSKY_SHIM_ENTRY])
}

function ensureHuskyRunner(repoRoot) {
  const runnerPath = path.join(repoRoot, HUSKY_RUNNER_ENTRY)
  if (existsSync(runnerPath) && !isOwnedHook(runnerPath)) {
    return
  }
  writeOwnedScript(runnerPath, huskyRunnerContent())
  writeExcludeEntries(repoRoot, [HUSKY_SHIM_ENTRY, HUSKY_RUNNER_ENTRY])
}

function writeExcludeEntries(repoRoot, entries) {
  const excludePath = resolveGitPath(repoRoot, 'info/exclude')
  mkdirSync(path.dirname(excludePath), { recursive: true })
  const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : ''
  const block = `${[EXCLUDE_MARKER_START, ...entries, EXCLUDE_MARKER_END].join('\n')}\n`
  if (existing.includes(block)) {
    return
  }
  const cleaned = stripExcludeBlock(existing)
  const sep = cleaned.length > 0 && !cleaned.endsWith('\n') ? '\n' : ''
  writeFileSync(excludePath, `${cleaned}${sep}${block}`)
}

function stripExcludeBlock(text) {
  const start = text.indexOf(EXCLUDE_MARKER_START)
  if (start === -1) {
    return text
  }
  const end = text.indexOf(EXCLUDE_MARKER_END, start)
  if (end === -1) {
    return text
  }
  const after = end + EXCLUDE_MARKER_END.length
  const nextChar = text[after] === '\n' ? after + 1 : after
  return text.slice(0, start) + text.slice(nextChar)
}

function removeExcludeEntry(repoRoot) {
  const excludePath = resolveGitPath(repoRoot, 'info/exclude')
  if (!existsSync(excludePath)) {
    return
  }
  const existing = readFileSync(excludePath, 'utf8')
  const updated = stripExcludeBlock(existing)
  if (updated !== existing) {
    writeFileSync(excludePath, updated)
  }
}

function copyManifestFile(sourceDir, targetDir, fileName) {
  const src = path.join(sourceDir, fileName)
  if (!existsSync(src)) {
    throw new Error(`Missing tools manifest file: ${src}`)
  }
  copyFileSync(src, path.join(targetDir, fileName))
}

function copyToolsManifest(sourceDir, targetDir) {
  mkdirSync(targetDir, { recursive: true })
  for (const fileName of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
    copyManifestFile(sourceDir, targetDir, fileName)
  }
}

async function installIsolatedTools(repoRoot) {
  if (areToolsReady(repoRoot)) {
    return
  }
  const { command, prefixArgs, shell } = await loadPnpmInvocation(repoRoot)
  const targetDir = toolsInstallDir(repoRoot)
  copyToolsManifest(path.join(repoRoot, TOOLS_MANIFEST_DIR), targetDir)
  const corepackHome = process.env.COREPACK_HOME || path.join(os.homedir(), '.cache', 'corepack')
  const res = runSubprocess(
    command,
    [...prefixArgs, 'install', '--frozen-lockfile', '--ignore-scripts'],
    {
      cwd: targetDir,
      shell,
      env: { ...process.env, COREPACK_HOME: corepackHome },
      encoding: 'utf8',
      label: 'pnpm install',
      timeoutMs: SUBPROCESS_TIMEOUTS_MS.install
    }
  )
  if (res.status !== 0) {
    throw new Error(
      `Failed to install isolated tools in ${targetDir}: ${[res.stdout, res.stderr].filter(Boolean).join('').trim()}`
    )
  }
  resolveTools(repoRoot)
}

async function installHooks(repoRoot) {
  const effective = readEffectiveHooksPath(repoRoot)
  const huskyDirExists = existsSync(path.join(repoRoot, '.husky'))

  if (effective.value && isHuskyPath(effective.value)) {
    ensureHuskyShim(repoRoot)
    ensureHuskyRunner(repoRoot)
    verifyHuskyRunner(repoRoot, effective.value)
  } else if (!effective.value) {
    if (huskyDirExists) {
      ensureHuskyShim(repoRoot)
    }
    runGitOrThrow(repoRoot, ['config', '--local', 'core.hooksPath', HOOKS_DIR])
  } else if (effective.value === HOOKS_DIR) {
    if (huskyDirExists) {
      ensureHuskyShim(repoRoot)
    }
  } else {
    throw new Error(
      `Unknown core.hooksPath "${effective.value}" (${effective.scope}). Leaving configuration untouched; see config/scripts/cq/README.md for manual integration.`
    )
  }

  await installIsolatedTools(repoRoot)
  console.log('cq install-hooks: hooks and isolated tools are installed.')
}

function isExecutableFile(filePath) {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function probeHuskyRunner(repoRoot) {
  const viaShell = process.platform === 'win32'
  const probe = runSubprocess(
    viaShell ? 'sh' : HUSKY_RUNNER_ENTRY,
    viaShell ? [HUSKY_RUNNER_ENTRY] : [],
    {
      cwd: repoRoot,
      input: '',
      encoding: 'utf8',
      label: `Husky runner ${HUSKY_RUNNER_ENTRY}`,
      timeoutMs: SUBPROCESS_TIMEOUTS_MS.hook
    }
  )
  return { status: probe.status, output: `${probe.stdout}${probe.stderr}` }
}

function verifyHuskyRunner(repoRoot, hooksPathValue) {
  const runnerPath = path.join(repoRoot, HUSKY_RUNNER_ENTRY)
  if (!existsSync(runnerPath)) {
    throw new Error(
      `Husky is active (${hooksPathValue}) but ${HUSKY_RUNNER_ENTRY} is missing in this worktree, so Git runs no pre-push hook. Run: sh config/scripts/cq/install-hooks.sh`
    )
  }
  if (process.platform !== 'win32' && !isExecutableFile(runnerPath)) {
    throw new Error(
      `Husky is active (${hooksPathValue}) but ${HUSKY_RUNNER_ENTRY} is not executable, so Git ignores it. Run: chmod +x ${HUSKY_RUNNER_ENTRY}`
    )
  }
  const probe = probeHuskyRunner(repoRoot)
  if (!probe.output.includes(EMPTY_STDIN_REFUSAL)) {
    throw new Error(
      `Husky is active (${hooksPathValue}) but ${HUSKY_RUNNER_ENTRY} does not forward to ${HOOKS_DIR}/pre-push, so Git never runs the guardrails. Call sh "$(git rev-parse --show-toplevel)/${HOOKS_DIR}/pre-push" "$@" from it (see config/scripts/cq/README.md).`
    )
  }
  if (probe.status === null || probe.status === 0) {
    throw new Error(
      `Husky is active (${hooksPathValue}) but ${HUSKY_RUNNER_ENTRY} ran the guardrail hook and still exited ${probe.status ?? 'by signal'}, so Git ignores a refused push. End it with the hook's own exit status instead of a constant.`
    )
  }
}

function verifyHuskyCheck(repoRoot, hooksPathValue) {
  if (process.env.HUSKY === '0') {
    throw new Error(
      'HUSKY=0 is set in the environment; Husky hooks are disabled and guardrails will not run.'
    )
  }
  const shimPath = path.join(repoRoot, HUSKY_SHIM_ENTRY)
  if (!isOwnedHook(shimPath)) {
    throw new Error(
      `Husky is active (${hooksPathValue}) but guardrail-owned ${HUSKY_SHIM_ENTRY} is missing.`
    )
  }
  verifyHuskyRunner(repoRoot, hooksPathValue)
}

function checkHooks(repoRoot) {
  const effective = readEffectiveHooksPath(repoRoot)
  const prePushHook = path.join(repoRoot, HOOKS_DIR, 'pre-push')
  if (!existsSync(prePushHook)) {
    throw new Error(`Missing guardrail hook script: ${prePushHook}`)
  }

  if (effective.value && isHuskyPath(effective.value)) {
    verifyHuskyCheck(repoRoot, effective.value)
  } else if (effective.value !== HOOKS_DIR) {
    throw new Error(
      `Effective core.hooksPath (${effective.value ?? 'unset'}) will not run ${HOOKS_DIR}/pre-push.`
    )
  }

  resolveTools(repoRoot)
  console.log('cq install-hooks: ok (hooks and pinned tools verified).')
}

function uninstallHooks(repoRoot) {
  const localHooksPath = readLocalHooksPath(repoRoot)
  if (localHooksPath === HOOKS_DIR) {
    runGitOrThrow(repoRoot, ['config', '--local', '--unset', 'core.hooksPath'])
  }
  const shimPath = path.join(repoRoot, HUSKY_SHIM_ENTRY)
  if (isOwnedHook(shimPath)) {
    unlinkSync(shimPath)
  }
  const runnerPath = path.join(repoRoot, HUSKY_RUNNER_ENTRY)
  if (isOwnedHook(runnerPath)) {
    unlinkSync(runnerPath)
  }
  removeExcludeEntry(repoRoot)
  console.log('cq install-hooks: uninstalled guardrail-owned hooks and configuration.')
}

export async function runInstaller(cwd, argv) {
  const repoRoot = resolveRepoRoot(cwd)
  if (argv.includes('--check')) {
    checkHooks(repoRoot)
    return 0
  }
  if (argv.includes('--uninstall')) {
    uninstallHooks(repoRoot)
    return 0
  }
  if (argv.length > 0) {
    throw new Error(`Unknown option: ${argv.join(' ')}. Supported: --check, --uninstall`)
  }
  await installHooks(repoRoot)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = await runInstaller(process.cwd(), process.argv.slice(2))
  } catch (error) {
    console.error(`cq install-hooks: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
