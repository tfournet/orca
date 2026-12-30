import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  copyGuardrailsIntoRepo,
  createTempTracker,
  gitText,
  initTestRepo,
  runCqInstaller
} from './test-repo-harness.mjs'

const temps = createTempTracker()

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
