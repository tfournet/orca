import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compareCounterLimits, parseBaselineJson } from './baseline.mjs'
import { dispatchPrePush } from './push-dispatcher.mjs'
import { runPushRatchet } from './ratchet.mjs'
import { BASELINE_PATH } from './settings.mjs'
import { resolveTools } from './tools-runtime.mjs'
import {
  addStandInRootRunner,
  createBareAndWorkRepo,
  createTempTracker,
  finalizeSeededRepo,
  gitRun,
  gitText,
  runCqInstaller,
  runCqNode
} from './test-repo-harness.mjs'

const temps = createTempTracker()

function seedRatchetFixture() {
  const { repo, bare } = createBareAndWorkRepo(temps, 'cq-ratchet')
  const cloneBlock = [
    'export function formatRecord(items, factor, offset) {',
    '  let total = 0',
    '  for (const item of items) {',
    '    const scaled = item.value * factor',
    '    total += scaled - offset',
    '  }',
    '  const rounded = Math.round(total * 100) / 100',
    '  return Math.max(0, rounded)',
    '}'
  ].join('\n')
  const marker = ['oxlint', 'disable-next-line'].join('-')
  writeFileSync(path.join(repo, 'src', 'dup-a.mjs'), `${cloneBlock}\n`)
  writeFileSync(path.join(repo, 'src', 'dup-b.mjs'), `${cloneBlock}\n`)
  writeFileSync(
    path.join(repo, 'src', 'suppressed.mjs'),
    `// ${marker} no-unused-vars\nexport const kept = 1\n`
  )
  writeFileSync(
    path.join(repo, 'src', 'legacy.mjs'),
    `${[
      'export function legacyComplex(a, b, c, d, e, f, g, h, i) {',
      '  let out = 0',
      '  if (a) out += 1',
      '  if (b) out += 2',
      '  if (c) out += 3',
      '  if (d) out += 4',
      '  if (e) out += 5',
      '  if (f) out += 6',
      '  if (g) out += 7',
      '  if (h) out += 8',
      '  if (i) out += 9',
      '  return out',
      '}',
      'export function simpleFn(x) {',
      '  if (x > 0) {',
      '    return x',
      '  }',
      '  return 0',
      '}'
    ].join('\n')}\n`
  )
  writeFileSync(
    path.join(repo, 'src', 'legacy.test.mjs'),
    `${[
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { simpleFn } from './legacy.mjs'",
      "test('simpleFn works', () => {",
      '  assert.equal(simpleFn(2), 2)',
      '  assert.equal(simpleFn(-1), 0)',
      '})'
    ].join('\n')}\n`
  )

  finalizeSeededRepo(repo, 'initial baseline')
  return { repo, bare }
}

afterEach(() => temps.cleanup())

