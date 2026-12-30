import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectCoverageForFiles, mergeIstanbulPair } from './coverage-runner.mjs'
import {
  crapScore,
  extractFunctions,
  findAffectedFunctions,
  pairFunctionsOneToOne,
  parseDiffChangedLines,
  scoreFileFunctions
} from './crap.mjs'
import {
  classifyTestRunner,
  resolveCloudPackageDir,
  selectCandidateTests
} from './test-selection.mjs'
import { createTempTracker, gitText, OUTER_REPO, OUTER_TOOLS } from './test-repo-harness.mjs'
import { loadPinnedTypeScript, resolveTools } from './tools-runtime.mjs'

const temps = createTempTracker()

afterEach(() => temps.cleanup())

describe('CRAP scoring and function pairing', () => {
  it('computes cyclomatic complexity, CRAP formula, and pure rename pairing', () => {
    const tools = resolveTools(OUTER_REPO)
    const ts = loadPinnedTypeScript(tools)
    const baseCode = [
      'export function classify(x, y) {',
      '  if (x > 10) return "big"',
      '  if (x > 5 && y > 0) return "mid"',
      '  return y ?? "small"',
      '}'
    ].join('\n')
    const renamedCode = baseCode.replace('classify', 'classifyValue')

    const baseFns = extractFunctions(ts, 'src/a.mjs', baseCode)
    const headFns = extractFunctions(ts, 'src/a.mjs', renamedCode)
    expect(baseFns).toHaveLength(1)
    expect(baseFns[0].complexity).toBe(5)
    expect(crapScore(5, 0)).toBe(30)
    expect(crapScore(5, 1)).toBe(5)

    const pairs = pairFunctionsOneToOne(baseFns, headFns)
    expect(pairs.get(headFns[0])).toBe(baseFns[0])
  })

  it('detects functions affected by line deletions as well as additions', () => {
    const tools = resolveTools(OUTER_REPO)
    const ts = loadPinnedTypeScript(tools)
    const code = [
      'export function untouched() {',
      '  return 1',
      '}',
      'export function trimmed(a) {',
      '  if (a > 0) {',
      '    return a',
      '  }',
      '  return 0',
      '}'
    ].join('\n')
    const fns = extractFunctions(ts, 'src/a.mjs', code)
    const diffInfo = parseDiffChangedLines('@@ -6,2 +5,0 @@\n-  const dead = 1\n-  void dead\n')
    const affected = findAffectedFunctions(fns, diffInfo)
    expect(affected.map((fn) => fn.name)).toEqual(['trimmed'])

    const loc1 = { start: { line: 2, column: 0 }, end: { line: 2, column: 10 } }
    const loc2 = { start: { line: 5, column: 0 }, end: { line: 5, column: 10 } }
    const merged = mergeIstanbulPair(
      {
        statementMap: { 0: loc1 },
        s: { 0: 0 },
        fnMap: { 0: { name: 'a', loc: loc1 } },
        f: { 0: 0 },
        branchMap: { 0: { loc: loc1 } },
        b: { 0: [0] }
      },
      {
        statementMap: { 0: loc1, 1: loc2 },
        s: { 0: 2, 1: 1 },
        fnMap: { 0: { name: 'a', loc: loc1 } },
        f: { 0: 1 },
        branchMap: {},
        b: {}
      }
    )
    expect(merged.s[0]).toBe(2)
    expect(merged.s[1]).toBe(1)
    expect(merged.b[0]).toEqual([1])
  })
})

