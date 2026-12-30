import { rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  parsePrePushStdin,
  resolveForkBase,
  validatePushedRefs,
  validateWorkingTreeClean
} from './pre-push-refs.mjs'
import { createTempTracker, gitText, initTestRepo } from './test-repo-harness.mjs'
import { acquireWorktreeLock } from './worktree-lock.mjs'

const temps = createTempTracker()
const ZERO_SHA = '0'.repeat(40)

function createRepoWithTwoCommits() {
  const dir = temps.makeDir('cq-refs-repo-')
  initTestRepo(dir)
  writeFileSync(path.join(dir, 'a.txt'), 'one\n')
  gitText(dir, ['add', '.'])
  gitText(dir, ['commit', '-m', 'initial'])
  const baseSha = gitText(dir, ['rev-parse', 'HEAD'])
  gitText(dir, ['update-ref', 'refs/remotes/origin/main', baseSha])
  writeFileSync(path.join(dir, 'a.txt'), 'two\n')
  gitText(dir, ['add', '.'])
  gitText(dir, ['commit', '-m', 'second'])
  const headSha = gitText(dir, ['rev-parse', 'HEAD'])
  return { dir, baseSha, headSha }
}

afterEach(() => temps.cleanup())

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
    gitText(dir, ['tag', '-a', 'v1.0.0', '-m', 'release', headSha])
    const tagOid = gitText(dir, ['rev-parse', 'v1.0.0'])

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

  it('rejects pushes targeting upstream stablyai/orca, including trailing-slash URLs, without printing credentials', () => {
    const { dir, baseSha, headSha } = createRepoWithTwoCommits()
    const parsed = parsePrePushStdin(`refs/heads/main ${headSha} refs/heads/main ${baseSha}\n`, 40)
    for (const remoteUrl of [
      'https://user:super-secret@github.com/stablyai/orca.git',
      'https://user:super-secret@github.com/stablyai/orca/',
      'ssh://git@github.com/stablyai/orca/'
    ]) {
      expect(() => validatePushedRefs(dir, parsed, 'upstream', remoteUrl)).toThrow(
        /stablyai\/orca/i
      )
      try {
        validatePushedRefs(dir, parsed, 'upstream', remoteUrl)
      } catch (error) {
        expect(error.message).not.toContain('super-secret')
      }
    }
  })

  it('rejects staged, unstaged, untracked (even with status.showUntrackedFiles=no), and assume-unchanged files', () => {
    const { dir } = createRepoWithTwoCommits()
    gitText(dir, ['config', 'status.showUntrackedFiles', 'no'])

    writeFileSync(path.join(dir, 'untracked.txt'), 'hi\n')
    expect(() => validateWorkingTreeClean(dir)).toThrow(/dirty|clean/i)
    rmSync(path.join(dir, 'untracked.txt'))

    writeFileSync(path.join(dir, 'a.txt'), 'unstaged\n')
    expect(() => validateWorkingTreeClean(dir)).toThrow(/dirty|clean/i)
    gitText(dir, ['add', 'a.txt'])
    expect(() => validateWorkingTreeClean(dir)).toThrow(/dirty|clean/i)
    gitText(dir, ['reset', '--hard', 'HEAD'])

    gitText(dir, ['update-index', '--assume-unchanged', 'a.txt'])
    expect(() => validateWorkingTreeClean(dir)).toThrow(/assume-unchanged/i)
    gitText(dir, ['update-index', '--no-assume-unchanged', 'a.txt'])

    gitText(dir, ['update-index', '--skip-worktree', 'a.txt'])
    expect(() => validateWorkingTreeClean(dir)).not.toThrow()
    writeFileSync(path.join(dir, 'a.txt'), 'diverged sparse file\n')
    expect(() => validateWorkingTreeClean(dir)).toThrow(/skip-worktree/i)
    gitText(dir, ['update-index', '--no-skip-worktree', 'a.txt'])
    gitText(dir, ['checkout', '--', 'a.txt'])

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
