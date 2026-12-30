import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseJscpdReport, runDuplicateScan } from './duplicates.mjs'
import {
  listTreeFiles,
  listWorkingTreeFiles,
  materializeTreeForScan,
  materializeWorkingTreeForScan
} from './file-scope.mjs'
import { countSuppressionsInText } from './suppressions.mjs'
import {
  createTempTracker,
  gitText,
  initTestRepo,
  OUTER_REPO,
  OUTER_TOOLS
} from './test-repo-harness.mjs'
import { loadPinnedTypeScript, resolveTools } from './tools-runtime.mjs'

const temps = createTempTracker()

function initFixtureRepo() {
  const dir = temps.makeDir('cq-measure-repo-')
  initTestRepo(dir)
  symlinkSync(OUTER_TOOLS, path.join(dir, '.git', 'cq-tools'))
  return dir
}

afterEach(() => temps.cleanup())

describe('file scope', () => {
  it('excludes symlinks, excluded directories, and linguist-generated files', () => {
    const repo = initFixtureRepo()
    mkdirSync(path.join(repo, 'src'), { recursive: true })
    mkdirSync(path.join(repo, 'dist'), { recursive: true })
    mkdirSync(path.join(repo, 'coverage'), { recursive: true })
    writeFileSync(path.join(repo, '.gitattributes'), 'src/generated.ts linguist-generated=true\n')
    writeFileSync(path.join(repo, 'src', 'real.ts'), 'export const x = 1\n')
    writeFileSync(path.join(repo, 'src', 'generated.ts'), 'export const g = 1\n')
    writeFileSync(path.join(repo, 'dist', 'bundle.js'), 'export const d = 1\n')
    writeFileSync(path.join(repo, 'coverage', 'cov.js'), 'export const c = 1\n')
    symlinkSync(path.join(repo, 'src', 'real.ts'), path.join(repo, 'src', 'link.ts'))
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'seed'])

    const treeFiles = listTreeFiles(repo, 'HEAD').map((entry) => entry.path)
    expect(treeFiles).toEqual(['src/real.ts'])

    writeFileSync(path.join(repo, 'src', 'untracked.mjs'), 'export const u = 2\n')
    expect(listWorkingTreeFiles(repo)).toEqual(['src/real.ts', 'src/untracked.mjs'])
  })
})

describe('duplicate scan', () => {
  it('detects clones across files and ignores repo-level .jscpd.json overrides', () => {
    const repo = initFixtureRepo()
    const block = [
      'export function computeOrderTotal(items, taxRate, discount) {',
      '  let subtotal = 0',
      '  for (const item of items) {',
      '    const linePrice = item.unitPrice * item.quantity',
      '    subtotal += linePrice - item.allowance',
      '  }',
      '  const taxed = subtotal * (1 + taxRate)',
      '  const finalAmount = taxed - discount',
      '  return Math.max(0, Math.round(finalAmount * 100) / 100)',
      '}'
    ].join('\n')
    mkdirSync(path.join(repo, 'src'), { recursive: true })
    writeFileSync(path.join(repo, '.jscpd.json'), JSON.stringify({ minLines: 999, minTokens: 999 }))
    writeFileSync(path.join(repo, 'src', 'a.ts'), `${block}\n`)
    writeFileSync(path.join(repo, 'src', 'b.ts'), `${block}\n`)
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'clones'])

    const tools = resolveTools(repo)
    const scanDir = temps.makeDir('cq-scan-')
    const outDir = temps.makeDir('cq-out-')
    materializeTreeForScan(repo, 'HEAD', scanDir, true)
    const metrics = runDuplicateScan(scanDir, tools, outDir)
    expect(metrics.clones).toBeGreaterThanOrEqual(1)
    expect(metrics.duplicatedLines).toBeGreaterThanOrEqual(5)
    expect(metrics.duplicatedTokens).toBeGreaterThanOrEqual(40)

    const wtScanDir = temps.makeDir('cq-wt-scan-')
    materializeWorkingTreeForScan(repo, wtScanDir)
    expect(runDuplicateScan(wtScanDir, tools, outDir)).toEqual(metrics)

    const blobScanDir = temps.makeDir('cq-blob-scan-')
    materializeTreeForScan(repo, 'HEAD', blobScanDir, false)
    expect(runDuplicateScan(blobScanDir, tools, outDir)).toEqual(metrics)
  })

  it('rejects malformed or incomplete jscpd reports', () => {
    expect(() => parseJscpdReport('not json')).toThrow(/malformed|json/i)
    expect(() => parseJscpdReport('{}')).toThrow(/statistics/i)
    expect(() =>
      parseJscpdReport(JSON.stringify({ statistics: { total: { clones: 'x' } } }))
    ).toThrow(/statistics/i)
  })
})

describe('suppression counter (A3)', () => {
  it('counts suppression directives only in comments and ignores string or template literals', () => {
    const tools = resolveTools(OUTER_REPO)
    const ts = loadPinnedTypeScript(tools)
    const markerA = ['oxlint', 'disable-next-line'].join('-')
    const markerB = ['@ts', 'expect-error'].join('-')
    const markerC = ['ast-grep', 'ignore'].join('-')
    const markerD = ['jscpd', 'ignore-start'].join(':')

    const withComments = [
      `// ${markerA} no-unused-vars`,
      'const a = 1',
      `/* ${markerB} */`,
      'const b = 2',
      `// ${markerC}`,
      `// ${markerD}`,
      'export { a, b }'
    ].join('\n')
    expect(countSuppressionsInText(ts, 'sample.ts', withComments)).toBe(4)

    const inStringsOnly = [
      `const s1 = "// ${markerA} no-unused-vars"`,
      `const s2 = \`/* ${markerB} */ ${markerC} ${markerD}\``,
      'export { s1, s2 }'
    ].join('\n')
    expect(countSuppressionsInText(ts, 'sample.ts', inStringsOnly)).toBe(0)
  })
})
