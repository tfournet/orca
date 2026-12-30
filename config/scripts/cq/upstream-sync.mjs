import { isUpstreamUrl, runGit } from './git-commands.mjs'

const UPSTREAM_HINT =
  'No verified upstream commits detected. To sync upstream, configure a remote pointing to https://github.com/stablyai/orca.git and run git fetch <remote> main.'

export function findUpstreamRemote(repoRoot) {
  const res = runGit(repoRoot, ['remote', '-v'])
  if (res.error || res.status !== 0) {
    return null
  }
  for (const line of res.stdout.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim())
    if (match && isUpstreamUrl(match[2])) {
      return {
        name: match[1],
        mainRef: `refs/remotes/${match[1]}/main`
      }
    }
  }
  return null
}

function resolveCommit(repoRoot, ref) {
  const res = runGit(repoRoot, ['rev-parse', '-q', '--verify', `${ref}^{commit}`])
  if (res.error || res.status !== 0 || !res.stdout.trim()) {
    return null
  }
  return res.stdout.trim()
}

function isAncestor(repoRoot, ancestor, descendant) {
  const res = runGit(repoRoot, ['merge-base', '--is-ancestor', ancestor, descendant])
  return res.status === 0
}

function parseMergeTreeOutput(stdout) {
  const tokens = stdout.split('\0')
  const expectedTreeOid = (tokens[0] ?? '').trim()
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(expectedTreeOid)) {
    throw new Error(`Unexpected git merge-tree output: ${JSON.stringify(tokens[0] ?? '')}`)
  }
  const conflictedFiles = []
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '') {
      break
    }
    conflictedFiles.push(token)
  }
  return { expectedTreeOid, conflictedFiles }
}

function classifyConflictedFiles(repoRoot, headRef, upstreamCommit, conflictedFiles) {
  const forkConflictFiles = []
  for (const filePath of conflictedFiles) {
    const headBlob = runGit(repoRoot, ['rev-parse', '-q', '--verify', `${headRef}:${filePath}`])
    const upBlob = runGit(repoRoot, [
      'rev-parse',
      '-q',
      '--verify',
      `${upstreamCommit}:${filePath}`
    ])
    const matchesUpstream =
      headBlob.status === 0 &&
      upBlob.status === 0 &&
      headBlob.stdout.trim() === upBlob.stdout.trim()
    if (!matchesUpstream) {
      forkConflictFiles.push(filePath)
    }
  }
  return forkConflictFiles
}

function selectMergeTarget(repoRoot, baseSha, headSha, forkMainTip) {
  if (!forkMainTip || forkMainTip === baseSha) {
    return baseSha
  }
  const sharesHistory = runGit(repoRoot, ['merge-base', headSha, forkMainTip])
  return sharesHistory.status === 0 && sharesHistory.stdout.trim() ? forkMainTip : baseSha
}

function runExpectedMergeTree(repoRoot, mergeTarget, upstreamCommit) {
  const mergeRes = runGit(repoRoot, [
    'merge-tree',
    '--write-tree',
    '--name-only',
    '-z',
    mergeTarget,
    upstreamCommit
  ])
  if (mergeRes.error || (mergeRes.status !== 0 && mergeRes.status !== 1)) {
    const detail = mergeRes.error?.message ?? (mergeRes.stderr || '').trim()
    throw new Error(`git merge-tree failed (Git 2.38+ required): ${detail}`)
  }
  return parseMergeTreeOutput(mergeRes.stdout)
}

function resolveNewUpstreamCommit(repoRoot, baseSha, headSha, upstreamMainSha) {
  const mbRes = runGit(repoRoot, ['merge-base', headSha, upstreamMainSha])
  if (mbRes.error || mbRes.status !== 0 || !mbRes.stdout.trim()) {
    return { upstreamCommit: null, hint: UPSTREAM_HINT }
  }
  const upstreamCommit = mbRes.stdout.trim()
  if (isAncestor(repoRoot, upstreamCommit, baseSha)) {
    return { upstreamCommit: null, hint: null }
  }
  return { upstreamCommit, hint: null }
}

export function analyzeUpstreamSync(repoRoot, baseSha, headRef, forkMainTip) {
  const remote = findUpstreamRemote(repoRoot)
  if (!remote) {
    return { isUpstreamSync: false, upstreamConfigured: false, hint: UPSTREAM_HINT }
  }
  const upstreamMainSha = resolveCommit(repoRoot, remote.mainRef)
  if (!upstreamMainSha) {
    return {
      isUpstreamSync: false,
      upstreamConfigured: true,
      hint: `Upstream remote "${remote.name}" is configured, but ${remote.mainRef} is missing locally. Run: git fetch ${remote.name} main`
    }
  }
  const headSha = resolveCommit(repoRoot, headRef)
  if (!headSha) {
    throw new Error(`Cannot resolve commit ${headRef} for upstream sync analysis.`)
  }
  const found = resolveNewUpstreamCommit(repoRoot, baseSha, headSha, upstreamMainSha)
  if (!found.upstreamCommit) {
    return { isUpstreamSync: false, upstreamConfigured: true, hint: found.hint }
  }

  const mergeTarget = selectMergeTarget(repoRoot, baseSha, headSha, forkMainTip)
  const { expectedTreeOid, conflictedFiles } = runExpectedMergeTree(
    repoRoot,
    mergeTarget,
    found.upstreamCommit
  )
  const forkConflictFiles = classifyConflictedFiles(
    repoRoot,
    headSha,
    found.upstreamCommit,
    conflictedFiles
  )

  return {
    isUpstreamSync: true,
    upstreamConfigured: true,
    upstreamRemote: remote.name,
    upstreamCommit: found.upstreamCommit,
    mergeTarget,
    expectedTreeOid,
    conflictedFiles,
    forkConflictFiles,
    hint: null
  }
}
