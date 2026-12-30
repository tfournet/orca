import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { toPosix } from './file-scope.mjs'
import { classifyTestRunner } from './test-selection.mjs'
import { loadCoverageConverters } from './tools-runtime.mjs'

const PRELOAD_URL = pathToFileURL(path.join(import.meta.dirname, 'v8-coverage-preload.mjs')).href
const INLINE_MAP_PATTERN = /\/\/# sourceMappingURL=data:application\/json;[^,]*,([A-Za-z0-9+/=]+)/

function buildRunnerSpec(repoRoot, area, packageDir, files) {
  if (area === 'mobile') {
    const vitestBin = path.join(repoRoot, 'mobile', 'node_modules', 'vitest', 'vitest.mjs')
    if (!existsSync(vitestBin)) {
      throw new Error(
        'Mobile test dependencies are missing. Install them with: pnpm --dir mobile install'
      )
    }
    return {
      cwd: path.join(repoRoot, 'mobile'),
      args: [
        vitestBin,
        'run',
        '--maxWorkers=2',
        ...files.map((file) => file.replace(/^mobile\//, ''))
      ]
    }
  }

  if (area === 'cloud') {
    const pkgAbs = path.join(repoRoot, packageDir)
    const vitestBin = path.join(repoRoot, 'cloud', 'node_modules', 'vitest', 'vitest.mjs')
    if (!existsSync(vitestBin)) {
      throw new Error(
        'Cloud test dependencies are missing. Install them with: pnpm --dir cloud install'
      )
    }
    const relFiles = files.map((file) => path.posix.relative(packageDir, file))
    return {
      cwd: pkgAbs,
      args: [vitestBin, 'run', '--maxWorkers=2', ...relFiles]
    }
  }

  if (area === 'root' || area === 'guardrail') {
    const vitestBin = path.join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs')
    const configPath = path.join(repoRoot, 'config', 'vitest.config.ts')
    return {
      cwd: repoRoot,
      args: [vitestBin, 'run', '--config', configPath, '--maxWorkers=2', ...files]
    }
  }

  return {
    cwd: repoRoot,
    args: ['--test', ...files]
  }
}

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

function readVmMetadata(metaDir) {
  const combined = {}
  if (!existsSync(metaDir)) {
    return combined
  }
  for (const file of readdirSync(metaDir)) {
    if (!file.endsWith('.json')) {
      continue
    }
    const parsed = JSON.parse(readFileSync(path.join(metaDir, file), 'utf8'))
    Object.assign(combined, parsed)
  }
  return combined
}

function readMergedV8Coverage(v8Dir, v8Coverage) {
  if (!existsSync(v8Dir)) {
    return []
  }
  const processCovs = []
  for (const file of readdirSync(v8Dir)) {
    if (!file.endsWith('.json')) {
      continue
    }
    const parsed = JSON.parse(readFileSync(path.join(v8Dir, file), 'utf8'))
    if (Array.isArray(parsed?.result)) {
      processCovs.push({ result: parsed.result })
    }
  }
  if (processCovs.length === 0) {
    return []
  }
  return v8Coverage.mergeProcessCovs(processCovs).result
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

async function convertCoverageForTargets(repoRoot, v8Dir, metaDir, targetFiles, tools) {
  const { v8ToIstanbul, v8Coverage } = loadCoverageConverters(tools)
  const mergedScripts = readMergedV8Coverage(v8Dir, v8Coverage)
  if (mergedScripts.length === 0) {
    throw new Error('Coverage run executed tests but produced no V8 coverage data.')
  }

  const vmMeta = readVmMetadata(metaDir)
  const targetAbsMap = new Map(
    targetFiles.map((relPath) => [path.resolve(repoRoot, relPath), toPosix(relPath)])
  )
  const coverageByFile = new Map()

  for (const script of mergedScripts) {
    const absPath = scriptPathFromUrl(script.url)
    if (!absPath || !targetAbsMap.has(absPath)) {
      continue
    }
    const relPath = targetAbsMap.get(absPath)
    const meta = vmMeta[absPath]
    let converter
    if (meta) {
      const sourceMap = parseSourceMapFromCode(meta.code)
      const innerCode = meta.code.slice(meta.startOffset)
      converter = v8ToIstanbul(absPath, meta.startOffset, {
        source: innerCode,
        originalSource: readFileSync(absPath, 'utf8'),
        sourceMap
      })
    } else {
      converter = v8ToIstanbul(absPath, 0)
    }
    await converter.load()
    converter.applyCoverage(script.functions)
    const istanbul = converter.toIstanbul()[absPath]
    if (istanbul) {
      coverageByFile.set(relPath, istanbul)
    }
  }

  return coverageByFile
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
    const groups = groupTestsByRunner(repoRoot, testFiles)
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

    for (const group of groups) {
      const spec = buildRunnerSpec(repoRoot, group.area, group.packageDir, group.files)
      const run = spawnSync(process.execPath, spec.args, {
        cwd: spec.cwd,
        env,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true
      })
      if (run.error) {
        throw new Error(`Coverage test run failed to start: ${run.error.message}`)
      }
      if (!allowTestFailure && (run.signal || run.status !== 0)) {
        const tail = `${run.stderr || ''}\n${run.stdout || ''}`
          .trim()
          .split('\n')
          .slice(-30)
          .join('\n')
        throw new Error(`Coverage test run exited with ${run.status ?? run.signal}:\n${tail}`)
      }
    }

    return await convertCoverageForTargets(repoRoot, v8Dir, metaDir, targetFiles, tools)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}
