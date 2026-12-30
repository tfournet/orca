import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanGitEnv } from './git-commands.mjs'
import {
  copyGuardrailsIntoRepo,
  createBareAndWorkRepo,
  createTempTracker,
  finalizeSeededRepo,
  gitRun,
  gitText,
  initTestRepo,
  runCqInstaller,
  writeExecutableFile
} from './test-repo-harness.mjs'

const temps = createTempTracker()

const HUSKY_RUNNER = [
  '#!/usr/bin/env sh',
  'n=$(basename "$0")',
  's="$(dirname "$0")/../$n"',
  '[ ! -f "$s" ] && exit 0',
  '[ "${HUSKY-}" = "0" ] && exit 0',
  'exec sh -e "$s" "$@"',
  ''
].join('\n')

function seedHuskyWorktreeFixture(prefix) {
  const { repo, bare } = createBareAndWorkRepo(temps, prefix)
  mkdirSync(path.join(repo, '.husky', '_'), { recursive: true })
  for (const hook of ['pre-commit', 'pre-push']) {
    writeFileSync(path.join(repo, '.husky', '_', hook), HUSKY_RUNNER, { mode: 0o755 })
    chmodSync(path.join(repo, '.husky', '_', hook), 0o755)
  }
  writeFileSync(path.join(repo, '.husky', '_', '.gitignore'), '*\n')
  gitText(repo, ['config', '--local', 'core.hooksPath', '.husky/_'])
  writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const value = 1\n')
  finalizeSeededRepo(repo, 'husky seed')
  return { repo, bare }
}

function seedFixtureRepo() {
  const dir = temps.makeDir('cq-install-repo-')
  initTestRepo(dir)
  copyGuardrailsIntoRepo(dir)
  gitText(dir, ['add', '.'])
  gitText(dir, ['commit', '-m', 'seed guardrails'])
  return dir
}

afterEach(() => temps.cleanup())

