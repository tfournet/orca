import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import path from 'node:path'
import { resolveGitDir } from './git-commands.mjs'

const LOCK_FILENAME = 'cq-pre-push.lock'
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']

function describeLockHolder(lockPath) {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8'))
    if (parsed && typeof parsed.pid === 'number') {
      return `pid ${parsed.pid}`
    }
  } catch {
    return 'another process'
  }
  return 'another process'
}

export function acquireWorktreeLock(repoRoot) {
  const lockPath = path.join(resolveGitDir(repoRoot), LOCK_FILENAME)
  let fd
  try {
    fd = openSync(lockPath, 'wx')
    writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))
    closeSync(fd)
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      const holder = describeLockHolder(lockPath)
      throw new Error(
        `Pre-push check is already running in this worktree (lock held by ${holder} at ${lockPath}).`
      )
    }
    throw error
  }

  let released = false
  const cleanup = () => {
    if (released) {
      return
    }
    released = true
    try {
      unlinkSync(lockPath)
    } catch {
      // Lock already removed.
    }
  }

  const onSignal = (signal) => {
    cleanup()
    process.kill(process.pid, signal)
  }

  for (const signal of SIGNALS) {
    process.once(signal, onSignal)
  }

  return {
    lockPath,
    release() {
      for (const signal of SIGNALS) {
        process.off(signal, onSignal)
      }
      cleanup()
    }
  }
}
