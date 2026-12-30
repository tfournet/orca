import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { runGit } from './git-commands.mjs'
import { GUARDRAIL_DIR, TEST_FILE_PATTERN } from './settings.mjs'

const RESOLVE_EXTENSIONS = ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx']
const TS_SOURCE_TWINS = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts']
}
const IMPORT_ALIASES = [
  ['@renderer/', 'src/renderer/src/'],
  ['@/', 'src/renderer/src/']
]
const SPECIFIER_PATTERN =
  /(?:from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\))/g

function stripExt(filePath) {
  return filePath.replace(/\.[^.]+$/, '')
}

function sourceBaseName(filePath) {
  return stripExt(path.posix.basename(filePath))
}

function testBaseName(filePath) {
  return path.posix
    .basename(filePath)
    .replace(/\.(?:test|spec|e2e|bench)\.[^.]+$/, '')
    .replace(/\.(?:dom|unit|integration)$/, '')
}

function extractImportSpecifiers(sourceText) {
  const withoutTemplates = sourceText.replace(/`(?:\\.|[^`\\])*`/gs, '')
  const specs = new Set()
  for (const match of withoutTemplates.matchAll(SPECIFIER_PATTERN)) {
    const spec = match[1] || match[2] || match[3] || match[4]
    if (spec) {
      specs.add(spec)
    }
  }
  return [...specs]
}

function loadWorkspacePackageMap(repoRoot) {
  const pkgRoot = path.join(repoRoot, 'src', 'packages')
  const map = new Map()
  if (!existsSync(pkgRoot)) {
    return map
  }
  for (const entry of readdirSync(pkgRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue
    }
    const pkgJsonPath = path.join(pkgRoot, entry.name, 'package.json')
    if (!existsSync(pkgJsonPath)) {
      continue
    }
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
      if (typeof pkg.name === 'string') {
        map.set(pkg.name, `src/packages/${entry.name}`)
      }
    } catch {
      continue
    }
  }
  return map
}

export function resolveImportTarget(importer, specifier, fileSet, workspacePackages) {
  let base = null
  const alias = IMPORT_ALIASES.find(([prefix]) => specifier.startsWith(prefix))
  if (alias) {
    base = alias[1] + specifier.slice(alias[0].length)
  } else if (specifier.startsWith('.')) {
    base = path.posix.join(path.posix.dirname(importer), specifier)
  } else {
    for (const [pkgName, pkgDir] of workspacePackages) {
      if (specifier === pkgName) {
        base = `${pkgDir}/src/index`
        break
      }
      if (specifier.startsWith(`${pkgName}/`)) {
        base = `${pkgDir}/src/${specifier.slice(pkgName.length + 1)}`
        break
      }
    }
  }
  if (!base) {
    return null
  }
  const ext = path.posix.extname(base)
  const stem = ext ? base.slice(0, -ext.length) : base
  const candidates = [
    base,
    ...(TS_SOURCE_TWINS[ext] ?? []).map((twin) => stem + twin),
    ...RESOLVE_EXTENSIONS.map((suffix) => base + suffix),
    ...RESOLVE_EXTENSIONS.map((suffix) => `${base}/index${suffix}`)
  ]
  return candidates.find((candidate) => fileSet.has(candidate)) ?? null
}

function listRepoFiles(repoRoot) {
  const res = runGit(repoRoot, ['ls-files', '-z'])
  if (res.status !== 0) {
    return []
  }
  const files = res.stdout.split('\0').filter(Boolean)
  const others = runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'])
  if (others.status === 0) {
    for (const file of others.stdout.split('\0')) {
      if (file) {
        files.push(file)
      }
    }
  }
  return [...new Set(files)]
}

function grepTestsForTargets(repoRoot, targetFiles) {
  const stems = [...new Set(targetFiles.map(sourceBaseName))].filter((stem) => stem.length > 0)
  if (stems.length === 0) {
    return []
  }
  const escaped = stems.map((stem) => stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const grep = runGit(repoRoot, [
    'grep',
    '-l',
    '-z',
    '-E',
    '-e',
    escaped,
    '--',
    '*.test.ts',
    '*.test.tsx',
    '*.test.mts',
    '*.test.cts',
    '*.test.js',
    '*.test.mjs',
    '*.test.cjs',
    '*.test.jsx'
  ])
  if (grep.status !== 0 && grep.status !== 1) {
    return null
  }
  return (grep.stdout || '').split('\0').filter(Boolean)
}

export function selectCandidateTests(repoRoot, changedProductionFiles, changedTestFiles = []) {
  const selected = new Set(changedTestFiles.filter((file) => TEST_FILE_PATTERN.test(file)))
  if (changedProductionFiles.length === 0) {
    return [...selected].sort()
  }

  const allFiles = listRepoFiles(repoRoot)
  const fileSet = new Set(allFiles)
  const targetSet = new Set(changedProductionFiles)
  const workspacePackages = loadWorkspacePackageMap(repoRoot)

  const targetByDirAndBase = new Set(
    changedProductionFiles.map((file) => `${path.posix.dirname(file)}::${sourceBaseName(file)}`)
  )
  const testFiles = allFiles.filter((file) => TEST_FILE_PATTERN.test(file))

  for (const testFile of testFiles) {
    const key = `${path.posix.dirname(testFile)}::${testBaseName(testFile)}`
    if (targetByDirAndBase.has(key)) {
      selected.add(testFile)
    }
  }

  const grepHits = grepTestsForTargets(repoRoot, changedProductionFiles)
  const candidatesToInspect = grepHits === null ? testFiles : grepHits

  for (const testFile of candidatesToInspect) {
    if (selected.has(testFile)) {
      continue
    }
    const absPath = path.join(repoRoot, testFile)
    if (!existsSync(absPath)) {
      continue
    }
    const text = readFileSync(absPath, 'utf8')
    const importsTarget = extractImportSpecifiers(text).some((spec) => {
      const resolved = resolveImportTarget(testFile, spec, fileSet, workspacePackages)
      return resolved !== null && targetSet.has(resolved)
    })
    const namesScript = changedProductionFiles.some(
      (prod) => prod.startsWith('config/scripts/') && text.includes(prod)
    )
    if (importsTarget || namesScript) {
      selected.add(testFile)
    }
  }

  return [...selected].sort()
}

export function resolveCloudPackageDir(repoRoot, testFile) {
  let current = path.posix.dirname(testFile)
  while (current.startsWith('cloud/') && current !== 'cloud') {
    if (existsSync(path.join(repoRoot, current, 'package.json'))) {
      return current
    }
    current = path.posix.dirname(current)
  }
  return 'cloud'
}

export function classifyTestRunner(repoRoot, testFile) {
  if (testFile.startsWith('mobile/')) {
    return { area: 'mobile', packageDir: 'mobile' }
  }
  if (testFile.startsWith('cloud/')) {
    return { area: 'cloud', packageDir: resolveCloudPackageDir(repoRoot, testFile) }
  }
  if (testFile.startsWith(`${GUARDRAIL_DIR}/`)) {
    return { area: 'guardrail', packageDir: '.' }
  }
  const hasRootVitest =
    existsSync(path.join(repoRoot, 'config', 'vitest.config.ts')) &&
    existsSync(path.join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs'))
  if (hasRootVitest) {
    return { area: 'root', packageDir: '.' }
  }
  return { area: 'node-test', packageDir: '.' }
}
