import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { JSCPD_SETTINGS } from './settings.mjs'

const REPORT_FILENAME = 'jscpd-report.json'
const METRIC_KEYS = ['clones', 'duplicatedLines', 'duplicatedTokens']

function isFiniteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function parseJscpdReport(rawText) {
  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    throw new Error(
      `Malformed jscpd JSON report: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  const total = parsed?.statistics?.total
  if (!total || typeof total !== 'object') {
    throw new Error('Malformed jscpd report: statistics.total is missing')
  }
  for (const key of METRIC_KEYS) {
    if (!isFiniteNonNegative(total[key])) {
      throw new Error(`Malformed jscpd report: statistics.total.${key} is invalid`)
    }
  }
  return {
    clones: total.clones,
    duplicatedLines: total.duplicatedLines,
    duplicatedTokens: total.duplicatedTokens
  }
}

export function jscpdArguments(configPath, outputDir) {
  return [
    '--config',
    configPath,
    '--no-gitignore',
    '--min-lines',
    String(JSCPD_SETTINGS.minLines),
    '--min-tokens',
    String(JSCPD_SETTINGS.minTokens),
    '--format',
    JSCPD_SETTINGS.formats,
    '--cross-formats',
    JSCPD_SETTINGS.crossFormats,
    '--max-size',
    JSCPD_SETTINGS.maxSize,
    '--reporters',
    'json',
    '--fail-on-empty',
    '--workers',
    String(JSCPD_SETTINGS.workers),
    '--silent',
    '--no-tips',
    '--output',
    outputDir,
    '.'
  ]
}

function formatJscpdExitError(result) {
  if (result.signal) {
    return `jscpd terminated by signal ${result.signal}`
  }
  const detail = [result.stderr, result.stdout].filter(Boolean).join('').trim()
  return [`jscpd exited with status ${result.status}`, detail].filter(Boolean).join(': ')
}

function assertJscpdSucceeded(result) {
  if (result.error) {
    throw new Error(`jscpd failed to start: ${result.error.message}`)
  }
  if (result.signal || result.status !== 0) {
    throw new Error(formatJscpdExitError(result))
  }
}

export function runDuplicateScan(scanDir, tools, tempDir) {
  const outputDir = path.join(tempDir, 'jscpd-report')
  const configPath = path.join(tempDir, 'jscpd-explicit.json')
  rmSync(outputDir, { recursive: true, force: true })
  mkdirSync(outputDir, { recursive: true })
  writeFileSync(configPath, '{}\n')

  const args = [tools.jscpdBin, ...jscpdArguments(configPath, outputDir)]
  const result = spawnSync(process.execPath, args, {
    cwd: scanDir,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true
  })
  assertJscpdSucceeded(result)

  const reportPath = path.join(outputDir, REPORT_FILENAME)
  if (!existsSync(reportPath)) {
    throw new Error(`jscpd did not produce ${REPORT_FILENAME}`)
  }
  return parseJscpdReport(readFileSync(reportPath, 'utf8'))
}
