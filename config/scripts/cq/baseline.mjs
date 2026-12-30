import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { runGit } from './git-commands.mjs'
import {
  BASELINE_PATH,
  BASELINE_SCHEMA_VERSION,
  CRAP_THRESHOLD,
  baselineSettingsSnapshot
} from './settings.mjs'

const DUPLICATE_COUNTERS = ['clones', 'duplicatedLines', 'duplicatedTokens']

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

export function crapEntryKey(entry) {
  const occ = entry.occurrence ?? 0
  return `${entry.file}\0${entry.name}\0${entry.hash}\0${occ}`
}

function validateDuplicates(value) {
  if (!value || typeof value !== 'object') {
    throw new Error('Baseline duplicates section is missing or invalid.')
  }
  for (const key of DUPLICATE_COUNTERS) {
    if (!isNonNegativeInt(value[key])) {
      throw new Error(`Baseline duplicates.${key} must be a non-negative integer.`)
    }
  }
}

function isValidCrapEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return false
  }
  return (
    typeof entry.file === 'string' &&
    typeof entry.name === 'string' &&
    typeof entry.hash === 'string'
  )
}

function validateSuppressionFiles(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    throw new Error('Baseline suppressions.files must be an object.')
  }
  for (const [file, count] of Object.entries(files)) {
    if (!isNonNegativeInt(count)) {
      throw new Error(`Baseline suppressions.files[${file}] must be a non-negative integer.`)
    }
  }
}

function validateSuppressions(value) {
  if (!value || typeof value !== 'object') {
    throw new Error('Baseline suppressions section is missing or invalid.')
  }
  if (!isNonNegativeInt(value.total)) {
    throw new Error('Baseline suppressions.total must be a non-negative integer.')
  }
  validateSuppressionFiles(value.files)
}

function validateCrapFunctions(functions) {
  if (!Array.isArray(functions)) {
    throw new Error('Baseline crap.functions must be an array.')
  }
  for (const entry of functions) {
    if (!isValidCrapEntry(entry)) {
      throw new Error('Baseline crap.functions contains an invalid entry.')
    }
  }
}

function validateCrap(value) {
  if (!value || typeof value !== 'object') {
    throw new Error('Baseline crap section is missing or invalid.')
  }
  if (value.threshold !== CRAP_THRESHOLD) {
    throw new Error(`Baseline crap.threshold must equal ${CRAP_THRESHOLD}.`)
  }
  validateCrapFunctions(value.functions)
}

