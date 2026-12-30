import { execFileSync, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cleanGitEnv } from './git-commands.mjs'

export const CQ_DIR = import.meta.dirname
export const OUTER_REPO = path.resolve(CQ_DIR, '../../..')
export const OUTER_TOOLS = path.join(OUTER_REPO, '.git', 'cq-tools')

export function createTempTracker() {
  const dirs = []
  return {
    makeDir(prefix) {
      const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
      dirs.push(dir)
      return dir
    },
    cleanup() {
      while (dirs.length > 0) {
        rmSync(dirs.pop(), { recursive: true, force: true })
      }
    }
  }
}

export function gitText(cwd, args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd,
    env: { ...cleanGitEnv(process.env), ...extraEnv },
    encoding: 'utf8'
  }).trim()
}

export function gitRun(cwd, args, extraEnv = {}) {
  return spawnSync('git', args, {
    cwd,
    env: { ...cleanGitEnv(process.env), ...extraEnv },
    encoding: 'utf8'
  })
}

function writeFixtureFile(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
}

export function writeExecutableFile(filePath, content) {
  writeFixtureFile(filePath, content)
  chmodSync(filePath, 0o755)
}

export async function withPathDir(dir, run) {
  const { PATH } = process.env
  process.env.PATH = `${dir}${path.delimiter}${PATH}`
  try {
    return await run()
  } finally {
    process.env.PATH = PATH
  }
}

export async function withNpmExecpath(value, run) {
  const { npm_execpath } = process.env
  process.env.npm_execpath = value
  try {
    return await run()
  } finally {
    if (npm_execpath === undefined) {
      delete process.env.npm_execpath
    } else {
      process.env.npm_execpath = npm_execpath
    }
  }
}

export async function withFakePnpmOnPath(dir, run) {
  return withPathDir(dir, () => withNpmExecpath('', run))
}

const PNPM_CLI_RESOLVER = path.join(
  'config',
  'scripts',
  'tool-invocation',
  'pnpm-cli-invocation.mjs'
)

export function copyPnpmCliInvocationIntoRepo(repoDir) {
  writeFixtureFile(
    path.join(repoDir, PNPM_CLI_RESOLVER),
    readFileSync(path.join(OUTER_REPO, PNPM_CLI_RESOLVER), 'utf8')
  )
}

export function removePnpmCliInvocationFromRepo(repoDir) {
  rmSync(path.join(repoDir, PNPM_CLI_RESOLVER), { force: true })
}

export function runCqNode(cwd, scriptRel, args = [], extraEnv = {}) {
  const scriptName = path.basename(scriptRel)
  return spawnSync(process.execPath, [path.join(CQ_DIR, scriptName), ...args], {
    cwd,
    env: { ...cleanGitEnv(process.env), ...extraEnv },
    encoding: 'utf8'
  })
}

export function runCqInstaller(cwd, args = [], extraEnv = {}) {
  return spawnSync('sh', [path.join(CQ_DIR, 'install-hooks.sh'), ...args], {
    cwd,
    env: { ...cleanGitEnv(process.env), ...extraEnv },
    encoding: 'utf8'
  })
}

export function initTestRepo(dir, branch = 'main') {
  gitText(dir, ['init', '-b', branch])
  gitText(dir, ['config', 'user.name', 'Test User'])
  gitText(dir, ['config', 'user.email', 'test@example.invalid'])
}

export function copyGuardrailsIntoRepo(repoDir) {
  const destCq = path.join(repoDir, 'config', 'scripts', 'cq')
  mkdirSync(path.dirname(destCq), { recursive: true })
  cpSync(CQ_DIR, destCq, {
    recursive: true,
    filter: (src) =>
      !src.endsWith('.test.mjs') &&
      !src.endsWith('test-repo-harness.mjs') &&
      !src.includes('node_modules') &&
      !src.endsWith('baseline.json')
  })
  symlinkSync(OUTER_TOOLS, path.join(repoDir, '.git', 'cq-tools'))
}

const STAND_IN_VITEST = [
  "import { spawnSync } from 'node:child_process'",
  'const files = process.argv',
  '  .slice(2)',
  "  .filter((arg) => !arg.startsWith('--') && arg !== 'run' && !arg.endsWith('vitest.config.ts'))",
  "const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' })",
  'process.exit(result.status ?? 1)',
  ''
].join('\n')

const STAND_IN_SMOKE_TEST = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "test('guardrail tests are collected', () => {",
  "  assert.equal(typeof process.exit, 'function')",
  '})',
  ''
].join('\n')

export function addStandInRootRunner(repoDir) {
  const write = (relPath, content) => writeFixtureFile(path.join(repoDir, relPath), content)
  write('node_modules/vitest/vitest.mjs', STAND_IN_VITEST)
  write('config/vitest.config.ts', 'export default {}\n')
  write('config/scripts/workspace-package-build/build-workspace-packages.mjs', '')
  write('config/scripts/cq/smoke.test.mjs', STAND_IN_SMOKE_TEST)
  appendFileSync(path.join(repoDir, '.git', 'info', 'exclude'), 'node_modules/\n')
}

export function createBareAndWorkRepo(temps, prefix) {
  const bare = temps.makeDir(`${prefix}-bare-`)
  gitText(bare, ['init', '--bare', '-b', 'main'])
  const repo = temps.makeDir(`${prefix}-work-`)
  initTestRepo(repo)
  gitText(repo, ['remote', 'add', 'origin', bare])
  copyGuardrailsIntoRepo(repo)
  mkdirSync(path.join(repo, 'src'), { recursive: true })
  return { repo, bare }
}

export function finalizeSeededRepo(repo, commitMessage) {
  const writeRes = runCqNode(repo, 'config/scripts/cq/ratchet.mjs', ['--write-baseline'])
  if (writeRes.status !== 0) {
    throw new Error(`--write-baseline failed: ${writeRes.stderr}${writeRes.stdout}`)
  }
  gitText(repo, ['add', '.'])
  gitText(repo, ['commit', '-m', commitMessage])
  gitText(repo, ['push', '-u', 'origin', 'main'])
  const inst = runCqInstaller(repo)
  if (inst.status !== 0) {
    throw new Error(`install-hooks failed: ${inst.stderr}${inst.stdout}`)
  }
}
