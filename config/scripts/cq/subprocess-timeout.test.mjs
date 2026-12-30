import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { collectCoverageForFiles } from './coverage-runner.mjs'
import { runDuplicateScan } from './duplicates.mjs'
import { dispatchPrePush } from './push-dispatcher.mjs'
import { runInstaller } from './install-hooks.mjs'
import {
  addStandInRootRunner,
  copyGuardrailsIntoRepo,
  createBareAndWorkRepo,
  createTempTracker,
  finalizeSeededRepo,
  gitText,
  initTestRepo,
  OUTER_TOOLS
} from './test-repo-harness.mjs'
import { resolveTools } from './tools-runtime.mjs'

vi.mock('./settings.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  SUBPROCESS_TIMEOUTS_MS: { git: 300, scan: 300, tests: 300, hook: 300, install: 300 }
}))

const temps = createTempTracker()
const HANG_MS = 3000

const HANGING_MODULE = `setTimeout(() => {}, ${HANG_MS})\n`
const HANGING_SCRIPT = `#!/bin/sh\nexec sleep ${HANG_MS / 1000}\n`

function writeExecutable(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
  chmodSync(filePath, 0o755)
}

function withPathDir(dir, run) {
  const { PATH } = process.env
  process.env.PATH = `${dir}${path.delimiter}${PATH}`
  try {
    return run()
  } finally {
    process.env.PATH = PATH
  }
}

function initPlainRepo(prefix) {
  const repo = temps.makeDir(prefix)
  initTestRepo(repo)
  symlinkSync(OUTER_TOOLS, path.join(repo, '.git', 'cq-tools'))
  return repo
}

afterEach(() => temps.cleanup())

describe('subprocess timeouts fail closed', () => {
  it('times out a hung git instead of blocking the push forever', async () => {
    const { repo } = createBareAndWorkRepo(temps, 'cq-timeout-git-')
    const fakeBin = temps.makeDir('cq-timeout-bin-')
    writeExecutable(path.join(fakeBin, 'git'), HANGING_SCRIPT)
    await expect(
      withPathDir(fakeBin, () => dispatchPrePush({ cwd: repo, rawStdin: 'refs/heads/main x\n' }))
    ).rejects.toThrow(/git rev-parse timed out after 300 ms/)
  })

  it('times out a hung duplicate scan', () => {
    const scanDir = temps.makeDir('cq-timeout-scan-')
    const hangModule = path.join(scanDir, 'hang.mjs')
    writeFileSync(hangModule, HANGING_MODULE)
    expect(() => runDuplicateScan(scanDir, { jscpdBin: hangModule }, scanDir)).toThrow(
      /jscpd timed out after 300 ms/
    )
  })

  it('times out a hung test runner in coverage collection', async () => {
    const repo = initPlainRepo('cq-timeout-tests-')
    writeFileSync(path.join(repo, 'hang.test.mjs'), HANGING_MODULE)
    await expect(
      collectCoverageForFiles({
        repoRoot: repo,
        tools: resolveTools(repo),
        testFiles: ['hang.test.mjs'],
        targetFiles: ['target.mjs']
      })
    ).rejects.toThrow(/Test runner step timed out after 300 ms/)
  })

  it('times out a hung guardrail test run and a hung chained pre-push hook', async () => {
    const { repo } = createBareAndWorkRepo(temps, 'cq-timeout-hook-')
    writeFileSync(
      path.join(repo, 'config', 'scripts', 'cq', 'dummy.test.mjs'),
      "import { it } from 'vitest'\nit('ok', () => {})\n"
    )
    addStandInRootRunner(repo)
    writeFileSync(path.join(repo, 'node_modules', 'vitest', 'vitest.mjs'), HANGING_MODULE)
    finalizeSeededRepo(repo, 'seed')

    gitText(repo, ['checkout', '-b', 'feat-timeout'])
    writeFileSync(path.join(repo, 'config', 'scripts', 'cq', 'notes.txt'), 'guardrail tests hang\n')
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'touch fixture'])
    const headSha = gitText(repo, ['rev-parse', 'HEAD'])
    const params = {
      cwd: repo,
      remoteName: 'origin',
      remoteUrl: gitText(repo, ['remote', 'get-url', 'origin']),
      rawStdin: `refs/heads/feat-timeout ${headSha} refs/heads/feat-timeout ${'0'.repeat(40)}\n`,
      runRatchet: () => ({ exitCode: 0 })
    }
    await expect(dispatchPrePush(params)).rejects.toThrow(/Guardrail tests timed out after 300 ms/)

    const chainedHook = path.join(repo, '.git', 'hooks', 'pre-push')
    writeExecutable(chainedHook, HANGING_SCRIPT)
    await expect(dispatchPrePush(params)).rejects.toThrow(
      /Chained pre-push hook timed out after 300 ms/
    )
  })

  it('times out a hung tool install', () => {
    const repo = temps.makeDir('cq-timeout-install-')
    initTestRepo(repo)
    copyGuardrailsIntoRepo(repo)
    rmSync(path.join(repo, '.git', 'cq-tools'))
    const fakeBin = temps.makeDir('cq-timeout-bin-')
    writeExecutable(path.join(fakeBin, 'pnpm'), HANGING_SCRIPT)
    expect(() => withPathDir(fakeBin, () => runInstaller(repo, []))).toThrow(
      /pnpm install timed out after 300 ms/
    )
  })
})
