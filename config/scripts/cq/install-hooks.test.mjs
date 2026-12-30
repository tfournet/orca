import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanGitEnv } from './git-commands.mjs'

const CQ_DIR = import.meta.dirname
const OUTER_TOOLS = path.resolve(CQ_DIR, '../../../.git/cq-tools')
const tempDirs = []

function makeTempDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function git(cwd, args, envExtra) {
  return execFileSync('git', args, {
    cwd,
    env: { ...cleanGitEnv(process.env), ...envExtra },
    encoding: 'utf8'
  }).trim()
}

function seedFixtureRepo() {
  const dir = makeTempDir('cq-install-repo-')
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', 'Test User'])
  git(dir, ['config', 'user.email', 'test@example.invalid'])
  const destCq = path.join(dir, 'config', 'scripts', 'cq')
  mkdirSync(path.dirname(destCq), { recursive: true })
  cpSync(CQ_DIR, destCq, {
    recursive: true,
    filter: (src) => !src.endsWith('.test.mjs') && !src.includes('node_modules')
  })
  symlinkSync(OUTER_TOOLS, path.join(dir, '.git', 'cq-tools'))
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'seed guardrails'])
  return dir
}

function runInstaller(cwd, args = [], envExtra = {}) {
  return spawnSync('sh', [path.join(cwd, 'config/scripts/cq/install-hooks.sh'), ...args], {
    cwd,
    env: { ...cleanGitEnv(process.env), ...envExtra },
    encoding: 'utf8'
  })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe('install-hooks (A11)', () => {
  it('installs idempotently without Husky, forwards default hooks, and uninstalls cleanly', () => {
    const repo = seedFixtureRepo()
    const markerFile = path.join(repo, 'default-pre-commit-ran.txt')
    const defaultPreCommit = path.join(repo, '.git', 'hooks', 'pre-commit')
    writeFileSync(defaultPreCommit, `#!/bin/sh\necho ran > "${markerFile}"\n`, { mode: 0o755 })
    chmodSync(defaultPreCommit, 0o755)

    const first = runInstaller(repo)
    expect(first.status).toBe(0)
    expect(git(repo, ['config', '--local', '--get', 'core.hooksPath'])).toBe(
      'config/scripts/cq/hooks'
    )

    const second = runInstaller(repo)
    expect(second.status).toBe(0)

    const checkOk = runInstaller(repo, ['--check'])
    expect(checkOk.status).toBe(0)

    writeFileSync(path.join(repo, 'hello.txt'), 'hi\n')
    git(repo, ['add', 'hello.txt'])
    git(repo, ['commit', '-m', 'verify forwarded pre-commit'])
    expect(existsSync(markerFile)).toBe(true)

    const uninstall = runInstaller(repo, ['--uninstall'])
    expect(uninstall.status).toBe(0)
    const afterCheck = runInstaller(repo, ['--check'])
    expect(afterCheck.status).not.toBe(0)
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
    git(repo, ['add', '.husky/pre-commit'])
    git(repo, ['commit', '-m', 'add husky pre-commit'])
    git(repo, ['config', '--local', 'core.hooksPath', '.husky/_'])

    expect(runInstaller(repo).status).toBe(0)
    expect(git(repo, ['config', '--local', '--get', 'core.hooksPath'])).toBe('.husky/_')
    expect(existsSync(path.join(repo, '.husky', 'pre-push'))).toBe(true)
    expect(git(repo, ['status', '--porcelain'])).toBe('')

    writeFileSync(path.join(repo, 'trigger-husky.txt'), 'ok\n')
    git(repo, ['add', 'trigger-husky.txt'])
    git(repo, ['commit', '-m', 'verify husky pre-commit still runs'])
    expect(existsSync(huskyMarker)).toBe(true)
    rmSync(huskyMarker)

    expect(runInstaller(repo, ['--check']).status).toBe(0)
    expect(runInstaller(repo, ['--check'], { HUSKY: '0' }).status).not.toBe(0)

    // Simulate Husky reinstalling itself (rewrites .husky/_ and sets core.hooksPath=.husky/_).
    writeFileSync(
      path.join(repo, '.husky', '_', 'pre-push'),
      '#!/bin/sh\n[ "${HUSKY:-}" = "0" ] && exit 0\nsh "$(dirname "$0")/../pre-push" "$@"\n',
      { mode: 0o755 }
    )
    git(repo, ['config', '--local', 'core.hooksPath', '.husky/_'])
    expect(runInstaller(repo, ['--check']).status).toBe(0)

    // Linked worktree installation is idempotent.
    const wt = makeTempDir('cq-linked-wt-')
    rmSync(wt, { recursive: true, force: true })
    git(repo, ['worktree', 'add', '-b', 'wt-branch', wt])
    mkdirSync(path.join(wt, '.husky'), { recursive: true })
    expect(runInstaller(wt).status).toBe(0)
    expect(runInstaller(wt).status).toBe(0)
    expect(runInstaller(wt, ['--check']).status).toBe(0)

    // Uninstall removes only guardrail-owned shim and exclude entry.
    expect(runInstaller(repo, ['--uninstall']).status).toBe(0)
    expect(existsSync(path.join(repo, '.husky', 'pre-push'))).toBe(false)
    expect(existsSync(path.join(repo, '.husky', 'pre-commit'))).toBe(true)
    const excludeContent = readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8')
    expect(excludeContent).not.toContain('.husky/pre-push')
  })

  it('refuses unknown custom hooksPath and unowned .husky/pre-push without altering anything', () => {
    const repo = seedFixtureRepo()
    git(repo, ['config', '--local', 'core.hooksPath', '.custom-hooks'])
    const resUnknown = runInstaller(repo)
    expect(resUnknown.status).not.toBe(0)
    expect(git(repo, ['config', '--local', '--get', 'core.hooksPath'])).toBe('.custom-hooks')

    git(repo, ['config', '--local', 'core.hooksPath', '.husky/_'])
    mkdirSync(path.join(repo, '.husky'), { recursive: true })
    writeFileSync(path.join(repo, '.husky', 'pre-push'), '#!/bin/sh\necho custom\n', {
      mode: 0o755
    })
    const resUnowned = runInstaller(repo)
    expect(resUnowned.status).not.toBe(0)
    expect(readFileSync(path.join(repo, '.husky', 'pre-push'), 'utf8')).toBe(
      '#!/bin/sh\necho custom\n'
    )
  })
})