export function parseBaselineJson(rawText, label) {
  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    throw new Error(
      `Invalid baseline JSON (${label}): ${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== BASELINE_SCHEMA_VERSION) {
    throw new Error(`Unsupported baseline schemaVersion in ${label}.`)
  }
  validateDuplicates(parsed.duplicates)
  validateSuppressions(parsed.suppressions)
  validateCrap(parsed.crap)
  return parsed
}

export function refHasBaseline(repoRoot, ref) {
  const res = runGit(repoRoot, ['cat-file', '-e', `${ref}:${BASELINE_PATH}`])
  return res.status === 0
}

export function readRefBaseline(repoRoot, ref) {
  const res = runGit(repoRoot, ['show', `${ref}:${BASELINE_PATH}`])
  if (res.error || res.status !== 0) {
    throw new Error(`Missing baseline ${BASELINE_PATH} at ref ${ref}.`)
  }
  return parseBaselineJson(res.stdout, `${ref}:${BASELINE_PATH}`)
}

export function readWorkingBaseline(repoRoot) {
  const absPath = path.join(repoRoot, BASELINE_PATH)
  if (!existsSync(absPath)) {
    throw new Error(
      `Missing baseline ${BASELINE_PATH}. Run: node config/scripts/cq/ratchet.mjs --write-baseline`
    )
  }
  return parseBaselineJson(readFileSync(absPath, 'utf8'), BASELINE_PATH)
}

export function buildBaselineObject(params) {
  const { commit, duplicates, suppressions, crapEntries } = params
  const sortedFiles = {}
  for (const key of Object.keys(suppressions.files).sort()) {
    sortedFiles[key] = suppressions.files[key]
  }
  return {
    schemaVersion: BASELINE_SCHEMA_VERSION,
    commit: commit ?? null,
    settings: baselineSettingsSnapshot(),
    duplicates: {
      clones: duplicates.clones,
      duplicatedLines: duplicates.duplicatedLines,
      duplicatedTokens: duplicates.duplicatedTokens
    },
    suppressions: {
      total: suppressions.total,
      files: sortedFiles
    },
    crap: {
      threshold: CRAP_THRESHOLD,
      derivedFrom: 'complexity>=10',
      functions: crapEntries
    }
  }
}

export function serializeBaseline(baseline) {
  const fnLines = baseline.crap.functions.map((entry) => `      ${JSON.stringify(entry)}`)
  const fnBlock = fnLines.length === 0 ? '[]' : `[\n${fnLines.join(',\n')}\n    ]`
  const top = {
    schemaVersion: baseline.schemaVersion,
    commit: baseline.commit,
    settings: baseline.settings,
    duplicates: baseline.duplicates,
    suppressions: baseline.suppressions
  }
  const topJson = JSON.stringify(top, null, 2)
  const crapSection = [
    '  "crap": {',
    `    "threshold": ${baseline.crap.threshold},`,
    `    "derivedFrom": ${JSON.stringify(baseline.crap.derivedFrom)},`,
    `    "functions": ${fnBlock}`,
    '  }'
  ].join('\n')
  return `${topJson.slice(0, -2)},\n${crapSection}\n}\n`
}

export function writeBaselineFile(repoRoot, baseline) {
  const absPath = path.join(repoRoot, BASELINE_PATH)
  mkdirSync(path.dirname(absPath), { recursive: true })
  writeFileSync(absPath, serializeBaseline(baseline))
}

function suppressionIncreases(baseFiles, currentFiles) {
  const lines = []
  for (const file of Object.keys(currentFiles).sort()) {
    const prev = baseFiles[file] ?? 0
    if (currentFiles[file] > prev) {
      lines.push(`  ${file}: ${prev} -> ${currentFiles[file]}`)
    }
  }
  return lines
}

function compareSingleCounter(label, limit, actual, failures, lowered) {
  if (actual > limit) {
    failures.push(`${label} increased: ${actual} > ${limit}`)
  } else if (actual < limit) {
    lowered.push(`${label} decreased: ${actual} < ${limit}`)
  }
}

export function compareCounterLimits(limits, current) {
  const failures = []
  const lowered = []

  compareSingleCounter(
    'jscpd clones',
    limits.duplicates.clones,
    current.duplicates.clones,
    failures,
    lowered
  )
  compareSingleCounter(
    'jscpd duplicatedLines',
    limits.duplicates.duplicatedLines,
    current.duplicates.duplicatedLines,
    failures,
    lowered
  )
  compareSingleCounter(
    'jscpd duplicatedTokens',
    limits.duplicates.duplicatedTokens,
    current.duplicates.duplicatedTokens,
    failures,
    lowered
  )

  const beforeSup = failures.length
  compareSingleCounter(
    'suppressions total',
    limits.suppressions.total,
    current.suppressions.total,
    failures,
    lowered
  )
  if (failures.length > beforeSup) {
    failures.push(...suppressionIncreases(limits.suppressions.files, current.suppressions.files))
  }

  return { failures, lowered }
}

export function mergeAllowedLimits(trustedBaseline, expectedMetrics) {
  const allowedCrapMap = new Map()
  for (const entry of trustedBaseline.crap.functions) {
    allowedCrapMap.set(crapEntryKey(entry), entry)
  }
  for (const entry of expectedMetrics.crapEntries) {
    allowedCrapMap.set(crapEntryKey(entry), entry)
  }
  const mergedFiles = { ...trustedBaseline.suppressions.files }
  for (const [file, count] of Object.entries(expectedMetrics.suppressions.files)) {
    mergedFiles[file] = Math.max(mergedFiles[file] ?? 0, count)
  }
  return {
    duplicates: {
      clones: Math.max(trustedBaseline.duplicates.clones, expectedMetrics.duplicates.clones),
      duplicatedLines: Math.max(
        trustedBaseline.duplicates.duplicatedLines,
        expectedMetrics.duplicates.duplicatedLines
      ),
      duplicatedTokens: Math.max(
        trustedBaseline.duplicates.duplicatedTokens,
        expectedMetrics.duplicates.duplicatedTokens
      )
    },
    suppressions: {
      total: Math.max(trustedBaseline.suppressions.total, expectedMetrics.suppressions.total),
      files: mergedFiles
    },
    crap: {
      threshold: CRAP_THRESHOLD,
      derivedFrom: 'complexity>=10',
      functions: [...allowedCrapMap.values()]
    }
  }
}

export function validateProposedBaseline(allowedLimits, proposedBaseline) {
  const failures = []
  for (const key of DUPLICATE_COUNTERS) {
    if (proposedBaseline.duplicates[key] > allowedLimits.duplicates[key]) {
      failures.push(
        `Proposed baseline raises duplicates.${key}: ${proposedBaseline.duplicates[key]} > ${allowedLimits.duplicates[key]}`
      )
    }
  }
  if (proposedBaseline.suppressions.total > allowedLimits.suppressions.total) {
    failures.push(
      `Proposed baseline raises suppressions.total: ${proposedBaseline.suppressions.total} > ${allowedLimits.suppressions.total}`
    )
  }
  const allowedKeys = new Set(allowedLimits.crap.functions.map(crapEntryKey))
  for (const entry of proposedBaseline.crap.functions) {
    if (!allowedKeys.has(crapEntryKey(entry))) {
      failures.push(
        `Proposed baseline adds unverified CRAP legacy entry: ${entry.file} ${entry.name}`
      )
    }
  }
  return failures
}
