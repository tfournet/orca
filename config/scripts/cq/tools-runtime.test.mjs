import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanGitEnv, isUpstreamUrl, sanitizeUrl } from './git-commands.mjs'
import { TOOL_VERSIONS } from './settings.mjs'
import {
  copyPnpmCliInvocationIntoRepo,
  createTempTracker,
  gitText,
  OUTER_TOOLS
} from './test-repo-harness.mjs'
import { loadPnpmInvocation, resolveTools } from './tools-runtime.mjs'

const temps = createTempTracker()

function initTempRepo() {
  const dir = temps.makeDir('cq-tools-repo-')
  gitText(dir, ['init', '-b', 'main'])
  return dir
}

afterEach(() => temps.cleanup())

describe('pnpm invocation', () => {
  it('defers to the repository resolver, including a native PNPM_HOME binary on Windows', async () => {
    const repo = initTempRepo()
    await expect(loadPnpmInvocation(repo)).rejects.toThrow(/pnpm-cli-invocation\.mjs/)
    copyPnpmCliInvocationIntoRepo(repo)

    const { npm_execpath } = process.env
    process.env.npm_execpath = '/elsewhere/pnpm/dist/pnpm.cjs'
    try {
      expect(await loadPnpmInvocation(repo)).toEqual({
        command: process.execPath,
        prefixArgs: ['/elsewhere/pnpm/dist/pnpm.cjs'],
        shell: false
      })
    } finally {
      if (npm_execpath === undefined) {
        delete process.env.npm_execpath
      } else {
        process.env.npm_execpath = npm_execpath
      }
    }

    const pnpmHome = path.win32.join(repo, 'pnpm-home')
    expect(
      await loadPnpmInvocation(repo, {
        platform: 'win32',
        pnpmHome,
        fileExists: (candidate) => candidate === path.win32.join(pnpmHome, 'pnpm.exe')
      })
    ).toEqual({ command: path.win32.join(pnpmHome, 'pnpm.exe'), prefixArgs: [], shell: false })
  })
})

describe('git URL classification and environment hygiene', () => {
  it('identifies upstream repository URLs across schemes and path suffixes without leaking credentials', () => {
    expect(isUpstreamUrl('https://github.com/stablyai/orca.git')).toBe(true)
    expect(isUpstreamUrl('https://user:secret-token@github.com/stablyai/orca.git')).toBe(true)
    expect(isUpstreamUrl('git@github.com:stablyai/orca.git')).toBe(true)
    expect(isUpstreamUrl('ssh://git@github.com/StablyAI/Orca')).toBe(true)
    for (const suffix of ['/', '.git/', '//', '.git//']) {
      expect(isUpstreamUrl(`https://github.com/stablyai/orca${suffix}`)).toBe(true)
      expect(isUpstreamUrl(`ssh://git@github.com/stablyai/orca${suffix}`)).toBe(true)
      expect(isUpstreamUrl(`git@github.com:stablyai/orca${suffix}`)).toBe(true)
    }
    expect(isUpstreamUrl('https://github.com/example-fork/orca.git')).toBe(false)
    expect(isUpstreamUrl('https://github.com/example-fork/orca/')).toBe(false)
    expect(isUpstreamUrl('/tmp/local-bare.git')).toBe(false)
    expect(sanitizeUrl('https://user:secret-token@github.com/stablyai/orca.git')).toBe(
      'https://github.com/stablyai/orca.git'
    )
    expect(sanitizeUrl('https://user:secret-token@github.com/stablyai/orca.git')).not.toContain(
      'secret-token'
    )
  })

  it('strips inherited git location variables', () => {
    const cleaned = cleanGitEnv({
      PATH: '/usr/bin',
      GIT_DIR: '/outer/.git',
      GIT_WORK_TREE: '/outer',
      GIT_INDEX_FILE: '/outer/.git/index',
      GIT_COMMON_DIR: '/outer/.git',
      CUSTOM_KEEP: 'ok'
    })
    expect(cleaned.GIT_DIR).toBeUndefined()
    expect(cleaned.GIT_WORK_TREE).toBeUndefined()
    expect(cleaned.GIT_INDEX_FILE).toBeUndefined()
    expect(cleaned.GIT_COMMON_DIR).toBeUndefined()
    expect(cleaned.CUSTOM_KEEP).toBe('ok')
  })
})

describe('isolated tools resolution', () => {
  it('fails closed when tools are missing from the git common directory', () => {
    const repo = initTempRepo()
    expect(() => resolveTools(repo)).toThrow(/install-hooks/i)
  })

  it('fails closed when an installed tool version mismatches the pinned version', () => {
    const repo = initTempRepo()
    const toolsDir = path.join(repo, '.git', 'cq-tools', 'node_modules')
    for (const [name, version] of Object.entries(TOOL_VERSIONS)) {
      const pkgDir = path.join(toolsDir, name)
      mkdirSync(pkgDir, { recursive: true })
      const actualVersion = name === 'jscpd' ? '0.0.1' : version
      writeFileSync(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({ name, version: actualVersion })
      )
    }
    expect(() => resolveTools(repo)).toThrow(/jscpd.*0\.0\.1.*5\.4\.3/)
  })

  it('resolves pinned tools when installed in the git common directory', () => {
    const repo = initTempRepo()
    symlinkSync(OUTER_TOOLS, path.join(repo, '.git', 'cq-tools'))
    const resolved = resolveTools(repo)
    expect(resolved.versions).toEqual(TOOL_VERSIONS)
    expect(resolved.jscpdBin).toContain('run-jscpd.js')
    expect(resolved.c8Bin).toContain('c8.js')
  })
})
