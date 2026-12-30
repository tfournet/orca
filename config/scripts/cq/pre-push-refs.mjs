import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { isUpstreamUrl, resolveObjectHashLength, runGit, sanitizeUrl } from './git-commands.mjs'
import { DEFAULT_FORK_BASE_REF, FORK_BASE_CONFIG_KEY } from './settings.mjs'

function isValidHexOid(value, hashLength) {
  if (typeof value !== 'string' || value.length !== hashLength) {
    return false
  }
  return /^[0-9a-f]+$/.test(value)
}

function isZeroOid(value, hashLength) {
  return value === '0'.repeat(hashLength)
}

function parseRefLine(rawLine, hashLength) {
  const fields = rawLine.trim().split(/\s+/)
  if (fields.length !== 4) {
    throw new Error(
      `Malformed pre-push stdin line (expected four fields): ${JSON.stringify(rawLine)}`
    )
  }
  const [localRef, localSha, remoteRef, remoteSha] = fields
  if (!isValidHexOid(localSha, hashLength)) {
    throw new Error(`Invalid local SHA in pre-push stdin: ${JSON.stringify(localSha)}`)
  }
  if (!isValidHexOid(remoteSha, hashLength)) {
    throw new Error(`Invalid remote SHA in pre-push stdin: ${JSON.stringify(remoteSha)}`)
  }
  return Object.freeze({
    localRef,
    localSha,
    remoteRef,
    remoteSha,
    isDeletion: isZeroOid(localSha, hashLength)
  })
}

export function parsePrePushStdin(rawText, hashLength) {
  if (typeof rawText !== 'string') {
    throw new Error('Pre-push stdin must be a string.')
  }
  const lines = rawText.split(/\r?\n/).filter((line) => line.trim().length > 0)
  if (lines.length === 0) {
    throw new Error(
      'Refusing empty pre-push stdin. Use node config/scripts/cq/ratchet.mjs for manual checks.'
    )
  }
  const refs = Object.freeze(lines.map((line) => parseRefLine(line, hashLength)))
  const pushedRefs = Object.freeze(refs.filter((ref) => !ref.isDeletion))
  return Object.freeze({
    rawStdin: rawText,
    refs,
    pushedRefs,
    deleteOnly: pushedRefs.length === 0
  })
}

export function readPrePushStdin(cwd, stdinStream = process.stdin) {
  if (stdinStream.isTTY) {
    throw new Error(
      'Refusing terminal stdin in pre-push hook. Use node config/scripts/cq/ratchet.mjs for manual checks.'
    )
  }
  const hashLength = resolveObjectHashLength(cwd)
  const rawText = readFileSync(0, 'utf8')
  return parsePrePushStdin(rawText, hashLength)
}

export function checkDestinationNotUpstream(repoRoot, remoteName, remoteUrl) {
  const candidates = []
  if (remoteUrl) {
    candidates.push(remoteUrl)
  }
  if (remoteName) {
    const lookedUp = runGit(repoRoot, ['remote', 'get-url', '--push', remoteName])
    if (lookedUp.status === 0 && lookedUp.stdout.trim()) {
      candidates.push(lookedUp.stdout.trim())
    }
    const fetchUrl = runGit(repoRoot, ['remote', 'get-url', remoteName])
    if (fetchUrl.status === 0 && fetchUrl.stdout.trim()) {
      candidates.push(fetchUrl.stdout.trim())
    }
  }
  for (const candidate of candidates) {
    if (isUpstreamUrl(candidate)) {
      throw new Error(
        `Refusing push to upstream repository (${sanitizeUrl(candidate)}). Push fork guardrails only to your fork.`
      )
    }
  }
}

function verifySkipWorktreeFile(repoRoot, relPath) {
  const absPath = path.join(repoRoot, relPath)
  if (!existsSync(absPath)) {
    return
  }
  const diskHash = runGit(repoRoot, ['hash-object', '--', absPath])
  const headHash = runGit(repoRoot, ['rev-parse', '-q', '--verify', `HEAD:${relPath}`])
  if (diskHash.status !== 0 || headHash.status !== 0) {
    throw new Error(`Cannot verify sparse skip-worktree file ${relPath} against HEAD.`)
  }
  if (diskHash.stdout.trim() !== headHash.stdout.trim()) {
    throw new Error(
      `Working tree has modified skip-worktree file ${relPath} that differs from HEAD.`
    )
  }
}

