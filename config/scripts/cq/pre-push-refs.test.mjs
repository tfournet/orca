import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanGitEnv } from './git-commands.mjs'
import {
  parsePrePushStdin,
  resolveForkBase,
  validatePushedRefs,
  validateWorkingTreeClean
} from './pre-push-refs.mjs'
import { acquireWorktreeLock } from './worktree-lock.mjs'

const tempDirs = []
const ZERO_SHA = '0'.repeat(40)

function makeTempDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: cleanGitEnv(process.env),
    encoding: 'utf8'
  }).trim()
}

function createRepoWithTwoCommits() {
  const dir = makeTempDir('cq-refs-repo-')
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', 'Test User'])
  git(dir, ['config', 'user.email', 'test@example.invalid'])
  writeFileSync(path.join(dir, 'a.txt'), 'one\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'initial'])
  const baseSha = git(dir, ['rev-parse', 'HEAD'])
  git(dir, ['update-ref', 'refs/remotes/origin/main', baseSha])
  writeFileSync(path.join(dir, 'a.txt'), 'two\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'second'])
  const headSha = git(dir, ['rev-parse', 'HEAD'])
  return { dir, baseSha, headSha }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe('parsePrePushStdin', () => {
  it('parses valid refs, ignores blank lines, and detects delete-only pushes', () => {
    const shaA = 'a'.repeat(40)
    const shaB = 'b'.repeat(40)
    const parsed = parsePrePushStdin(`\nrefs/heads/main ${shaA} refs/heads/main ${shaB}\n\n`, 40)
    expect(parsed.deleteOnly).toBe(false)
    expect(parsed.pushedRefs).toHaveLength(1)
    expect(parsed.pushedRefs[0].localSha).toBe(shaA)
    expect(Object.isFrozen(parsed)).toBe(true)

    const del = parsePrePushStdin(`(delete) ${ZERO_SHA} refs/heads/old ${shaB}\n`, 40)
    expect(del.deleteOnly).toBe(true)
    expect(del.pushedRefs).toHaveLength(0)
  })

  it('rejects empty, malformed, short-hex, or invalid remote SHA input', () => {
    const shaA = 'a'.repeat(40)
    expect(() => parsePrePushStdin('', 40)).toThrow(/empty/i)
    expect(() => parsePrePushStdin('   \n\n', 40)).toThrow(/empty/i)
    expect(() => parsePrePushStdin(`refs/heads/main ${shaA} refs/heads/main\n`, 40)).toThrow(
      /four fields/i
    )
    expect(() =>
      parsePrePushStdin(`refs/heads/main deadbeef refs/heads/main ${shaA}\n`, 40)
    ).toThrow(/local sha/i)
    expect(() => parsePrePushStdin(`refs/heads/main ${shaA} refs/heads/main badsha\n`, 40)).toThrow(
      /remote sha/i
    )
  })
})

describe('validatePushedRefs and clean-tree enforcement', () => {
  it('accepts HEAD and annotated tags of HEAD, and rejects other commits including second refs', () => {
    const { dir, baseSha, headSha } = createRepoWithTwoCommits()
    git(dir, ['tag', '-a', 'v1.0.0', '-m', 'release', headSha])
    const tagOid = git(dir, ['rev-parse', 'v1.0.0'])

    const okHead = parsePrePushStdin(`refs/heads/main ${headSha} refs/heads/main ${baseSha}\n`, 40)
    expect(validatePushedRefs(dir, okHead, 'origin', '/tmp/bare.git').headSha).toBe(headSha)

    const okTag = parsePrePushStdin(`refs/tags/v1.0.0 ${tagOid} refs/tags/v1.0.0 ${ZERO_SHA}\n`, 40)
    expect(validatePushedRefs(dir, okTag, 'origin', '/tmp/bare.git').headSha).toBe(headSha)

    const secondRefWrong = parsePrePushStdin(
      `refs/heads/main ${headSha} refs/heads/main ${baseSha}\nrefs/heads/other ${baseSha} refs/heads/other ${ZERO_SHA}\n`,
      40
    )
    expect(() => validatePushedRefs(dir, secondRefWrong, 'origin', '/tmp/bare.git')).toThrow(
      /HEAD/i
    )
  })

  it('rejects pushes targeting upstream stablyai/orca without printing credentials', () => {
    const { dir, baseSha, headSha } = createRepoWithTwoCommits()
    const parsed = parsePrePushStdin(`refs/heads/main ${headSha} refs/heads/main ${baseSha}\n`, 40)
    expect(() =>
      validatePushedRefs(
        dir,
        parsed,
        'upstream',
        'https://user:super-secret@github.com/stablyai/orca.git'
      )
    ).toThrow(/stablyai\/orca/i)
    try {
      validatePushedRefs(
        dir,
        parsed,
        'upstream',
        'https://user:super-secret@github.com/stablyai/orca.git'
      )
    } catch (error) {
      expect(error.message).not.toContain('super-secret')
    }
  })

  it('rejects staged, unstaged, untracked (even with status.showUntrackedFiles=no), and assume-unchanged files', () => {
    const { dir } = createRepoWithTwoCommits()
    git(dir, ['config', 'status.showUntrackedFiles', 'no'])

    writeFileSync(path.join(dir, 'untracked.txt'), 'hi\n')
    expect(() => validateWorkingTreeClean(dir)).toThrow(/dirty|clean/i)
    rmSync(path.join(dir, 'untracked.txt'))

    writeFileSync(path.join(dir, 'a.txt'), 'unstaged\n')
    expect(() => validateWorkingTreeClean(dir)).toThrow(/dirty|clean/i)
    git(dir, ['add', 'a.txt'])
    expect(() => validateWorkingTreeClean(dir)).toThrow(/dirty|clean/i)
    git(dir, ['reset', '--hard', 'HEAD'])

    git(dir, ['update-index', '--assume-unchanged', 'a.txt'])
    expect(() => validateWorkingTreeClean(dir)).toThrow(/assume-unchanged/i)
    git(dir, ['update-index', '--no-assume-unchanged', 'a.txt'])

    expect(() => validateWorkingTreeClean(dir)).not.toThrow()
  })

  it('resolves fork base from origin/main, configured cq.forkBaseRef, or remote main SHA', () => {
    const { dir, baseSha, headSha } = createRepoWithTwoCommits()
    const feature = parsePrePushStdin(
      `refs/heads/feat ${headSha} refs/heads/feat ${ZERO_SHA}\n`,
      40
    )
    expect(resolveForkBase(dir, headSha, feature.pushedRefs).baseSha).toBe(baseSha)

    const missingRemoteSha = 'f'.repeat(40)
    const directMain = parsePrePushStdin(
      `refs/heads/main ${headSha} refs/heads/main ${missingRemoteSha}\n`,
      40
    )
    expect(() => resolveForkBase(dir, headSha, directMain.pushedRefs)).toThrow(/fetch/i)
  })
})

describe('worktree lock', () => {
  it('blocks a second concurrent acquisition and releases cleanly', () => {
    const { dir } = createRepoWithTwoCommits()
    const first = acquireWorktreeLock(dir)
    expect(() => acquireWorktreeLock(dir)).toThrow(/already running/i)
    first.release()
    const second = acquireWorktreeLock(dir)
    second.release()
  })
})
