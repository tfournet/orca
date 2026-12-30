import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { runGit, runGitOrThrow } from './git-commands.mjs'
import {
  DECLARATION_FILE_PATTERN,
  EXCLUDED_DIRECTORIES,
  FIXTURE_FILE_PATTERN,
  SOURCE_EXTENSIONS,
  SUBPROCESS_TIMEOUTS_MS,
  TEST_FILE_PATTERN
} from './settings.mjs'
import { runSubprocess } from './subprocess.mjs'

const EXTENSION_SET = new Set(SOURCE_EXTENSIONS)
const EXCLUDED_DIR_SET = new Set(EXCLUDED_DIRECTORIES)

export function toPosix(filePath) {
  return filePath.split(path.sep).join('/')
}

export function isInScopePath(posixPath) {
  if (!posixPath) {
    return false
  }
  const ext = path.posix.extname(posixPath)
  if (!EXTENSION_SET.has(ext)) {
    return false
  }
  const segments = posixPath.split('/')
  for (let index = 0; index < segments.length - 1; index += 1) {
    if (EXCLUDED_DIR_SET.has(segments[index])) {
      return false
    }
  }
  return true
}

export function isProductionPath(posixPath) {
  return (
    isInScopePath(posixPath) &&
    !TEST_FILE_PATTERN.test(posixPath) &&
    !DECLARATION_FILE_PATTERN.test(posixPath) &&
    !FIXTURE_FILE_PATTERN.test(posixPath)
  )
}

function parseGeneratedAttrOutput(stdout) {
  const tokens = stdout.split('\0')
  const generated = new Set()
  for (let index = 0; index + 2 < tokens.length; index += 3) {
    const filePath = tokens[index]
    const value = tokens[index + 2]
    if (value === 'true' || value === 'set') {
      generated.add(filePath)
    }
  }
  return generated
}

export function filterGeneratedFiles(repoRoot, paths, treeRef) {
  if (paths.length === 0) {
    return []
  }
  const args = ['check-attr']
  if (treeRef) {
    args.push(`--source=${treeRef}`)
  }
  args.push('-z', '--stdin', 'linguist-generated')
  const input = `${paths.join('\0')}\0`
  const result = runGit(repoRoot, args, undefined, input)
  if (result.error || result.status !== 0) {
    throw new Error(`git check-attr failed: ${result.error?.message ?? result.stderr.trim()}`)
  }
  const generated = parseGeneratedAttrOutput(result.stdout)
  return paths.filter((filePath) => !generated.has(filePath))
}

function parseLsTreeEntries(stdout) {
  const entries = []
  for (const record of stdout.split('\0')) {
    if (!record) {
      continue
    }
    const tab = record.indexOf('\t')
    if (tab === -1) {
      continue
    }
    const [mode, type, oid] = record.slice(0, tab).split(' ')
    const filePath = record.slice(tab + 1)
    if (type === 'blob' && mode !== '120000' && isInScopePath(filePath)) {
      entries.push({ path: filePath, oid })
    }
  }
  return entries
}

export function listTreeFiles(repoRoot, treeRef) {
  const stdout = runGitOrThrow(repoRoot, ['ls-tree', '-r', '-z', treeRef])
  const entries = parseLsTreeEntries(stdout)
  const kept = new Set(
    filterGeneratedFiles(
      repoRoot,
      entries.map((entry) => entry.path),
      treeRef
    )
  )
  return entries
    .filter((entry) => kept.has(entry.path))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

function isRegularFileNoFollow(absPath) {
  try {
    return lstatSync(absPath).isFile()
  } catch {
    return false
  }
}

function collectStagedWorkingFiles(repoRoot, found) {
  const stagedOut = runGitOrThrow(repoRoot, ['ls-files', '--stage', '-z'])
  for (const record of stagedOut.split('\0')) {
    const tab = record.indexOf('\t')
    if (tab === -1) {
      continue
    }
    const mode = record.slice(0, tab).split(' ')[0]
    const filePath = record.slice(tab + 1)
    if (
      mode !== '120000' &&
      isInScopePath(filePath) &&
      isRegularFileNoFollow(path.join(repoRoot, filePath))
    ) {
      found.add(filePath)
    }
  }
}

export function listWorkingTreeFiles(repoRoot) {
  const found = new Set()
  collectStagedWorkingFiles(repoRoot, found)
  const othersOut = runGitOrThrow(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'])
  for (const filePath of othersOut.split('\0')) {
    if (isInScopePath(filePath) && isRegularFileNoFollow(path.join(repoRoot, filePath))) {
      found.add(filePath)
    }
  }
  return filterGeneratedFiles(repoRoot, [...found].sort(), null)
}

function linkOrCopyFile(srcPath, destPath) {
  mkdirSync(path.dirname(destPath), { recursive: true })
  try {
    linkSync(srcPath, destPath)
  } catch {
    copyFileSync(srcPath, destPath)
  }
}

function readNextBatchEntry(buffer, offset, entry) {
  const newline = buffer.indexOf(10, offset)
  if (newline === -1) {
    throw new Error(`Truncated git cat-file --batch output for ${entry.path}`)
  }
  const header = buffer.subarray(offset, newline).toString('utf8')
  const size = Number.parseInt(header.split(' ')[2], 10)
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`Unexpected git cat-file header for ${entry.path}: ${header}`)
  }
  const contentStart = newline + 1
  return {
    content: buffer.subarray(contentStart, contentStart + size),
    nextOffset: contentStart + size + 1
  }
}

function writeBatchBlobs(repoRoot, batchEntries, targetDir) {
  const input = `${batchEntries.map((entry) => entry.oid).join('\n')}\n`
  const result = runSubprocess('git', ['cat-file', '--batch'], {
    cwd: repoRoot,
    input,
    maxBuffer: 256 * 1024 * 1024,
    label: 'git cat-file --batch',
    timeoutMs: SUBPROCESS_TIMEOUTS_MS.git
  })
  if (result.status !== 0) {
    const errText = result.error?.message ?? result.stderr?.toString('utf8') ?? ''
    throw new Error(`git cat-file --batch failed: ${errText}`)
  }
  let offset = 0
  for (const entry of batchEntries) {
    const parsed = readNextBatchEntry(result.stdout, offset, entry)
    offset = parsed.nextOffset
    const dest = path.join(targetDir, entry.path)
    mkdirSync(path.dirname(dest), { recursive: true })
    writeFileSync(dest, parsed.content)
  }
}

export function materializeTreeForScan(repoRoot, treeRef, targetDir, canReuseWorkingTree = false) {
  const entries = listTreeFiles(repoRoot, treeRef)
  if (canReuseWorkingTree) {
    for (const entry of entries) {
      const srcPath = path.join(repoRoot, entry.path)
      if (!existsSync(srcPath)) {
        writeBatchBlobs(repoRoot, [entry], targetDir)
      } else {
        linkOrCopyFile(srcPath, path.join(targetDir, entry.path))
      }
    }
    return entries.map((entry) => entry.path)
  }

  const chunkSize = 512
  for (let start = 0; start < entries.length; start += chunkSize) {
    writeBatchBlobs(repoRoot, entries.slice(start, start + chunkSize), targetDir)
  }
  return entries.map((entry) => entry.path)
}

export function materializeWorkingTreeForScan(repoRoot, targetDir) {
  const files = listWorkingTreeFiles(repoRoot)
  for (const filePath of files) {
    linkOrCopyFile(path.join(repoRoot, filePath), path.join(targetDir, filePath))
  }
  return files
}
