import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { UPSTREAM_REPO_SLUG } from './settings.mjs'

const GIT_LOCATION_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_QUARANTINE_PATH',
  'GIT_CONFIG',
  'GIT_CEILING_DIRECTORIES',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_SHALLOW_FILE',
  'GIT_REPLACE_REF_BASE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_SUPER_PREFIX'
]

export function cleanGitEnv(sourceEnv) {
  const cleaned = { ...sourceEnv }
  for (const name of GIT_LOCATION_ENV_VARS) {
    delete cleaned[name]
  }
  return cleaned
}

export function runGit(cwd, args, extraEnv, input) {
  const env = extraEnv ? { ...process.env, ...extraEnv } : process.env
  return spawnSync('git', args, {
    cwd,
    env,
    input,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true
  })
}

function formatGitFailure(args, result) {
  const detail = [result.stderr, result.stdout].filter(Boolean).join('').trim()
  return `git ${args.join(' ')} exited ${result.status}${detail ? `: ${detail}` : ''}`
}

export function runGitOrThrow(cwd, args, input) {
  const result = runGit(cwd, args, undefined, input)
  if (result.error) {
    throw new Error(`git ${args[0]} failed to start: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(formatGitFailure(args, result))
  }
  return result.stdout
}

export function resolveRepoRoot(cwd) {
  return path.resolve(runGitOrThrow(cwd, ['rev-parse', '--show-toplevel']).trim())
}

export function resolveGitDir(cwd) {
  return path.resolve(cwd, runGitOrThrow(cwd, ['rev-parse', '--git-dir']).trim())
}

export function resolveGitCommonDir(cwd) {
  return path.resolve(cwd, runGitOrThrow(cwd, ['rev-parse', '--git-common-dir']).trim())
}

export function resolveGitPath(cwd, relativePath) {
  return path.resolve(cwd, runGitOrThrow(cwd, ['rev-parse', '--git-path', relativePath]).trim())
}

export function resolveObjectHashLength(cwd) {
  const result = runGit(cwd, ['rev-parse', '--show-object-format'])
  if (result.status !== 0) {
    throw new Error(`failed to determine git object format: ${(result.stderr || '').trim()}`)
  }
  const format = result.stdout.trim()
  if (format === 'sha256') {
    return 64
  }
  if (format === 'sha1') {
    return 40
  }
  throw new Error(`unsupported git object format: ${format}`)
}

function parseRemoteSlug(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return null
  }
  const trimmed = rawUrl.trim()
  const scpMatch = /^(?:[^@\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed)
  if (scpMatch && !trimmed.includes('://')) {
    const host = scpMatch[1].toLowerCase()
    const repoPath = scpMatch[2]
      .replace(/^\/+/, '')
      .replace(/\.git$/i, '')
      .toLowerCase()
    return `${host}/${repoPath}`
  }
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    const repoPath = parsed.pathname
      .replace(/^\/+/, '')
      .replace(/\.git$/i, '')
      .toLowerCase()
    return `${host}/${repoPath}`
  } catch {
    return null
  }
}

export function isUpstreamUrl(rawUrl) {
  const slug = parseRemoteSlug(rawUrl)
  return slug === `github.com/${UPSTREAM_REPO_SLUG.toLowerCase()}`
}

export function sanitizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return ''
  }
  const trimmed = rawUrl.trim()
  try {
    const parsed = new URL(trimmed)
    parsed.username = ''
    parsed.password = ''
    return parsed.toString()
  } catch {
    return trimmed.replace(/^([^:/\s@]+):[^@\s]+@/, '')
  }
}
