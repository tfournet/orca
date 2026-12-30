import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BASELINE_PATH } from './settings.mjs'
import {
  addStandInRootRunner,
  copyGuardrailsIntoRepo,
  createTempTracker,
  gitRun,
  gitText,
  initTestRepo,
  runCqInstaller,
  runCqNode
} from './test-repo-harness.mjs'

const temps = createTempTracker()

function seedUpstreamSyncFixture() {
  const forkBare = temps.makeDir('cq-fork-bare-')
  gitText(forkBare, ['init', '--bare', '-b', 'main'])

  const repo = temps.makeDir('cq-sync-work-')
  initTestRepo(repo)
  gitText(repo, ['remote', 'add', 'origin', forkBare])
  gitText(repo, ['remote', 'add', 'upstream', 'https://github.com/stablyai/orca.git'])

  mkdirSync(path.join(repo, 'src'), { recursive: true })
  writeFileSync(path.join(repo, 'src', 'core.mjs'), 'export const core = 1\n')
  gitText(repo, ['add', '.'])
  gitText(repo, ['commit', '-m', 'common ancestor'])
  const ancestorSha = gitText(repo, ['rev-parse', 'HEAD'])

  gitText(repo, ['checkout', '-b', 'upstream-sim', ancestorSha])
  const marker = ['oxlint', 'disable-next-line'].join('-')
  writeFileSync(
    path.join(repo, 'src', 'upstream-feature.mjs'),
    `${[
      `// ${marker} no-unused-vars`,
      'export function upstreamComplex(a, b, c, d, e, f, g, h, i) {',
      '  let v = 0',
      '  if (a) v += 1',
      '  if (b) v += 2',
      '  if (c) v += 3',
      '  if (d) v += 4',
      '  if (e) v += 5',
      '  if (f) v += 6',
      '  if (g) v += 7',
      '  if (h) v += 8',
      '  if (i) v += 9',
      '  return v',
      '}'
    ].join('\n')}\n`
  )
  gitText(repo, ['add', '.'])
  gitText(repo, ['commit', '-m', 'upstream feature'])
  const upstreamMainSha = gitText(repo, ['rev-parse', 'HEAD'])
  gitText(repo, ['update-ref', 'refs/remotes/upstream/main', upstreamMainSha])

  gitText(repo, ['checkout', 'main'])
  gitText(repo, ['branch', '-D', 'upstream-sim'])
  copyGuardrailsIntoRepo(repo)
  addStandInRootRunner(repo)
  expect(runCqNode(repo, 'config/scripts/cq/ratchet.mjs', ['--write-baseline']).status).toBe(0)
  gitText(repo, ['add', '.'])
  gitText(repo, ['commit', '-m', 'fork guardrails and baseline'])
  gitText(repo, ['push', '-u', 'origin', 'main'])
  expect(runCqInstaller(repo).status).toBe(0)

  return { repo, forkBare, upstreamMainSha }
}

afterEach(() => temps.cleanup())

function acceptAndPushSyncBranch(repo, branchName, commitMessage) {
  const accept = runCqNode(repo, 'config/scripts/cq/ratchet.mjs', ['--accept-upstream'])
  expect(accept.status, accept.stderr + accept.stdout).toBe(0)
  gitText(repo, ['add', 'config/scripts/cq/baseline.json'])
  gitText(repo, ['commit', '-m', commitMessage])
  const pushRes = gitRun(repo, ['push', '-u', 'origin', branchName])
  expect(pushRes.status, pushRes.stderr + pushRes.stdout).toBe(0)
}

describe('upstream synchronization (A13)', () => {
  it('allows verified upstream-only increases after --accept-upstream and blocks extra fork increases', () => {
    const { repo, upstreamMainSha } = seedUpstreamSyncFixture()
    gitText(repo, ['checkout', '-b', 'sync-upstream'])
    gitText(repo, ['merge', '--no-ff', upstreamMainSha, '-m', 'sync upstream'])
    acceptAndPushSyncBranch(repo, 'sync-upstream', 'accept verified upstream baseline')

    const marker = ['eslint', 'disable-next-line'].join('-')
    writeFileSync(path.join(repo, 'src', 'fork-extra.mjs'), `// ${marker}\nexport const x = 1\n`)
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'fork extra suppression'])
    expect(gitRun(repo, ['push', 'origin', 'sync-upstream']).status).not.toBe(0)
  })

  it('supports rebasing fork commits onto verified upstream main', () => {
    const { repo, upstreamMainSha } = seedUpstreamSyncFixture()
    gitText(repo, ['checkout', '-b', 'rebased-sync'])
    gitText(repo, ['rebase', upstreamMainSha])
    acceptAndPushSyncBranch(repo, 'rebased-sync', 'accept rebased upstream baseline')
  })

  it('rejects a baseline raised alongside a rebase when fork main already has a baseline', () => {
    const { repo, upstreamMainSha } = seedUpstreamSyncFixture()
    gitText(repo, ['checkout', '-b', 'rebased-tamper'])
    gitText(repo, ['rebase', upstreamMainSha])
    const baselinePath = path.join(repo, BASELINE_PATH)
    const tampered = JSON.parse(readFileSync(baselinePath, 'utf8'))
    tampered.suppressions.total = 999
    writeFileSync(baselinePath, `${JSON.stringify(tampered, null, 2)}\n`)
    gitText(repo, ['add', BASELINE_PATH])
    gitText(repo, ['commit', '-m', 'raise baseline alongside rebase'])

    const pushRes = gitRun(repo, ['push', '-u', 'origin', 'rebased-tamper'])
    expect(pushRes.status).not.toBe(0)
    expect(`${pushRes.stderr}\n${pushRes.stdout}`).toMatch(
      /Proposed baseline raises suppressions\.total: 999/
    )
  })

  it('checks fork conflict resolutions instead of exempting conflicted files', () => {
    const { repo, upstreamMainSha } = seedUpstreamSyncFixture()
    // Create a conflicting fork edit on main and push it to origin/main.
    writeFileSync(path.join(repo, 'src', 'core.mjs'), 'export const core = 2\n')
    gitText(repo, ['add', 'src/core.mjs'])
    gitText(repo, ['commit', '-m', 'fork edits core'])
    gitText(repo, ['push', 'origin', 'main'])

    // Advance upstream/main with a conflicting change on src/core.mjs.
    gitText(repo, ['checkout', '-b', 'up-conflict', upstreamMainSha])
    writeFileSync(path.join(repo, 'src', 'core.mjs'), 'export const core = 3\n')
    gitText(repo, ['add', 'src/core.mjs'])
    gitText(repo, ['commit', '-m', 'upstream edits core'])
    const conflictUpSha = gitText(repo, ['rev-parse', 'HEAD'])
    gitText(repo, ['update-ref', 'refs/remotes/upstream/main', conflictUpSha])

    gitText(repo, ['checkout', '-b', 'sync-conflict', 'main'])
    gitText(repo, ['branch', '-D', 'up-conflict'])
    gitRun(repo, ['merge', '--no-commit', conflictUpSha])
    // Resolve conflict with an uncovered complex function — must NOT be exempted.
    writeFileSync(
      path.join(repo, 'src', 'core.mjs'),
      `${[
        'export function resolvedConflict(a, b, c) {',
        '  if (a > 0) {',
        '    if (b > 0) {',
        '      return a + b',
        '    }',
        '    return a',
        '  }',
        '  if (c > 0) {',
        '    return c',
        '  }',
        '  return 0',
        '}'
      ].join('\n')}\n`
    )
    gitText(repo, ['add', 'src/core.mjs'])
    gitText(repo, ['commit', '-m', 'merge upstream with complex conflict resolution'])
    expect(runCqNode(repo, 'config/scripts/cq/ratchet.mjs', ['--accept-upstream']).status).toBe(0)
    gitText(repo, ['add', 'config/scripts/cq/baseline.json'])
    gitText(repo, ['commit', '-m', 'accept baseline'])
    expect(gitRun(repo, ['push', '-u', 'origin', 'sync-conflict']).status).not.toBe(0)
  })

  it('grants no exemption for forged commit messages claiming merge upstream', () => {
    const { repo } = seedUpstreamSyncFixture()
    gitText(repo, ['checkout', '-b', 'forged-sync'])
    const marker = ['oxlint', 'disable-next-line'].join('-')
    writeFileSync(path.join(repo, 'src', 'forged.mjs'), `// ${marker}\nexport const f = 1\n`)
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'merge upstream'])

    expect(runCqNode(repo, 'config/scripts/cq/ratchet.mjs', ['--accept-upstream']).status).not.toBe(
      0
    )
    expect(gitRun(repo, ['push', '-u', 'origin', 'forged-sync']).status).not.toBe(0)
  })
})
