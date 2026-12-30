import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  buildBaselineObject,
  compareCounterLimits,
  crapEntryKey,
  mergeAllowedLimits,
  readRefBaseline,
  readWorkingBaseline,
  refHasBaseline,
  validateProposedBaseline,
  writeBaselineFile
} from './baseline.mjs'
import { collectCoverageForFiles } from './coverage-runner.mjs'
import {
  collectHighComplexityEntries,
  crapScore,
  extractFunctions,
  findAffectedFunctions,
  pairFunctionsOneToOne,
  parseDiffChangedLines,
  scoreFileFunctions
} from './crap.mjs'
import { runDuplicateScan } from './duplicates.mjs'
import {
  isInScopePath,
  isProductionPath,
  materializeTreeForScan,
  materializeWorkingTreeForScan
} from './file-scope.mjs'
import { resolveRepoRoot, runGit, runGitOrThrow } from './git-commands.mjs'
import { resolveForkBase } from './pre-push-refs.mjs'
import { BASELINE_PATH, CRAP_THRESHOLD, TEST_FILE_PATTERN } from './settings.mjs'
import { countSuppressionsInDirectory } from './suppressions.mjs'
import { selectCandidateTests } from './test-selection.mjs'
import { loadPinnedTypeScript, resolveTools } from './tools-runtime.mjs'
import { analyzeUpstreamSync } from './upstream-sync.mjs'

const LOWER_HINT =
  'Lower metrics detected. Optionally run: node config/scripts/cq/ratchet.mjs --write-baseline'

function applyConflictedOverrides(repoRoot, scanDir, files, upstreamCommit, conflictedFiles) {
  const fileSet = new Set(files)
  for (const relPath of conflictedFiles) {
    if (!isInScopePath(relPath)) {
      continue
    }
    const target = path.join(scanDir, relPath)
    const blob = runGit(repoRoot, ['show', `${upstreamCommit}:${relPath}`])
    if (blob.status === 0) {
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, blob.stdout)
      fileSet.add(relPath)
    } else if (existsSync(target)) {
      unlinkSync(target)
      fileSet.delete(relPath)
    }
  }
  return [...fileSet].sort()
}