function checkIndexFlags(repoRoot) {
  const ls = runGit(repoRoot, ['ls-files', '-v', '-z'])
  if (ls.error || ls.status !== 0) {
    throw new Error(`Failed to inspect git index flags: ${(ls.stderr || '').trim()}`)
  }
  for (const entry of ls.stdout.split('\0')) {
    if (!entry) {
      continue
    }
    const tag = entry[0]
    const relPath = entry.slice(2)
    if (tag >= 'a' && tag <= 'z') {
      throw new Error(
        `Refusing push with assume-unchanged file ${relPath}. Clear it with git update-index --no-assume-unchanged.`
      )
    }
    if (tag === 'S') {
      verifySkipWorktreeFile(repoRoot, relPath)
    }
  }
}

export function validateWorkingTreeClean(repoRoot) {
  const status = runGit(repoRoot, [
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--ignore-submodules=none'
  ])
  if (status.error || status.status !== 0) {
    const detail = status.error?.message ?? (status.stderr || '').trim()
    throw new Error(`Failed to check working tree status: ${detail}`)
  }
  if (status.stdout.length > 0) {
    throw new Error('Refusing push from a dirty working tree. Commit, stash, or clean files first.')
  }
  checkIndexFlags(repoRoot)
}

function peelCommit(repoRoot, ref) {
  const peeled = runGit(repoRoot, ['rev-parse', '-q', '--verify', `${ref.localSha}^{commit}`])
  if (peeled.error || peeled.status !== 0 || !peeled.stdout.trim()) {
    throw new Error(
      `Cannot resolve pushed object ${ref.localSha} (${ref.localRef}) to a commit in this clone.`
    )
  }
  return peeled.stdout.trim()
}

export function validatePushedRefs(repoRoot, parsed, remoteName, remoteUrl) {
  checkDestinationNotUpstream(repoRoot, remoteName, remoteUrl)
  const headResult = runGit(repoRoot, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'])
  if (headResult.error || headResult.status !== 0 || !headResult.stdout.trim()) {
    throw new Error('Refusing push from unborn or unresolvable HEAD.')
  }
  const headSha = headResult.stdout.trim()
  for (const ref of parsed.pushedRefs) {
    const commitSha = peelCommit(repoRoot, ref)
    if (commitSha !== headSha) {
      throw new Error(
        `Refusing push of ${ref.localRef} (${commitSha}): only HEAD (${headSha}) can be pushed.`
      )
    }
  }
  validateWorkingTreeClean(repoRoot)
  return { headSha, uniqueCommits: [headSha] }
}

function configuredForkBaseRef(repoRoot) {
  const configured = runGit(repoRoot, ['config', '--get', FORK_BASE_CONFIG_KEY])
  if (configured.status === 0 && configured.stdout.trim()) {
    return configured.stdout.trim()
  }
  return DEFAULT_FORK_BASE_REF
}

function computeMergeBase(repoRoot, headSha, targetCommit, label) {
  const mb = runGit(repoRoot, ['merge-base', headSha, targetCommit])
  if (mb.error || mb.status !== 0 || !mb.stdout.trim()) {
    throw new Error(`Cannot compute merge-base between HEAD and ${label}.`)
  }
  return mb.stdout.trim()
}

function findDirectMainRemoteSha(pushedRefs) {
  for (const ref of pushedRefs) {
    if (ref.remoteRef === 'refs/heads/main' && !/^0+$/.test(ref.remoteSha)) {
      return ref.remoteSha
    }
  }
  return null
}

export function resolveForkBase(repoRoot, headSha, pushedRefs = []) {
  const directRemoteSha = findDirectMainRemoteSha(pushedRefs)
  if (directRemoteSha) {
    const verify = runGit(repoRoot, ['rev-parse', '-q', '--verify', `${directRemoteSha}^{commit}`])
    if (verify.error || verify.status !== 0 || !verify.stdout.trim()) {
      throw new Error(
        `Remote main commit ${directRemoteSha} is missing locally. Run git fetch before pushing.`
      )
    }
    const remoteCommit = verify.stdout.trim()
    return {
      baseSha: computeMergeBase(repoRoot, headSha, remoteCommit, remoteCommit),
      forkMainTip: remoteCommit,
      baseSource: remoteCommit
    }
  }

  const baseRef = configuredForkBaseRef(repoRoot)
  const resolved = runGit(repoRoot, ['rev-parse', '-q', '--verify', `${baseRef}^{commit}`])
  if (resolved.error || resolved.status !== 0 || !resolved.stdout.trim()) {
    throw new Error(
      `Fork base ref ${baseRef} is missing. Fetch origin/main or configure ${FORK_BASE_CONFIG_KEY}.`
    )
  }
  const forkMainTip = resolved.stdout.trim()
  return {
    baseSha: computeMergeBase(repoRoot, headSha, forkMainTip, baseRef),
    forkMainTip,
    baseSource: baseRef
  }
}
