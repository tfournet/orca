import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanGitEnv } from './git-commands.mjs'
import { dispatchPrePush } from './push-dispatcher.mjs'
import {
  createBareAndWorkRepo,
  createTempTracker,
  finalizeSeededRepo,
  gitRun,
  gitText,
  OUTER_TOOLS
} from './test-repo-harness.mjs'

const temps = createTempTracker()

function seedHookRepo() {
  const { repo, bare } = createBareAndWorkRepo(temps, 'cq-hook')
  writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const value = 1\n')
  finalizeSeededRepo(repo, 'seed')
  return { repo, bare }
}

afterEach(() => temps.cleanup())

describe('pre-push hook end-to-end (A7–A10, A12)', () => {
  it('A7: real push of HEAD and annotated tag succeed; wrong commit or 2nd ref fails without changing remote', () => {
    const { repo, bare } = seedHookRepo()
    gitText(repo, ['checkout', '-b', 'feat'])
    writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const value = 2\n')
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'update value'])
    const featSha = gitText(repo, ['rev-parse', 'HEAD'])

    expect(gitRun(repo, ['push', '-u', 'origin', 'feat']).status).toBe(0)
    expect(gitText(bare, ['rev-parse', 'refs/heads/feat'])).toBe(featSha)

    gitText(repo, ['tag', '-a', 'v0.1.0', '-m', 'annotated tag', featSha])
    expect(gitRun(repo, ['push', 'origin', 'v0.1.0']).status).toBe(0)

    gitText(repo, ['checkout', '-b', 'second', 'main'])
    writeFileSync(path.join(repo, 'src', 'other.mjs'), 'export const other = 1\n')
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'other branch'])
    gitText(repo, ['checkout', 'feat'])

    expect(gitRun(repo, ['push', 'origin', 'feat', 'second']).status).not.toBe(0)
    expect(gitRun(bare, ['rev-parse', '--verify', 'refs/heads/second']).status).not.toBe(0)
  })

  it('A8: delete-only push succeeds without code checks; empty/malformed/unresolvable stdin fails', () => {
    const { repo } = seedHookRepo()
    gitText(repo, ['checkout', '-b', 'to-delete'])
    writeFileSync(path.join(repo, 'src', 'del.mjs'), 'export const d = 1\n')
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'temp branch'])
    expect(gitRun(repo, ['push', '-u', 'origin', 'to-delete']).status).toBe(0)

    const marker = ['oxlint', 'disable-next-line'].join('-')
    writeFileSync(path.join(repo, 'src', 'del.mjs'), `// ${marker}\nexport const d = 2\n`)
    const delPush = gitRun(repo, ['push', 'origin', '--delete', 'to-delete'])
    expect(delPush.status, delPush.stderr).toBe(0)

    const hookPath = path.join(repo, 'config', 'scripts', 'cq', 'hooks', 'pre-push')
    const runRawHook = (input) =>
      spawnSync('sh', [hookPath, 'origin', '/tmp/bare'], {
        cwd: repo,
        input,
        env: cleanGitEnv(process.env),
        encoding: 'utf8'
      })
    expect(runRawHook('').status).toBe(1)
    expect(runRawHook('refs/heads/main not-a-sha\n').status).toBe(1)
    expect(
      runRawHook(`refs/heads/main ${'e'.repeat(40)} refs/heads/main ${'0'.repeat(40)}\n`).status
    ).toBe(1)
  })

  it('A9: staged, unstaged, and untracked changes refuse push even with status.showUntrackedFiles=no', () => {
    const { repo } = seedHookRepo()
    gitText(repo, ['checkout', '-b', 'feat-dirty'])
    writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const value = 3\n')
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'clean commit'])
    gitText(repo, ['config', 'status.showUntrackedFiles', 'no'])

    writeFileSync(path.join(repo, 'untracked.tmp'), 'x\n')
    expect(gitRun(repo, ['push', '-u', 'origin', 'feat-dirty']).status).not.toBe(0)
    rmSync(path.join(repo, 'untracked.tmp'))

    writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const value = 4\n')
    expect(gitRun(repo, ['push', '-u', 'origin', 'feat-dirty']).status).not.toBe(0)

    gitText(repo, ['add', 'src/app.mjs'])
    expect(gitRun(repo, ['push', '-u', 'origin', 'feat-dirty']).status).not.toBe(0)
  })

  it('A10: stdin is parsed once, shared across checks, and forwarded identically to a chained pre-push hook', async () => {
    const { repo } = seedHookRepo()
    gitText(repo, ['checkout', '-b', 'feat-chain'])
    writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const value = 5\n')
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'chain test'])
    const headSha = gitText(repo, ['rev-parse', 'HEAD'])

    const captureFile = path.join(repo, '.git', 'chained-stdin.txt')
    const origHook = path.join(repo, '.git', 'hooks', 'pre-push')
    writeFileSync(origHook, `#!/bin/sh\ncat > "${captureFile}"\nexit 0\n`, { mode: 0o755 })
    chmodSync(origHook, 0o755)

    const seenRefs = []
    const rawStdin = `refs/heads/feat-chain ${headSha} refs/heads/feat-chain ${'0'.repeat(40)}\n`
    const res = await dispatchPrePush({
      cwd: repo,
      remoteName: 'origin',
      remoteUrl: gitText(repo, ['remote', 'get-url', 'origin']),
      rawStdin,
      runRatchet: (ctx) => {
        seenRefs.push(ctx.parsedRefs)
        return { exitCode: 0 }
      },
      runExtraCheck: (ctx) => {
        seenRefs.push(ctx.parsedRefs)
        return { exitCode: 0 }
      }
    })
    expect(res.exitCode).toBe(0)
    expect(seenRefs).toHaveLength(2)
    expect(seenRefs[0]).toBe(seenRefs[1])
    expect(readFileSync(captureFile, 'utf8')).toBe(rawStdin)

    writeFileSync(origHook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    chmodSync(origHook, 0o755)
    expect(gitRun(repo, ['push', '-u', 'origin', 'feat-chain']).status).not.toBe(0)

    // Guardrail file change triggers guardrail tests before pushing.
    writeFileSync(origHook, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    writeFileSync(
      path.join(repo, 'config', 'scripts', 'cq', 'dummy.test.mjs'),
      "import { it } from 'vitest'\nit('ok', () => {})\n"
    )
    gitText(repo, ['add', 'config/scripts/cq/dummy.test.mjs'])
    gitText(repo, ['commit', '-m', 'touch guardrail file'])
    const touchedHead = gitText(repo, ['rev-parse', 'HEAD'])
    const ranTests = []
    const touchedParams = {
      cwd: repo,
      remoteName: 'origin',
      remoteUrl: gitText(repo, ['remote', 'get-url', 'origin']),
      rawStdin: `refs/heads/feat-chain ${touchedHead} refs/heads/feat-chain ${'0'.repeat(40)}\n`,
      runRatchet: () => ({ exitCode: 0 })
    }
    await dispatchPrePush({
      ...touchedParams,
      runGuardrailTests: (_root, files) => ranTests.push(...files)
    })
    expect(ranTests).toContain('config/scripts/cq/dummy.test.mjs')
    await expect(dispatchPrePush(touchedParams)).rejects.toThrow(/root Vitest runner is missing/i)
  })

  it('A12: a guardrail change refuses the push when no guardrail test files exist or listing them fails', async () => {
    const { repo } = seedHookRepo()
    gitText(repo, ['checkout', '-b', 'feat-guardrail-tests'])
    const ranTests = []
    const dispatch = (headSha, runRatchet) =>
      dispatchPrePush({
        cwd: repo,
        remoteName: 'origin',
        remoteUrl: gitText(repo, ['remote', 'get-url', 'origin']),
        rawStdin: `refs/heads/feat-guardrail-tests ${headSha} refs/heads/feat-guardrail-tests ${'0'.repeat(40)}\n`,
        runRatchet,
        runGuardrailTests: (_root, files) => ranTests.push(...files)
      })

    const readmePath = path.join(repo, 'config', 'scripts', 'cq', 'README.md')
    writeFileSync(readmePath, `${readFileSync(readmePath, 'utf8')}guardrail edit\n`)
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'touch guardrail without tests'])
    await expect(
      dispatch(gitText(repo, ['rev-parse', 'HEAD']), () => ({ exitCode: 0 }))
    ).rejects.toThrow(/no guardrail test files/i)

    writeFileSync(
      path.join(repo, 'config', 'scripts', 'cq', 'dummy.test.mjs'),
      "import { it } from 'vitest'\nit('ok', () => {})\n"
    )
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'add a guardrail test'])
    const corruptIndex = path.join(repo, '.git', 'corrupt-index')
    writeFileSync(corruptIndex, 'not an index\n')
    const originalIndex = process.env.GIT_INDEX_FILE
    try {
      await expect(
        dispatch(gitText(repo, ['rev-parse', 'HEAD']), () => {
          process.env.GIT_INDEX_FILE = corruptIndex
          return { exitCode: 0 }
        })
      ).rejects.toThrow(/Failed to list guardrail test files/)
    } finally {
      if (originalIndex === undefined) {
        delete process.env.GIT_INDEX_FILE
      } else {
        process.env.GIT_INDEX_FILE = originalIndex
      }
    }
    expect(ranTests).toEqual([])
  })

  it('A12: missing tools, missing base ref, concurrent runs, and SKIP_* env vars all fail closed', async () => {
    const { repo } = seedHookRepo()
    gitText(repo, ['checkout', '-b', 'feat-a12'])
    const marker = ['oxlint', 'disable-next-line'].join('-')
    writeFileSync(path.join(repo, 'src', 'bad.mjs'), `// ${marker}\nexport const b = 1\n`)
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'add suppression'])

    expect(
      gitRun(repo, ['push', '-u', 'origin', 'feat-a12'], {
        SKIP_RATCHET: '1',
        SKIP_MUTATION: '1'
      }).status
    ).not.toBe(0)

    writeFileSync(path.join(repo, 'src', 'bad.mjs'), 'export const b = 1\n')
    gitText(repo, ['add', '.'])
    gitText(repo, ['commit', '-m', 'remove suppression'])

    rmSync(path.join(repo, '.git', 'cq-tools'), { recursive: true, force: true })
    expect(gitRun(repo, ['push', '-u', 'origin', 'feat-a12']).status).not.toBe(0)
    symlinkSync(OUTER_TOOLS, path.join(repo, '.git', 'cq-tools'))

    gitText(repo, ['config', 'cq.forkBaseRef', 'refs/remotes/origin/nonexistent'])
    expect(gitRun(repo, ['push', '-u', 'origin', 'feat-a12']).status).not.toBe(0)
    gitText(repo, ['config', '--unset', 'cq.forkBaseRef'])

    const lockFile = path.join(repo, '.git', 'cq-pre-push.lock')
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid }))
    const concurrent = gitRun(repo, ['push', '-u', 'origin', 'feat-a12'])
    expect(concurrent.status).not.toBe(0)
    expect(concurrent.stderr).toMatch(/already running/i)
    rmSync(lockFile)

    const headSha = gitText(repo, ['rev-parse', 'HEAD'])
    const hookPath = path.join(repo, 'config', 'scripts', 'cq', 'hooks', 'pre-push')
    const stdinPayload = `refs/heads/feat-a12 ${headSha} refs/heads/feat-a12 ${'0'.repeat(40)}\n`
    const runHookAsync = () =>
      new Promise((resolve) => {
        const child = spawn(
          'sh',
          [hookPath, 'origin', gitText(repo, ['remote', 'get-url', 'origin'])],
          { cwd: repo, env: cleanGitEnv(process.env) }
        )
        child.stdin.end(stdinPayload)
        child.on('close', (code) => resolve(code))
      })
    const codes = (await Promise.all([runHookAsync(), runHookAsync()])).sort((a, b) => a - b)
    expect(codes).toEqual([0, 1])
  })
})
