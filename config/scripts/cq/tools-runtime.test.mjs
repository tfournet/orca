import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanGitEnv, isUpstreamUrl, sanitizeUrl } from './git-commands.mjs'
import { TOOL_VERSIONS } from './settings.mjs'
import { resolveTools } from './tools-runtime.mjs'

const tempDirs = []

function makeTempDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initTempRepo() {
  const dir = makeTempDir('cq-tools-repo-')
  const env = cleanGitEnv(process.env)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env, stdio: 'ignore' })
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe('git URL classification and environment hygiene', () => {
  it('identifies upstream repository URLs across schemes without leaking credentials', () => {
    expect(isUpstreamUrl('https://github.com/stablyai/orca.git')).toBe(true)
    expect(isUpstreamUrl('https://user:secret-token@github.com/stablyai/orca.git')).toBe(true)
    expect(isUpstreamUrl('git@github.com:stablyai/orca.git')).toBe(true)
    expect(isUpstreamUrl('ssh://git@github.com/StablyAI/Orca')).toBe(true)
    expect(isUpstreamUrl('https://github.com/example-fork/orca.git')).toBe(false)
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
    const outerTools = path.resolve(import.meta.dirname, '../../../.git/cq-tools')
    symlinkSync(outerTools, path.join(repo, '.git', 'cq-tools'))
    const resolved = resolveTools(repo)
    expect(resolved.versions).toEqual(TOOL_VERSIONS)
    expect(resolved.jscpdBin).toContain('run-jscpd.js')
    expect(resolved.c8Bin).toContain('c8.js')
  })
})