export function measureTree(params) {
  const { repoRoot, treeRef, tools, canReuseWorkingTree = false, upstreamOverride = null } = params
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'cq-measure-'))
  const scanDir = path.join(tempRoot, 'scan')
  mkdirSync(scanDir, { recursive: true })
  try {
    let files =
      treeRef === null
        ? materializeWorkingTreeForScan(repoRoot, scanDir)
        : materializeTreeForScan(repoRoot, treeRef, scanDir, canReuseWorkingTree)
    if (upstreamOverride && upstreamOverride.conflictedFiles.length > 0) {
      files = applyConflictedOverrides(
        repoRoot,
        scanDir,
        files,
        upstreamOverride.upstreamCommit,
        upstreamOverride.conflictedFiles
      )
    }
    const ts = loadPinnedTypeScript(tools)
    const duplicates = runDuplicateScan(scanDir, tools, tempRoot)
    const suppressions = countSuppressionsInDirectory(ts, scanDir, files)
    const crapEntries = collectHighComplexityEntries(ts, scanDir, files)
    return { duplicates, suppressions, crapEntries, files }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

function parseNameStatusZ(stdout) {
  const tokens = stdout.split('\0')
  const rows = []
  for (let index = 0; index < tokens.length;) {
    const status = tokens[index++]
    if (!status) {
      break
    }
    const first = tokens[index++]
    if (status.startsWith('R') || status.startsWith('C')) {
      const second = tokens[index++]
      rows.push({ status, oldPath: first, path: second })
    } else {
      rows.push({ status, oldPath: null, path: first })
    }
  }
  return rows
}

function readGitBlobOrNull(repoRoot, ref, relPath) {
  const res = runGit(repoRoot, ['show', `${ref}:${relPath}`])
  return res.status === 0 ? res.stdout : null
}

function collectDiffRows(repoRoot, baseTreeRef, headTreeRef) {
  const args = ['diff', '--name-status', '--find-renames', '-z', baseTreeRef]
  if (headTreeRef) {
    args.push(headTreeRef)
  }
  return parseNameStatusZ(runGitOrThrow(repoRoot, args))
}

function measureExpectedUpstreamTree(repoRoot, upstream, tools) {
  const upstreamOverride =
    upstream.conflictedFiles.length > 0
      ? { upstreamCommit: upstream.upstreamCommit, conflictedFiles: upstream.conflictedFiles }
      : null
  return measureTree({
    repoRoot,
    treeRef: upstream.expectedTreeOid,
    tools,
    canReuseWorkingTree: false,
    upstreamOverride
  })
}

function classifyChangedRow(row, changedTests, prodByPath) {
  if (row.status === 'D') {
    return
  }
  if (TEST_FILE_PATTERN.test(row.path)) {
    changedTests.push(row.path)
    return
  }
  if (isProductionPath(row.path) && row.status !== 'R100') {
    prodByPath.set(row.path, row)
  }
}

function collectChangedProductionEntries(repoRoot, baseTreeRef, headTreeRef, forkConflictFiles) {
  const rows = collectDiffRows(repoRoot, baseTreeRef, headTreeRef)
  const changedTests = []
  const prodByPath = new Map()

  for (const row of rows) {
    classifyChangedRow(row, changedTests, prodByPath)
  }
  for (const conflictPath of forkConflictFiles ?? []) {
    if (isProductionPath(conflictPath) && !prodByPath.has(conflictPath)) {
      prodByPath.set(conflictPath, { status: 'M', oldPath: null, path: conflictPath })
    }
  }
  return { prodRows: [...prodByPath.values()], changedTests }
}

function computeFileDiff(repoRoot, baseTreeRef, headTreeRef, row) {
  const paths = row.oldPath ? [row.oldPath, row.path] : [row.path]
  const args = ['diff', '--find-renames', '--unified=0', '--no-color', baseTreeRef]
  if (headTreeRef) {
    args.push(headTreeRef)
  }
  args.push('--', ...paths)
  return runGitOrThrow(repoRoot, args)
}

function readHeadText(repoRoot, headTreeRef, relPath) {
  if (headTreeRef === null) {
    return readFileSync(path.join(repoRoot, relPath), 'utf8')
  }
  return readGitBlobOrNull(repoRoot, headTreeRef, relPath)
}

async function measureBaseFunctionCrap(params) {
  const { repoRoot, tools, ts, filePath, baseText, targetBaseFn, candidateTests } = params
  const absPath = path.join(repoRoot, filePath)
  const originalBytes = readFileSync(absPath)
  const originalMode = statSync(absPath).mode
  try {
    writeFileSync(absPath, baseText)
    const covMap = await collectCoverageForFiles({
      repoRoot,
      tools,
      testFiles: candidateTests,
      targetFiles: [filePath],
      allowTestFailure: true
    })
    const scores = scoreFileFunctions(ts, filePath, baseText, covMap.get(filePath) ?? null)
    const matched = scores.find(
      (score) =>
        score.name === targetBaseFn.name &&
        score.hash === targetBaseFn.hash &&
        score.occurrence === targetBaseFn.occurrence
    )
    return matched ? matched.crap : crapScore(targetBaseFn.complexity, 0)
  } finally {
    writeFileSync(absPath, originalBytes)
    chmodSync(absPath, originalMode)
  }
}

function isLegacyBaseFunction(baseFn, legacyKeys) {
  if (!baseFn) {
    return false
  }
  return baseFn.complexity >= CRAP_THRESHOLD || legacyKeys.has(crapEntryKey(baseFn))
}

function isStaticCrapFailure(headFn, baseFn) {
  if (headFn.complexity < CRAP_THRESHOLD) {
    return false
  }
  return !baseFn || crapScore(baseFn.complexity, 0) < CRAP_THRESHOLD
}

function shouldSkipAffectedFunction(ctx, headFn, baseFn) {
  if (baseFn && baseFn.hash === headFn.hash) {
    return true
  }
  if (isLegacyBaseFunction(baseFn, ctx.legacyKeys)) {
    ctx.notes.push(
      `legacy CRAP function unchanged status: ${headFn.file}:${headFn.line} ${headFn.name}`
    )
    return true
  }
  return crapScore(headFn.complexity, 0) < CRAP_THRESHOLD
}

function classifyAffectedFunction(ctx, row, headText, baseText, headFn, baseFn) {
  if (shouldSkipAffectedFunction(ctx, headFn, baseFn)) {
    return
  }
  if (isStaticCrapFailure(headFn, baseFn)) {
    ctx.failures.push(
      `CRAP >= ${CRAP_THRESHOLD} for ${headFn.file}:${headFn.line} ${headFn.name} (complexity ${headFn.complexity})`
    )
    return
  }
  ctx.pendingCoverage.push({ row, headText, baseText, headFn, baseFn })
}

function collectPendingCoverageForRow(ctx, row) {
  const headText = readHeadText(ctx.repoRoot, ctx.headTreeRef, row.path)
  if (headText === null) {
    return
  }
  const basePath = row.oldPath ?? row.path
  const baseText =
    row.status === 'A' ? null : readGitBlobOrNull(ctx.repoRoot, ctx.baseTreeRef, basePath)
  const headFns = extractFunctions(ctx.ts, row.path, headText)
  const baseFns = baseText === null ? [] : extractFunctions(ctx.ts, basePath, baseText)
  const pairs = pairFunctionsOneToOne(baseFns, headFns)
  const affected =
    baseText === null
      ? headFns
      : findAffectedFunctions(
          headFns,
          parseDiffChangedLines(
            computeFileDiff(ctx.repoRoot, ctx.baseTreeRef, ctx.headTreeRef, row)
          )
        )
  for (const headFn of affected) {
    classifyAffectedFunction(ctx, row, headText, baseText, headFn, pairs.get(headFn) ?? null)
  }
}

function findMatchingScore(scores, targetFn) {
  return scores.find(
    (score) =>
      score.name === targetFn.name &&
      score.hash === targetFn.hash &&
      score.occurrence === targetFn.occurrence
  )
}

async function evaluatePendingItem(ctx, item, scoredByFile, headCovMap, candidateTests) {
  if (!scoredByFile.has(item.row.path)) {
    const fileCov = headCovMap.get(item.row.path) ?? null
    scoredByFile.set(
      item.row.path,
      scoreFileFunctions(ctx.ts, item.row.path, item.headText, fileCov)
    )
  }
  const headScore = findMatchingScore(scoredByFile.get(item.row.path), item.headFn)
  if (!headScore || headScore.crap < CRAP_THRESHOLD) {
    return
  }
  if (!item.baseFn || crapScore(item.baseFn.complexity, 0) < CRAP_THRESHOLD) {
    ctx.failures.push(
      `CRAP ${headScore.crap.toFixed(2)} >= ${CRAP_THRESHOLD} for ${headScore.file}:${headScore.line} ${headScore.name} (complexity ${headScore.complexity}, ${Math.round(headScore.coverage * 100)}% covered)`
    )
    return
  }
  const baseCrap = await measureBaseFunctionCrap({
    repoRoot: ctx.repoRoot,
    tools: ctx.tools,
    ts: ctx.ts,
    filePath: item.row.path,
    baseText: item.baseText,
    targetBaseFn: item.baseFn,
    candidateTests
  })
  if (baseCrap >= CRAP_THRESHOLD) {
    ctx.notes.push(
      `legacy CRAP function grandfathered: ${headScore.file}:${headScore.line} ${headScore.name} (base ${baseCrap.toFixed(2)} -> head ${headScore.crap.toFixed(2)})`
    )
  } else {
    ctx.failures.push(
      `CRAP regressed from ${baseCrap.toFixed(2)} to ${headScore.crap.toFixed(2)} (>= ${CRAP_THRESHOLD}) for ${headScore.file}:${headScore.line} ${headScore.name}`
    )
  }
}

export async function evaluateChangedCrap(params) {
  const {
    repoRoot,
    baseTreeRef,
    headTreeRef,
    tools,
    legacyEntries,
    forkConflictFiles = []
  } = params
  const ts = loadPinnedTypeScript(tools)
  const { prodRows, changedTests } = collectChangedProductionEntries(
    repoRoot,
    baseTreeRef,
    headTreeRef,
    forkConflictFiles
  )
  const ctx = {
    repoRoot,
    baseTreeRef,
    headTreeRef,
    tools,
    ts,
    legacyKeys: new Set(legacyEntries.map(crapEntryKey)),
    failures: [],
    notes: [],
    pendingCoverage: []
  }
  for (const row of prodRows) {
    collectPendingCoverageForRow(ctx, row)
  }
  if (ctx.pendingCoverage.length === 0) {
    return { failures: ctx.failures, notes: ctx.notes }
  }

  const filesNeedingCov = [...new Set(ctx.pendingCoverage.map((item) => item.row.path))]
  const candidateTests = selectCandidateTests(repoRoot, filesNeedingCov, changedTests)
  const headCovMap = await collectCoverageForFiles({
    repoRoot,
    tools,
    testFiles: candidateTests,
    targetFiles: filesNeedingCov
  })
  const scoredByFile = new Map()
  for (const item of ctx.pendingCoverage) {
    await evaluatePendingItem(ctx, item, scoredByFile, headCovMap, candidateTests)
  }
  return { failures: ctx.failures, notes: ctx.notes }
}

function printSummary(label, limits, current, lowered, notes, failures) {
  console.log(`ratchet (${label}):`)
  console.log(`  jscpd clones: ${limits.duplicates.clones} -> ${current.duplicates.clones}`)
  console.log(
    `  jscpd duplicatedLines: ${limits.duplicates.duplicatedLines} -> ${current.duplicates.duplicatedLines}`
  )
  console.log(
    `  jscpd duplicatedTokens: ${limits.duplicates.duplicatedTokens} -> ${current.duplicates.duplicatedTokens}`
  )
  console.log(`  suppressions: ${limits.suppressions.total} -> ${current.suppressions.total}`)
  for (const line of lowered) {
    console.log(`  ${line}`)
  }
  for (const line of notes) {
    console.log(`  note: ${line}`)
  }
  if (failures.length > 0) {
    for (const line of failures) {
      console.error(`ratchet FAIL: ${line}`)
    }
  } else {
    if (lowered.length > 0) {
      console.log(LOWER_HINT)
    }
    console.log('ratchet: ok')
  }
}

function resolveTrustedBaselineRef(repoRoot, baseSha, forkMainTip) {
  if (refHasBaseline(repoRoot, baseSha)) {
    return baseSha
  }
  if (forkMainTip && forkMainTip !== baseSha && refHasBaseline(repoRoot, forkMainTip)) {
    return forkMainTip
  }
  return null
}

function resolvePushLimits(repoRoot, baseSha, forkMainTip, upstream, proposedBaseline, tools) {
  const trustedRef = resolveTrustedBaselineRef(repoRoot, baseSha, forkMainTip)
  if (trustedRef === null) {
    return {
      allowedLimits: proposedBaseline,
      baselineLabel: 'initial installation',
      proposalErrors: []
    }
  }
  const trustedBaseline = readRefBaseline(repoRoot, trustedRef)
  let allowedLimits = trustedBaseline
  let baselineLabel = trustedRef.slice(0, 10)
  if (upstream.isUpstreamSync) {
    const expectedMetrics = measureExpectedUpstreamTree(repoRoot, upstream, tools)
    allowedLimits = mergeAllowedLimits(trustedBaseline, expectedMetrics)
    baselineLabel = `${trustedRef.slice(0, 10)} + upstream ${upstream.upstreamCommit.slice(0, 10)}`
  }
  const proposalErrors = validateProposedBaseline(allowedLimits, proposedBaseline)
  return { allowedLimits, baselineLabel, proposalErrors }
}

export async function runPushRatchet(context) {
  const { repoRoot, headSha, baseSha, forkMainTip, tools } = context
  const upstream = analyzeUpstreamSync(repoRoot, baseSha, headSha, forkMainTip)
  const proposedBaseline = readRefBaseline(repoRoot, headSha)
  const { allowedLimits, baselineLabel, proposalErrors } = resolvePushLimits(
    repoRoot,
    baseSha,
    forkMainTip,
    upstream,
    proposedBaseline,
    tools
  )
  if (proposalErrors.length > 0) {
    for (const err of proposalErrors) {
      console.error(`ratchet FAIL: ${err}`)
    }
    if (upstream.hint) {
      console.error(`ratchet hint: ${upstream.hint}`)
    }
    return { exitCode: 1, failures: proposalErrors }
  }

  const current = measureTree({
    repoRoot,
    treeRef: headSha,
    tools,
    canReuseWorkingTree: true
  })
  const counterResult = compareCounterLimits(allowedLimits, current)
  const crapResult = await evaluateChangedCrap({
    repoRoot,
    baseTreeRef: upstream.isUpstreamSync ? upstream.expectedTreeOid : baseSha,
    headTreeRef: headSha,
    tools,
    legacyEntries: allowedLimits.crap.functions,
    forkConflictFiles: upstream.forkConflictFiles ?? []
  })

  const failures = [...counterResult.failures, ...crapResult.failures]
  printSummary(
    baselineLabel,
    allowedLimits,
    current,
    counterResult.lowered,
    crapResult.notes,
    failures
  )
  if (failures.length > 0 && upstream.hint) {
    console.error(`ratchet hint: ${upstream.hint}`)
  }
  return { exitCode: failures.length > 0 ? 1 : 0, failures }
}

function tryResolveManualForkBase(repoRoot) {
  try {
    const headSha = runGitOrThrow(repoRoot, ['rev-parse', 'HEAD']).trim()
    return { headSha, ...resolveForkBase(repoRoot, headSha, []) }
  } catch {
    return null
  }
}

async function runManualCheck(repoRoot, tools) {
  const baseline = readWorkingBaseline(repoRoot)
  const current = measureTree({ repoRoot, treeRef: null, tools })
  const counterResult = compareCounterLimits(baseline, current)
  let crapResult = { failures: [], notes: [] }
  const baseInfo = tryResolveManualForkBase(repoRoot)
  if (baseInfo) {
    const upstream = analyzeUpstreamSync(repoRoot, baseInfo.baseSha, 'HEAD', baseInfo.forkMainTip)
    crapResult = await evaluateChangedCrap({
      repoRoot,
      baseTreeRef: upstream.isUpstreamSync ? upstream.expectedTreeOid : baseInfo.baseSha,
      headTreeRef: null,
      tools,
      legacyEntries: baseline.crap.functions,
      forkConflictFiles: upstream.forkConflictFiles ?? []
    })
  }
  const failures = [...counterResult.failures, ...crapResult.failures]
  printSummary(BASELINE_PATH, baseline, current, counterResult.lowered, crapResult.notes, failures)
  return failures.length > 0 ? 1 : 0
}

function runWriteBaseline(repoRoot, tools) {
  const headRes = runGit(repoRoot, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'])
  const commit = headRes.status === 0 ? headRes.stdout.trim() : null
  const current = measureTree({ repoRoot, treeRef: null, tools })
  const nextBaseline = buildBaselineObject({
    commit,
    duplicates: current.duplicates,
    suppressions: current.suppressions,
    crapEntries: current.crapEntries
  })

  if (existsSync(path.join(repoRoot, BASELINE_PATH))) {
    const existing = readWorkingBaseline(repoRoot)
    const raiseErrors = validateProposedBaseline(existing, nextBaseline)
    if (raiseErrors.length > 0) {
      for (const err of raiseErrors) {
        console.error(`ratchet FAIL: ${err}`)
      }
      console.error(
        'Refusing to raise baseline. For verified upstream syncs, use --accept-upstream.'
      )
      return 1
    }
  }

  writeBaselineFile(repoRoot, nextBaseline)
  console.log(
    `Wrote ${BASELINE_PATH}: clones=${nextBaseline.duplicates.clones}, lines=${nextBaseline.duplicates.duplicatedLines}, tokens=${nextBaseline.duplicates.duplicatedTokens}, suppressions=${nextBaseline.suppressions.total}, highComplexityFunctions=${nextBaseline.crap.functions.length}`
  )
  return 0
}

function runAcceptUpstream(repoRoot, tools) {
  const headSha = runGitOrThrow(repoRoot, ['rev-parse', 'HEAD']).trim()
  const { baseSha, forkMainTip } = resolveForkBase(repoRoot, headSha, [])
  const upstream = analyzeUpstreamSync(repoRoot, baseSha, headSha, forkMainTip)
  if (!upstream.isUpstreamSync) {
    throw new Error(upstream.hint ?? 'No verified upstream commits found beyond fork base.')
  }

  const expectedMetrics = measureExpectedUpstreamTree(repoRoot, upstream, tools)
  const currentMetrics = measureTree({ repoRoot, treeRef: null, tools })

  const trustedRef = resolveTrustedBaselineRef(repoRoot, baseSha, forkMainTip)
  const trustedBaseline =
    trustedRef !== null
      ? readRefBaseline(repoRoot, trustedRef)
      : buildBaselineObject({
          commit: baseSha,
          duplicates: expectedMetrics.duplicates,
          suppressions: expectedMetrics.suppressions,
          crapEntries: expectedMetrics.crapEntries
        })
  const allowedLimits = mergeAllowedLimits(trustedBaseline, expectedMetrics)

  const cappedDuplicates = {
    clones: Math.min(allowedLimits.duplicates.clones, currentMetrics.duplicates.clones),
    duplicatedLines: Math.min(
      allowedLimits.duplicates.duplicatedLines,
      currentMetrics.duplicates.duplicatedLines
    ),
    duplicatedTokens: Math.min(
      allowedLimits.duplicates.duplicatedTokens,
      currentMetrics.duplicates.duplicatedTokens
    )
  }
  const cappedTotalSuppressions = Math.min(
    allowedLimits.suppressions.total,
    currentMetrics.suppressions.total
  )
  const cappedFiles =
    currentMetrics.suppressions.total <= allowedLimits.suppressions.total
      ? currentMetrics.suppressions.files
      : allowedLimits.suppressions.files

  const allowedCrapKeys = new Set(allowedLimits.crap.functions.map(crapEntryKey))
  const verifiedCrapEntries = currentMetrics.crapEntries.filter((entry) =>
    allowedCrapKeys.has(crapEntryKey(entry))
  )

  const nextBaseline = buildBaselineObject({
    commit: headSha,
    duplicates: cappedDuplicates,
    suppressions: { total: cappedTotalSuppressions, files: cappedFiles },
    crapEntries: verifiedCrapEntries
  })
  writeBaselineFile(repoRoot, nextBaseline)
  console.log(
    `Updated ${BASELINE_PATH} for verified upstream ${upstream.upstreamCommit.slice(0, 10)}: clones=${nextBaseline.duplicates.clones}, suppressions=${nextBaseline.suppressions.total}, highComplexityFunctions=${nextBaseline.crap.functions.length}`
  )
  return 0
}

export async function runRatchetCli(cwd, argv) {
  const repoRoot = resolveRepoRoot(cwd)
  const tools = resolveTools(repoRoot)
  if (argv.includes('--write-baseline')) {
    return runWriteBaseline(repoRoot, tools)
  }
  if (argv.includes('--accept-upstream')) {
    return runAcceptUpstream(repoRoot, tools)
  }
  if (argv.length > 0) {
    throw new Error(
      `Unknown option: ${argv.join(' ')}. Supported: --write-baseline, --accept-upstream`
    )
  }
  return await runManualCheck(repoRoot, tools)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = await runRatchetCli(process.cwd(), process.argv.slice(2))
  } catch (error) {
    console.error(`ratchet: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
