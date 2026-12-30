import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { toPosix } from './file-scope.mjs'
import { SUBPROCESS_TIMEOUTS_MS } from './settings.mjs'
import { runSubprocess } from './subprocess.mjs'
import { classifyTestRunner } from './test-selection.mjs'
import { resolveTestRunnerSpec } from './test-runner-routing.mjs'
import { loadCoverageConverters } from './tools-runtime.mjs'

const PRELOAD_URL = pathToFileURL(path.join(import.meta.dirname, 'v8-coverage-preload.mjs')).href
const INLINE_MAP_PATTERN = /\/\/# sourceMappingURL=data:application\/json;[^,]*,([A-Za-z0-9+/=]+)/
const V8_PID_PATTERN = /^coverage-(\d+)-/

function groupTestsByRunner(repoRoot, testFiles) {
  const groups = new Map()
  for (const file of testFiles) {
    const info = classifyTestRunner(repoRoot, file)
    const key = `${info.area}::${info.packageDir}`
    if (!groups.has(key)) {
      groups.set(key, { ...info, files: [] })
    }
    groups.get(key).files.push(file)
  }
  return [...groups.values()]
}

function parseSourceMapFromCode(code) {
  const match = INLINE_MAP_PATTERN.exec(code)
  if (!match) {
    return undefined
  }
  try {
    return { sourcemap: JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')) }
  } catch {
    return undefined
  }
}

function readPidMeta(metaDir, pid) {
  const metaPath = path.join(metaDir, `meta-${pid}.json`)
  return existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : {}
}

function scriptPathFromUrl(url) {
  if (!url) {
    return null
  }
  if (url.startsWith('file://')) {
    try {
      return path.resolve(fileURLToPath(url))
    } catch {
      return null
    }
  }
  return path.isAbsolute(url) ? path.resolve(url) : null
}

function addScriptToBucket(buckets, absPath, meta, script) {
  const variantKey = meta
    ? `${absPath}\0vm:${meta.startOffset}:${meta.code.length}`
    : `${absPath}\0native`
  if (!buckets.has(variantKey)) {
    buckets.set(variantKey, { absPath, meta, scripts: [] })
  }
  buckets.get(variantKey).scripts.push(script)
}

function getPidMeta(metaDir, metaCache, file) {
  const pid = V8_PID_PATTERN.exec(file)?.[1] ?? file
  if (!metaCache.has(pid)) {
    metaCache.set(pid, readPidMeta(metaDir, pid))
  }
  return metaCache.get(pid)
}

function addScriptsFromV8File(file, v8Dir, metaDir, metaCache, targetAbsMap, buckets) {
  if (!file.endsWith('.json')) {
    return false
  }
  const parsed = JSON.parse(readFileSync(path.join(v8Dir, file), 'utf8'))
  if (!Array.isArray(parsed?.result)) {
    return false
  }
  const pidMeta = getPidMeta(metaDir, metaCache, file)
  for (const script of parsed.result) {
    const absPath = scriptPathFromUrl(script.url)
    if (absPath && targetAbsMap.has(absPath)) {
      addScriptToBucket(buckets, absPath, pidMeta[absPath] ?? null, script)
    }
  }
  return true
}

function collectScriptBuckets(v8Dir, metaDir, targetAbsMap) {
  const buckets = new Map()
  const metaCache = new Map()
  let totalFiles = 0
  for (const file of readdirSync(v8Dir)) {
    if (addScriptsFromV8File(file, v8Dir, metaDir, metaCache, targetAbsMap, buckets)) {
      totalFiles += 1
    }
  }
  return { totalFiles, buckets }
}

function locSig(loc) {
  return `${loc.start.line}:${loc.start.column}:${loc.end.line}:${loc.end.column}`
}

function mergeSimpleMap(targetMap, targetCounts, incomingMap, incomingCounts, locOf) {
  const idBySig = new Map()
  for (const [id, entry] of Object.entries(targetMap)) {
    idBySig.set(locSig(locOf(entry)), id)
  }
  let nextId = Object.keys(targetMap).length
  for (const [id, entry] of Object.entries(incomingMap)) {
    const sig = locSig(locOf(entry))
    const existingId = idBySig.get(sig)
    if (existingId !== undefined) {
      targetCounts[existingId] = (targetCounts[existingId] ?? 0) + (incomingCounts[id] ?? 0)
    } else {
      const assigned = String(nextId++)
      targetMap[assigned] = entry
      targetCounts[assigned] = incomingCounts[id] ?? 0
      idBySig.set(sig, assigned)
    }
  }
}

function rangeHasCoveredStatement(loc, statementMap, counts) {
  for (const [id, stmtLoc] of Object.entries(statementMap)) {
    if (
      (counts[id] ?? 0) > 0 &&
      stmtLoc.start.line >= loc.start.line &&
      stmtLoc.end.line <= loc.end.line
    ) {
      return true
    }
  }
  return false
}

export function mergeIstanbulPair(existing, incoming) {
  if (!existing) {
    return incoming
  }
  mergeSimpleMap(existing.statementMap, existing.s, incoming.statementMap, incoming.s, (loc) => loc)
  mergeSimpleMap(existing.fnMap, existing.f, incoming.fnMap, incoming.f, (entry) => entry.loc)
  for (const [id, branch] of Object.entries(existing.branchMap)) {
    if (
      (existing.b[id]?.[0] ?? 0) === 0 &&
      rangeHasCoveredStatement(branch.loc, existing.statementMap, existing.s)
    ) {
      existing.b[id] = [1]
    }
  }
  return existing
}

async function convertBucket(v8ToIstanbul, v8Coverage, bucket) {
  const merged = v8Coverage.mergeProcessCovs(bucket.scripts.map((script) => ({ result: [script] })))
  const script = merged.result[0]
  if (!script) {
    return null
  }
  const converter = bucket.meta
    ? v8ToIstanbul(bucket.absPath, bucket.meta.startOffset, {
        source: bucket.meta.code.slice(bucket.meta.startOffset),
        originalSource: readFileSync(bucket.absPath, 'utf8'),
        sourceMap: parseSourceMapFromCode(bucket.meta.code)
      })
    : v8ToIstanbul(bucket.absPath, 0)
  await converter.load()
  converter.applyCoverage(script.functions)
  return converter.toIstanbul()[bucket.absPath] ?? null
}

async function convertCoverageForTargets(repoRoot, v8Dir, metaDir, targetFiles, tools) {
  const { v8ToIstanbul, v8Coverage } = loadCoverageConverters(tools)
  const targetAbsMap = new Map(
    targetFiles.map((relPath) => [path.resolve(repoRoot, relPath), toPosix(relPath)])
  )
  const { totalFiles, buckets } = collectScriptBuckets(v8Dir, metaDir, targetAbsMap)
  if (totalFiles === 0) {
    throw new Error('Coverage run executed tests but produced no V8 coverage data.')
  }

  const coverageByFile = new Map()
  for (const bucket of buckets.values()) {
    const istanbul = await convertBucket(v8ToIstanbul, v8Coverage, bucket)
    if (istanbul) {
      const relPath = targetAbsMap.get(bucket.absPath)
      coverageByFile.set(relPath, mergeIstanbulPair(coverageByFile.get(relPath), istanbul))
    }
  }
  return coverageByFile
}

function stepKey(step) {
  return JSON.stringify([step.cwd, step.command, step.args])
}

function outputTail(result) {
  return [result.stderr, result.stdout]
    .filter(Boolean)
    .join('\n')
    .trim()
    .split('\n')
    .slice(-30)
    .join('\n')
}

function spawnStep(step, env) {
  return runSubprocess(step.command, step.args, {
    cwd: step.cwd,
    env,
    shell: step.shell,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    label: 'Test runner step',
    timeoutMs: SUBPROCESS_TIMEOUTS_MS.tests
  })
}

function runPreparationSteps(steps, env) {
  const done = new Set()
  for (const step of steps) {
    if (done.has(stepKey(step))) {
      continue
    }
    done.add(stepKey(step))
    const run = spawnStep(step, env)
    if (run.signal || run.status !== 0) {
      throw new Error(
        `Test preparation "${step.args.at(-1)}" exited with ${run.status ?? run.signal}:\n${outputTail(run)}`
      )
    }
  }
}

function executeRunnerGroup(step, env, allowTestFailure) {
  const run = spawnStep(step, env)
  const failed = Boolean(run.signal) || run.status !== 0
  if (!allowTestFailure && failed) {
    throw new Error(
      `Coverage test run exited with ${run.status ?? run.signal}:\n${outputTail(run)}`
    )
  }
}

export async function collectCoverageForFiles(params) {
  const { repoRoot, tools, testFiles, targetFiles, allowTestFailure = false } = params
  if (testFiles.length === 0 || targetFiles.length === 0) {
    return new Map()
  }

  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'cq-cov-'))
  const v8Dir = path.join(tempRoot, 'v8')
  const metaDir = path.join(tempRoot, 'meta')
  mkdirSync(v8Dir, { recursive: true })
  mkdirSync(metaDir, { recursive: true })

  try {
    const existingNodeOptions = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ''
    const env = {
      ...process.env,
      NODE_V8_COVERAGE: v8Dir,
      CQ_V8_META_DIR: metaDir,
      CQ_V8_REPO_ROOT: path.resolve(repoRoot),
      NODE_OPTIONS: `${existingNodeOptions}--import=${PRELOAD_URL}`,
      ORCA_BACKGROUND_LAUNCH: '1',
      ORCA_VITEST_ISOLATE_EVERY_FILE: '1'
    }
    const specs = await Promise.all(
      groupTestsByRunner(repoRoot, testFiles).map((group) =>
        resolveTestRunnerSpec(repoRoot, group, { coverage: true })
      )
    )
    // Only the test run is instrumented, so preparation output cannot satisfy the missing-coverage check.
    runPreparationSteps(
      specs.flatMap((spec) => spec.prepare),
      process.env
    )
    for (const spec of specs) {
      executeRunnerGroup(spec.run, env, allowTestFailure)
    }

    return await convertCoverageForTargets(repoRoot, v8Dir, metaDir, targetFiles, tools)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}