describe('install-hooks (A11)', () => {
  it('installs idempotently without Husky, forwards default hooks, and uninstalls cleanly', () => {
    const repo = seedFixtureRepo()
    const markerFile = path.join(repo, 'default-pre-commit-ran.txt')
    const defaultPreCommit = path.join(repo, '.git', 'hooks', 'pre-commit')
    writeFileSync(defaultPreCommit, `#!/bin/sh\necho ran > "${markerFile}"\n`, { mode: 0o755 })
    chmodSync(defaultPreCommit, 0o755)

    expect(runCqInstaller(repo).status).toBe(0)
    expect(gitText(repo, ['config', '--local', '--get', 'core.hooksPath'])).toBe(
      'config/scripts/cq/hooks'
    )
    expect(runCqInstaller(repo).status).toBe(0)
    expect(runCqInstaller(repo, ['--check']).status).toBe(0)

    writeFileSync(path.join(repo, 'hello.txt'), 'hi\n')
    gitText(repo, ['add', 'hello.txt'])
    gitText(repo, ['commit', '-m', 'verify forwarded pre-commit'])
    expect(existsSync(markerFile)).toBe(true)

    expect(runCqInstaller(repo, ['--uninstall']).status).toBe(0)
    expect(runCqInstaller(repo, ['--check']).status).not.toBe(0)
  })

  it('preserves Husky pre-commit, survives Husky reinstall, detects HUSKY=0, and works in linked worktrees', () => {
    const repo = seedFixtureRepo()
    mkdirSync(path.join(repo, '.husky', '_'), { recursive: true })
    const huskyMarker = path.join(repo, 'husky-pre-commit-ran.txt')
    writeFileSync(
      path.join(repo, '.husky', 'pre-commit'),
      `#!/bin/sh\necho husky > "${huskyMarker}"\n`,
      { mode: 0o755 }
    )
    writeFileSync(
      path.join(repo, '.husky', '_', 'pre-commit'),
      '#!/bin/sh\n[ "${HUSKY:-}" = "0" ] && exit 0\nsh "$(dirname "$0")/../pre-commit" "$@"\n',
      { mode: 0o755 }
    )
    writeFileSync(path.join(repo, '.husky', '_', '.gitignore'), '*\n')
    writeFileSync(
      path.join(repo, '.husky', '_', 'pre-push'),
      '#!/bin/sh\n[ "${HUSKY:-}" = "0" ] && exit 0\nsh "$(dirname "$0")/../pre-push" "$@"\n',
      { mode: 0o755 }
    )
    gitText(repo, ['add', '.husky/pre-commit'])
    gitText(repo, ['commit', '-m', 'add husky pre-commit'])
    gitText(repo, ['config', '--local', 'core.hooksPath', '.husky/_'])

    expect(runCqInstaller(repo).status).toBe(0)
    expect(gitText(repo, ['config', '--local', '--get', 'core.hooksPath'])).toBe('.husky/_')
    expect(existsSync(path.join(repo, '.husky', 'pre-push'))).toBe(true)
    expect(gitText(repo, ['status', '--porcelain'])).toBe('')

    writeFileSync(path.join(repo, 'trigger-husky.txt'), 'ok\n')
    gitText(repo, ['add', 'trigger-husky.txt'])
    gitText(repo, ['commit', '-m', 'verify husky pre-commit still runs'])
    expect(existsSync(huskyMarker)).toBe(true)
    rmSync(huskyMarker)

    expect(runCqInstaller(repo, ['--check']).status).toBe(0)
    expect(runCqInstaller(repo, ['--check'], { HUSKY: '0' }).status).not.toBe(0)

    gitText(repo, ['config', '--local', 'core.hooksPath', '.husky/_'])
    expect(runCqInstaller(repo, ['--check']).status).toBe(0)

    const wt = temps.makeDir('cq-linked-wt-')
    rmSync(wt, { recursive: true, force: true })
    gitText(repo, ['worktree', 'add', '-b', 'wt-branch', wt])
    mkdirSync(path.join(wt, '.husky'), { recursive: true })
    expect(runCqInstaller(wt).status).toBe(0)
    expect(runCqInstaller(wt).status).toBe(0)
    expect(runCqInstaller(wt, ['--check']).status).toBe(0)

    expect(runCqInstaller(repo, ['--uninstall']).status).toBe(0)
    expect(existsSync(path.join(repo, '.husky', 'pre-push'))).toBe(false)
    expect(existsSync(path.join(repo, '.husky', 'pre-commit'))).toBe(true)
    const excludeContent = readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8')
    expect(excludeContent).not.toContain('.husky/pre-push')
  })

  it('makes Git run the gate in a linked worktree that shares Husky hooksPath without a local runner', () => {
    const { repo } = seedHuskyWorktreeFixture('cq-husky-wt')
    const worktree = temps.makeDir('cq-husky-linked-')
    rmSync(worktree, { recursive: true, force: true })
    gitText(repo, ['worktree', 'add', '-b', 'wt-branch', worktree])
    const runnerPath = path.join(worktree, '.husky', '_', 'pre-push')
    expect(existsSync(runnerPath)).toBe(false)

    expect(runCqInstaller(worktree).status).toBe(0)
    expect(runCqInstaller(worktree).status).toBe(0)
    expect(runCqInstaller(worktree, ['--check']).status).toBe(0)
    expect(existsSync(runnerPath)).toBe(true)
    expect(gitText(worktree, ['status', '--porcelain'])).toBe('')

    const marker = ['oxlint', 'disable-next-line'].join('-')
    writeFileSync(path.join(worktree, 'src', 'sup.mjs'), `// ${marker}\nexport const s = 1\n`)
    gitText(worktree, ['add', '.'])
    gitText(worktree, ['commit', '-m', 'add suppression from worktree'])
    const pushRes = gitRun(worktree, ['push', '-u', 'origin', 'wt-branch'])
    expect(pushRes.status).not.toBe(0)
    expect(`${pushRes.stderr}\n${pushRes.stdout}`).toMatch(/suppressions total increased/)

    rmSync(runnerPath)
    const missingRunner = runCqInstaller(worktree, ['--check'])
    expect(missingRunner.status).not.toBe(0)
    expect(missingRunner.stderr).toMatch(/runs no pre-push hook/i)

    writeFileSync(runnerPath, HUSKY_RUNNER, { mode: 0o755 })
    chmodSync(runnerPath, 0o755)
    expect(runCqInstaller(worktree, ['--check']).status).toBe(0)
    expect(runCqInstaller(worktree, ['--uninstall']).status).toBe(0)
    expect(existsSync(path.join(worktree, '.husky', 'pre-push'))).toBe(false)
    expect(readFileSync(runnerPath, 'utf8')).toBe(HUSKY_RUNNER)
  })

  it('A11: --check fails when the Husky runner is not executable or does not forward to the guardrail hook', () => {
    const { repo } = seedHuskyWorktreeFixture('cq-husky-runner')
    const runnerPath = path.join(repo, '.husky', '_', 'pre-push')
    expect(runCqInstaller(repo, ['--check']).status).toBe(0)

    if (process.platform !== 'win32') {
      chmodSync(runnerPath, 0o644)
      const notExecutable = runCqInstaller(repo, ['--check'])
      expect(notExecutable.status).not.toBe(0)
      expect(notExecutable.stderr).toMatch(/not executable/i)
      chmodSync(runnerPath, 0o755)
    }

    writeFileSync(runnerPath, '#!/bin/sh\nexit 0\n')
    chmodSync(runnerPath, 0o755)
    const notForwarding = runCqInstaller(repo, ['--check'])
    expect(notForwarding.status).not.toBe(0)
    expect(notForwarding.stderr).toMatch(/forward/i)

    writeFileSync(runnerPath, HUSKY_RUNNER)
    chmodSync(runnerPath, 0o755)
    expect(runCqInstaller(repo, ['--check']).status).toBe(0)
  })

  it('A11: --check and install fail when the Husky runner masks the guardrail hook exit status', () => {
    const { repo } = seedHuskyWorktreeFixture('cq-husky-masking')
    const runnerPath = path.join(repo, '.husky', '_', 'pre-push')
    writeFileSync(runnerPath, '#!/bin/sh\nsh "$(dirname "$0")/../pre-push" "$@" || true\n')
    chmodSync(runnerPath, 0o755)

    const check = runCqInstaller(repo, ['--check'])
    expect(check.status).not.toBe(0)
    expect(check.stderr).toMatch(/exit status/i)
    const install = runCqInstaller(repo)
    expect(install.status).not.toBe(0)
    expect(install.stderr).toMatch(/exit status/i)
  })

  it('A11: loads without the pnpm resolver and fails closed, before running pnpm, when tools must be installed', () => {
    const repo = seedFixtureRepo()
    rmSync(path.join(repo, '.git', 'cq-tools'))
    const fakeBin = temps.makeDir('cq-install-bin-')
    writeExecutableFile(
      path.join(fakeBin, 'pnpm'),
      '#!/bin/sh\necho "pnpm must not run" >&2\nexit 1\n'
    )

    const res = spawnSync(
      process.execPath,
      [path.join(repo, 'config', 'scripts', 'cq', 'install-hooks.mjs')],
      {
        cwd: repo,
        env: {
          ...cleanGitEnv(process.env),
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
          npm_execpath: ''
        },
        encoding: 'utf8'
      }
    )
    expect(res.status).toBe(1)
    expect(res.stderr).toMatch(/pnpm-cli-invocation\.mjs/)
    expect(res.stderr).not.toMatch(/pnpm must not run/)
    expect(existsSync(path.join(repo, '.git', 'cq-tools'))).toBe(false)
  })

  it('refuses unknown custom hooksPath and unowned .husky/pre-push without altering anything', () => {
    const repo = seedFixtureRepo()
    gitText(repo, ['config', '--local', 'core.hooksPath', '.custom-hooks'])
    expect(runCqInstaller(repo).status).not.toBe(0)
    expect(gitText(repo, ['config', '--local', '--get', 'core.hooksPath'])).toBe('.custom-hooks')

    gitText(repo, ['config', '--local', 'core.hooksPath', '.husky/_'])
    mkdirSync(path.join(repo, '.husky'), { recursive: true })
    writeFileSync(path.join(repo, '.husky', 'pre-push'), '#!/bin/sh\necho custom\n', {
      mode: 0o755
    })
    expect(runCqInstaller(repo).status).not.toBe(0)
    expect(readFileSync(path.join(repo, '.husky', 'pre-push'), 'utf8')).toBe(
      '#!/bin/sh\necho custom\n'
    )
  })
})