describe('ratchet acceptance criteria (A1–A6)', () => {
  it('A1: clean unchanged tree passes and two runs produce identical metrics', () => {
    const { repo } = seedRatchetFixture()
    const baseline = JSON.parse(readFileSync(path.join(repo, BASELINE_PATH), 'utf8'))
    expect(baseline.schemaVersion).toBe(1)
    expect(baseline.duplicates.clones).toBeGreaterThanOrEqual(1)
    expect(baseline.suppressions.total).toBe(1)
    expect(baseline.crap.derivedFrom).toBe('complexity>=10')
    expect(baseline.crap.functions.some((fn) => fn.name === 'legacyComplex')).toBe(true)

    const first = runCqNode(repo, 'config/scripts/cq/ratchet.mjs')
    const second = runCqNode(repo, 'config/scripts/cq/ratchet.mjs')
    expect(first.status).toBe(0)
    expect(second.status).toBe(0)
    expect(first.stdout).toBe(second.stdout)

    const validDup = { clones: 0, duplicatedLines: 0, duplicatedTokens: 0 }
    for (const [payload, pattern] of [
      ['bad', /Invalid baseline JSON/],
      ['{"schemaVersion":99}', /schemaVersion/],
      [
        JSON.stringify({
          schemaVersion: 1,
          duplicates: {},
          suppressions: { total: 0, files: {} },
          crap: { threshold: 10, functions: [] }
        }),
        /duplicates/
      ],
      [
        JSON.stringify({
          schemaVersion: 1,
          duplicates: validDup,
          suppressions: { total: 0, files: { a: -1 } },
          crap: { threshold: 10, functions: [] }
        }),
        /suppressions/
      ],
      [
        JSON.stringify({
          schemaVersion: 1,
          duplicates: validDup,
          suppressions: { total: 0, files: {} },
          crap: { threshold: 10, functions: [{}] }
        }),
        /crap\.functions/
      ]
    ]) {
      expect(() => parseBaselineJson(payload, 'test')).toThrow(pattern)
    }
  })

  it('A2: adding a clone fails and each duplicate counter (clones, lines, tokens) is enforced independently', () => {
    const base = {
      duplicates: { clones: 1, duplicatedLines: 10, duplicatedTokens: 50 },
      suppressions: { total: 0, files: {} }
    }
    for (const delta of [
      { clones: 2, duplicatedLines: 10, duplicatedTokens: 50 },
      { clones: 1, duplicatedLines: 11, duplicatedTokens: 50 },
      { clones: 1, duplicatedLines: 10, duplicatedTokens: 51 }
    ]) {
      const verdict = compareCounterLimits(base, {
        duplicates: delta,
        suppressions: { total: 0, files: {} }
      })
      expect(verdict.failures).toHaveLength(1)
    }

    const { repo } = seedRatchetFixture()
    const extraClone = [
      'export function duplicateCalc(rows, rate, fee) {',
      '  let acc = 0',
      '  for (const row of rows) {',
      '    const part = row.amount * rate',
      '    acc += part + fee',
      '  }',
      '  return Math.floor(acc * 10) / 10',
      '}'
    ].join('\n')
    writeFileSync(path.join(repo, 'src', 'extra.test.mjs'), `${extraClone}\n`)
    writeFileSync(path.join(repo, 'config', 'scripts', 'cq', 'extra-dup.mjs'), `${extraClone}\n`)

    const res = runCqNode(repo, 'config/scripts/cq/ratchet.mjs')
    expect(res.status).toBe(1)
    expect(`${res.stderr}\n${res.stdout}`).toMatch(/clones|duplicatedLines|duplicatedTokens/i)
  })

  it('A3: adding a suppression fails; moving a suppression marker into a string passes', () => {
    const { repo } = seedRatchetFixture()
    const marker = ['eslint', 'disable-next-line'].join('-')
    writeFileSync(path.join(repo, 'src', 'added-sup.mjs'), `// ${marker}\nexport const v = 1\n`)
    expect(runCqNode(repo, 'config/scripts/cq/ratchet.mjs').status).toBe(1)

    writeFileSync(path.join(repo, 'src', 'added-sup.mjs'), `export const v = "// ${marker}"\n`)
    expect(runCqNode(repo, 'config/scripts/cq/ratchet.mjs').status).toBe(0)
  })

  it('A4: new or regressed CRAP >= 10 fails; unchanged legacy and pure rename pass', async () => {
    const { repo } = seedRatchetFixture()
    gitText(repo, ['checkout', '-b', 'feat-crap'])

    gitText(repo, ['mv', 'src/legacy.mjs', 'src/legacy-renamed.mjs'])
    writeFileSync(
      path.join(repo, 'src', 'legacy.test.mjs'),
      readFileSync(path.join(repo, 'src', 'legacy.test.mjs'), 'utf8').replace(
        './legacy.mjs',
        './legacy-renamed.mjs'
      )
    )
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'pure rename'])
    const renamePush = gitRun(repo, ['push', '-u', 'origin', 'feat-crap'])
    expect(renamePush.status, renamePush.stderr).toBe(0)

    writeFileSync(
      path.join(repo, 'src', 'new-branchy.mjs'),
      `${[
        'export function riskyNew(a, b, c) {',
        '  if (a > 0) {',
        '    if (b > 0) return a + b',
        '    return a',
        '  }',
        '  if (c > 0) return c',
        '  return 0',
        '}'
      ].join('\n')}\n`
    )
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'add uncovered risky function'])
    const failPush = gitRun(repo, ['push', 'origin', 'feat-crap'])
    expect(failPush.status).not.toBe(0)
    expect(`${failPush.stderr}\n${failPush.stdout}`).toMatch(/CRAP/i)

    writeFileSync(
      path.join(repo, 'src', 'new-branchy.test.mjs'),
      `${[
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { riskyNew } from './new-branchy.mjs'",
        "test('covers riskyNew', () => {",
        '  assert.equal(riskyNew(1, 2, 0), 3)',
        '  assert.equal(riskyNew(1, 0, 0), 1)',
        '  assert.equal(riskyNew(0, 0, 5), 5)',
        '  assert.equal(riskyNew(0, 0, 0), 0)',
        '})'
      ].join('\n')}\n`
    )
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'cover riskyNew'])
    const passPush = gitRun(repo, ['push', 'origin', 'feat-crap'])
    expect(passPush.status, passPush.stderr).toBe(0)

    writeFileSync(
      path.join(repo, 'src', 'legacy-renamed.mjs'),
      readFileSync(path.join(repo, 'src', 'legacy-renamed.mjs'), 'utf8').replace(
        'export function simpleFn(x) {\n  if (x > 0) {\n    return x\n  }\n  return 0\n}',
        [
          'export function simpleFn(x, y, z, w) {',
          '  if (x > 0) {',
          '    if (y > 0) {',
          '      return x + y',
          '    }',
          '    if (z > 0) {',
          '      return x + z',
          '    }',
          '    if (w > 0) {',
          '      return x + w',
          '    }',
          '    return x',
          '  }',
          '  if (y < 0) {',
          '    return -y',
          '  }',
          '  if (z < 0) {',
          '    return -z',
          '  }',
          '  return 0',
          '}'
        ].join('\n')
      )
    )
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'regress simpleFn CRAP'])
    const regressPush = gitRun(repo, ['push', 'origin', 'feat-crap'])
    expect(regressPush.status).not.toBe(0)
    expect(`${regressPush.stderr}\n${regressPush.stdout}`).toMatch(/CRAP/i)

    const headSha = gitText(repo, ['rev-parse', 'HEAD'])
    const baseSha = gitText(repo, ['rev-parse', 'origin/main'])
    const directFail = await runPushRatchet({
      repoRoot: repo,
      headSha,
      baseSha,
      forkMainTip: baseSha,
      tools: resolveTools(repo)
    })
    expect(directFail.exitCode).toBe(1)

    // Verify dispatchPrePush using default ratchet runner on a clean commit.
    gitText(repo, ['reset', '--hard', 'HEAD~1'])
    const cleanHead = gitText(repo, ['rev-parse', 'HEAD'])
    const dispatchRes = await dispatchPrePush({
      cwd: repo,
      remoteName: 'origin',
      remoteUrl: gitText(repo, ['remote', 'get-url', 'origin']),
      rawStdin: `refs/heads/feat-crap ${cleanHead} refs/heads/feat-crap ${baseSha}\n`
    })
    expect(dispatchRes.exitCode).toBe(0)
  })

  it('A4: renaming a test file into production scope is checked as new production code', () => {
    const { repo } = seedRatchetFixture()
    const helperLines = [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      'export function movedHelper(a, b, c) {',
      '  if (a > 0) {',
      '    if (b > 0) return a + b',
      '    return a',
      '  }',
      '  if (c > 0) return c',
      '  return 0',
      '}',
      "test('helper self check', () => {",
      '  assert.equal(movedHelper(1, 0, 0), 1)',
      '})'
    ]
    writeFileSync(path.join(repo, 'src', 'helper.test.mjs'), `${helperLines.join('\n')}\n`)
    gitText(repo, ['add', 'src/helper.test.mjs'])
    gitText(repo, ['commit', '-m', 'add helper with a test'])
    gitText(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])

    for (const [branch, edit] of [
      ['pure-rename', null],
      ['edited-rename', '  return -1']
    ]) {
      gitText(repo, ['checkout', '-B', branch, 'main'])
      gitText(repo, ['mv', 'src/helper.test.mjs', 'src/helper.mjs'])
      if (edit) {
        writeFileSync(
          path.join(repo, 'src', 'helper.mjs'),
          readFileSync(path.join(repo, 'src', 'helper.mjs'), 'utf8').replace('  return 0', edit)
        )
      }
      gitText(repo, ['add', '.'])
      gitText(repo, ['commit', '-m', `${branch} into production scope`])
      const pushRes = gitRun(repo, ['push', 'origin', branch])
      expect(pushRes.status, `${branch}: ${pushRes.stderr}`).not.toBe(0)
      expect(`${pushRes.stderr}\n${pushRes.stdout}`).toMatch(/CRAP.*movedHelper/)
    }
  })

  it('A4: grandfathers a changed complexity 3-9 function when base already had CRAP >= 10', async () => {
    const { repo } = seedRatchetFixture()
    writeFileSync(
      path.join(repo, 'src', 'untested-mid.mjs'),
      `${[
        'export function midComplex(a, b, c) {',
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
    gitText(repo, ['add', 'src/untested-mid.mjs'])
    gitText(repo, ['commit', '-m', 'add legacy untested mid-complexity function'])
    gitText(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])

    gitText(repo, ['checkout', '-b', 'edit-legacy-mid'])
    writeFileSync(
      path.join(repo, 'src', 'untested-mid.mjs'),
      readFileSync(path.join(repo, 'src', 'untested-mid.mjs'), 'utf8').replace(
        'return 0',
        'return -1'
      )
    )
    gitText(repo, ['add', 'src/untested-mid.mjs'])
    gitText(repo, ['commit', '-m', 'tweak already-legacy function'])
    const baseSha = gitText(repo, ['rev-parse', 'origin/main'])
    const headSha = gitText(repo, ['rev-parse', 'HEAD'])
    const res = await runPushRatchet({
      repoRoot: repo,
      headSha,
      baseSha,
      forkMainTip: baseSha,
      tools: resolveTools(repo)
    })
    expect(res.exitCode).toBe(0)
  })

  it('A12: manual ratchet fails closed when the fork base ref is missing instead of skipping CRAP', () => {
    const { repo } = seedRatchetFixture()
    gitText(repo, ['update-ref', '-d', 'refs/remotes/origin/main'])
    writeFileSync(
      path.join(repo, 'src', 'uncovered.mjs'),
      `${[
        'export function uncovered(a, b, c) {',
        '  if (a > 0) {',
        '    if (b > 0) return a + b',
        '    return a',
        '  }',
        '  if (c > 0) return c',
        '  return 0',
        '}'
      ].join('\n')}\n`
    )

    const res = runCqNode(repo, 'config/scripts/cq/ratchet.mjs')
    expect(res.status).toBe(1)
    expect(res.stderr).toMatch(/Fork base ref refs\/remotes\/origin\/main is missing/)
    expect(res.stdout).not.toMatch(/ratchet: ok/)
  })

  it('A5: lower metrics pass without auto-rewriting; manual lowering succeeds; manual raising fails', () => {
    const { repo } = seedRatchetFixture()
    const beforeText = readFileSync(path.join(repo, BASELINE_PATH), 'utf8')
    writeFileSync(path.join(repo, 'src', 'suppressed.mjs'), 'export const kept = 1\n')

    const checkRes = runCqNode(repo, 'config/scripts/cq/ratchet.mjs')
    expect(checkRes.status).toBe(0)
    expect(checkRes.stdout).toMatch(/--write-baseline/)
    expect(readFileSync(path.join(repo, BASELINE_PATH), 'utf8')).toBe(beforeText)

    expect(runCqNode(repo, 'config/scripts/cq/ratchet.mjs', ['--write-baseline']).status).toBe(0)
    const lowered = JSON.parse(readFileSync(path.join(repo, BASELINE_PATH), 'utf8'))
    expect(lowered.suppressions.total).toBe(0)

    const marker = ['oxlint', 'disable-next-line'].join('-')
    writeFileSync(path.join(repo, 'src', 'suppressed.mjs'), `// ${marker}\nexport const kept = 1\n`)
    expect(runCqNode(repo, 'config/scripts/cq/ratchet.mjs', ['--write-baseline']).status).toBe(1)
  })

  it('A6: raising or deleting baseline in same push is blocked; initial PR introducing baseline passes', () => {
    const { repo } = seedRatchetFixture()
    gitText(repo, ['checkout', '-b', 'feat-tamper'])

    const baselinePath = path.join(repo, BASELINE_PATH)
    const tampered = JSON.parse(readFileSync(baselinePath, 'utf8'))
    tampered.suppressions.total += 5
    writeFileSync(baselinePath, `${JSON.stringify(tampered, null, 2)}\n`)
    const marker = ['oxlint', 'disable-next-line'].join('-')
    writeFileSync(path.join(repo, 'src', 'new-sup.mjs'), `// ${marker}\nexport const n = 1\n`)
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'attempt baseline raise'])
    expect(gitRun(repo, ['push', '-u', 'origin', 'feat-tamper']).status).not.toBe(0)

    rmSync(baselinePath)
    gitText(repo, ['add', '-A'])
    gitText(repo, ['commit', '-m', 'attempt baseline delete'])
    expect(gitRun(repo, ['push', '-u', 'origin', 'feat-tamper']).status).not.toBe(0)

    const { repo: initRepo } = createBareAndWorkRepo(temps, 'cq-init')
    writeFileSync(path.join(initRepo, 'src', 'base.mjs'), 'export const ok = 1\n')
    gitText(initRepo, ['add', '.'])
    gitText(initRepo, ['commit', '-m', 'base without baseline'])
    gitText(initRepo, ['push', '-u', 'origin', 'main'])

    gitText(initRepo, ['checkout', '-b', 'pr-initial'])
    expect(runCqNode(initRepo, 'config/scripts/cq/ratchet.mjs', ['--write-baseline']).status).toBe(
      0
    )
    expect(existsSync(path.join(initRepo, BASELINE_PATH))).toBe(true)
    addStandInRootRunner(initRepo)
    gitText(initRepo, ['add', '.'])
    gitText(initRepo, ['commit', '-m', 'introduce initial baseline'])
    expect(runCqInstaller(initRepo).status).toBe(0)
    const initPush = gitRun(initRepo, ['push', '-u', 'origin', 'pr-initial'])
    expect(initPush.status, initPush.stderr).toBe(0)
  })
})
