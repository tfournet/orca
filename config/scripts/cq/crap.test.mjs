import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectCoverageForFiles } from './coverage-runner.mjs'
import {
  crapScore,
  extractFunctions,
  findAffectedFunctions,
  pairFunctionsOneToOne,
  parseDiffChangedLines,
  scoreFileFunctions
} from './crap.mjs'
import { cleanGitEnv } from './git-commands.mjs'
import { selectCandidateTests } from './test-selection.mjs'
import { loadPinnedTypeScript, resolveTools } from './tools-runtime.mjs'

const OUTER_REPO = path.resolve(import.meta.dirname, '../../..')
const OUTER_TOOLS = path.join(OUTER_REPO, '.git', 'cq-tools')
const tempDirs = []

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

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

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

    const { readFileSync } = await import('node:fs')
    const text = readFileSync(path.join(OUTER_REPO, targetFile), 'utf8')
    const scores = scoreFileFunctions(ts, targetFile, text, fileCov)
    const highCrap = scores.filter((s) => s.crap >= 10).map((s) => s.name)
    expect(highCrap).toContain('parseCliVersion')
    expect(highCrap).toContain('hasReachedAppVersion')
    expect(highCrap).toContain('compareAppVersions')
    expect(highCrap).toContain('isPerfPrereleaseAppVersion')
  })

  it('collects coverage in a standalone fixture repository using node --test', async () => {
    const repo = makeTempDir('cq-cov-fixture-')
    git(repo, ['init', '-b', 'main'])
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
    const { readFileSync } = await import('node:fs')
    const scores = scoreFileFunctions(
      ts,
      'src/score.mjs',
      readFileSync(path.join(repo, 'src', 'score.mjs'), 'utf8'),
      fileCov
    )
    expect(scores[0].complexity).toBe(4)
    expect(scores[0].coverage).toBe(1)
    expect(scores[0].crap).toBe(4)
  })
})