describe('coverage collection through real runners', () => {
  it('collects source-mapped V8 coverage through Vitest on Orca TypeScript code', async () => {
    const tools = resolveTools(OUTER_REPO)
    const ts = loadPinnedTypeScript(tools)
    const targetFile = 'src/shared/app-lifecycle/identity/app-version.ts'
    const selected = selectCandidateTests(OUTER_REPO, [targetFile], [])
    expect(selected).toContain('src/shared/app-lifecycle/identity/app-version.test.ts')

    const covMap = await collectCoverageForFiles({
      repoRoot: OUTER_REPO,
      tools,
      testFiles: ['src/shared/app-lifecycle/identity/app-version.test.ts'],
      targetFiles: [targetFile]
    })
    const fileCov = covMap.get(targetFile)
    expect(fileCov).toBeDefined()

    const text = readFileSync(path.join(OUTER_REPO, targetFile), 'utf8')
    const scores = scoreFileFunctions(ts, targetFile, text, fileCov)
    const highCrap = scores.filter((s) => s.crap >= 10).map((s) => s.name)
    expect(highCrap).toContain('parseCliVersion')
    expect(highCrap).toContain('hasReachedAppVersion')
    expect(highCrap).toContain('compareAppVersions')
    expect(highCrap).toContain('isPerfPrereleaseAppVersion')
  })

  it('collects coverage in a standalone fixture repository using node --test', async () => {
    const repo = temps.makeDir('cq-cov-fixture-')
    gitText(repo, ['init', '-b', 'main'])
    symlinkSync(OUTER_TOOLS, path.join(repo, '.git', 'cq-tools'))
    mkdirSync(path.join(repo, 'src'), { recursive: true })
    writeFileSync(
      path.join(repo, 'src', 'score.mjs'),
      `${[
        'export function branchy(a, b, c) {',
        '  if (a > 0) {',
        '    if (b > 0) return a + b',
        '    return a',
        '  }',
        '  if (c > 0) return c',
        '  return 0',
        '}'
      ].join('\n')}\n`
    )
    writeFileSync(
      path.join(repo, 'src', 'score.test.mjs'),
      `${[
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { branchy } from './score.mjs'",
        "test('covers all branches', () => {",
        '  assert.equal(branchy(1, 2, 0), 3)',
        '  assert.equal(branchy(1, 0, 0), 1)',
        '  assert.equal(branchy(0, 0, 5), 5)',
        '  assert.equal(branchy(0, 0, 0), 0)',
        '})'
      ].join('\n')}\n`
    )

    const tools = resolveTools(repo)
    const ts = loadPinnedTypeScript(tools)
    const covMap = await collectCoverageForFiles({
      repoRoot: repo,
      tools,
      testFiles: ['src/score.test.mjs'],
      targetFiles: ['src/score.mjs']
    })
    const fileCov = covMap.get('src/score.mjs')
    expect(fileCov).toBeDefined()
    const scores = scoreFileFunctions(
      ts,
      'src/score.mjs',
      readFileSync(path.join(repo, 'src', 'score.mjs'), 'utf8'),
      fileCov
    )
    expect(scores[0].complexity).toBe(4)
    expect(scores[0].coverage).toBe(1)
    expect(scores[0].crap).toBe(4)

    expect(classifyTestRunner(OUTER_REPO, 'mobile/src/a.test.ts').area).toBe('mobile')
    expect(classifyTestRunner(OUTER_REPO, 'cloud/apps/relay/src/a.test.ts')).toEqual({
      area: 'cloud',
      packageDir: 'cloud/apps/relay'
    })
    expect(classifyTestRunner(OUTER_REPO, 'config/scripts/cq/crap.test.mjs').area).toBe('guardrail')
    expect(resolveCloudPackageDir(repo, 'cloud/unknown/a.test.ts')).toBe('cloud')
    await expect(
      collectCoverageForFiles({
        repoRoot: repo,
        tools,
        testFiles: ['mobile/src/a.test.ts'],
        targetFiles: ['mobile/src/a.ts']
      })
    ).rejects.toThrow(/pnpm --dir mobile install/)
    await expect(
      collectCoverageForFiles({
        repoRoot: repo,
        tools,
        testFiles: ['cloud/apps/relay/src/a.test.ts'],
        targetFiles: ['cloud/apps/relay/src/a.ts']
      })
    ).rejects.toThrow(/pnpm --dir cloud install/)
  })
})
