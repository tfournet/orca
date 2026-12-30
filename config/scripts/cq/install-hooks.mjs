import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveGitPath, resolveRepoRoot, runGit, runGitOrThrow } from './git-commands.mjs'
import {
  EXCLUDE_MARKER_END,
  EXCLUDE_MARKER_START,
  HOOK_OWNERSHIP_MARKER,
  HOOKS_DIR,
  TOOLS_MANIFEST_DIR
} from './settings.mjs'
import { areToolsReady, resolveTools, toolsInstallDir } from './tools-runtime.mjs'

const HUSKY_SHIM_ENTRY = '.husky/pre-push'

function huskyShimContent() {
  return `${[
    '#!/bin/sh',
    HOOK_OWNERSHIP_MARKER,
    'ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || {',
    "  printf 'cq pre-push: failed to resolve repository root\\n' >&2",
    '  exit 1',
    '}',
    `HOOK="$ROOT/${HOOKS_DIR}/pre-push"`,
    'if [ ! -f "$HOOK" ]; then',
    '  printf \'cq pre-push: missing %s\\n\' "$HOOK" >&2',
    '  exit 1',
    'fi',
    'exec sh "$HOOK" "$@"'
  ].join('\n')}\n`
}

function isHuskyPath(hooksPath) {
  const normalized = hooksPath.replaceAll('\\', '/').replace(/\/+$/, '')
  return normalized === '.husky/_' || normalized.endsWith('/.husky/_')
}

function readEffectiveHooksPath(repoRoot) {
  const res = runGit(repoRoot, ['config', '--show-scope', '--get', 'core.hooksPath'])
  if (res.status !== 0 || !res.stdout.trim()) {
    return { scope: null, value: null }
  }
  const [scope, ...rest] = res.stdout.trim().split(/\s+/)
  return { scope, value: rest.join(' ') }
}

function readLocalHooksPath(repoRoot) {
  const res = runGit(repoRoot, ['config', '--local', '--get', 'core.hooksPath'])
  return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null
}

function isOwnedShim(shimPath) {
  if (!existsSync(shimPath)) {
    return false
  }
  return readFileSync(shimPath, 'utf8').includes(HOOK_OWNERSHIP_MARKER)
}

function ensureHuskyShim(repoRoot) {
  const shimPath = path.join(repoRoot, HUSKY_SHIM_ENTRY)
  if (existsSync(shimPath) && !isOwnedShim(shimPath)) {
    throw new Error(
      `Existing ${HUSKY_SHIM_ENTRY} is not guardrail-owned. Integrate config/scripts/cq/hooks/pre-push manually (see config/scripts/cq/README.md).`
    )
  }
  const desired = huskyShimContent()
  if (!existsSync(shimPath) || readFileSync(shimPath, 'utf8') !== desired) {
    mkdirSync(path.dirname(shimPath), { recursive: true })
    writeFileSync(shimPath, desired, { mode: 0o755 })
    chmodSync(shimPath, 0o755)
  }
  addExcludeEntry(repoRoot, HUSKY_SHIM_ENTRY)
}

function addExcludeEntry(repoRoot, entry) {
  const excludePath = resolveGitPath(repoRoot, 'info/exclude')
  mkdirSync(path.dirname(excludePath), { recursive: true })
  const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : ''
  const block = `${EXCLUDE_MARKER_START}\n${entry}\n${EXCLUDE_MARKER_END}\n`
  if (existing.includes(block)) {
    return
  }
  const cleaned = stripExcludeBlock(existing)
  const sep = cleaned.length > 0 && !cleaned.endsWith('\n') ? '\n' : ''
  writeFileSync(excludePath, `${cleaned}${sep}${block}`)
}

function stripExcludeBlock(text) {
  const start = text.indexOf(EXCLUDE_MARKER_START)
  if (start === -1) {
    return text
  }
  const end = text.indexOf(EXCLUDE_MARKER_END, start)
  if (end === -1) {
    return text
  }
  const after = end + EXCLUDE_MARKER_END.length
  const nextChar = text[after] === '\n' ? after + 1 : after
  return text.slice(0, start) + text.slice(nextChar)
}

function removeExcludeEntry(repoRoot) {
  const excludePath = resolveGitPath(repoRoot, 'info/exclude')
  if (!existsSync(excludePath)) {
    return
  }
  const existing = readFileSync(excludePath, 'utf8')
  const updated = stripExcludeBlock(existing)
  if (updated !== existing) {
    writeFileSync(excludePath, updated)
  }
}

function copyManifestFile(sourceDir, targetDir, fileName) {
  const src = path.join(sourceDir, fileName)
  if (!existsSync(src)) {
    throw new Error(`Missing tools manifest file: ${src}`)
  }
  copyFileSync(src, path.join(targetDir, fileName))
}

function copyToolsManifest(sourceDir, targetDir) {
  mkdirSync(targetDir, { recursive: true })
  for (const fileName of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
    copyManifestFile(sourceDir, targetDir, fileName)
  }
}

function formatPnpmFailure(res) {
  if (res.error) {
    return res.error.message
  }
  return [res.stdout, res.stderr].filter(Boolean).join('').trim()
}

function installIsolatedTools(repoRoot) {
  if (areToolsReady(repoRoot)) {
    return
  }
  const targetDir = toolsInstallDir(repoRoot)
  copyToolsManifest(path.join(repoRoot, TOOLS_MANIFEST_DIR), targetDir)
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const corepackHome = process.env.COREPACK_HOME || path.join(os.homedir(), '.cache', 'corepack')
  const res = spawnSync(pnpmCmd, ['install', '--frozen-lockfile', '--ignore-scripts'], {
    cwd: targetDir,
    env: { ...process.env, COREPACK_HOME: corepackHome },
    encoding: 'utf8',
    windowsHide: true
  })
  if (res.error || res.status !== 0) {
    throw new Error(`Failed to install isolated tools in ${targetDir}: ${formatPnpmFailure(res)}`)
  }
  resolveTools(repoRoot)
}

function installHooks(repoRoot) {
  const effective = readEffectiveHooksPath(repoRoot)
  const huskyDirExists = existsSync(path.join(repoRoot, '.husky'))

  if (effective.value && isHuskyPath(effective.value)) {
    ensureHuskyShim(repoRoot)
  } else if (!effective.value) {
    if (huskyDirExists) {
      ensureHuskyShim(repoRoot)
    }
    runGitOrThrow(repoRoot, ['config', '--local', 'core.hooksPath', HOOKS_DIR])
  } else if (effective.value === HOOKS_DIR) {
    if (huskyDirExists) {
      ensureHuskyShim(repoRoot)
    }
  } else {
    throw new Error(
      `Unknown core.hooksPath "${effective.value}" (${effective.scope}). Leaving configuration untouched; see config/scripts/cq/README.md for manual integration.`
    )
  }

  installIsolatedTools(repoRoot)
  console.log('cq install-hooks: hooks and isolated tools are installed.')
}

function verifyHuskyCheck(repoRoot, hooksPathValue) {
  if (process.env.HUSKY === '0') {
    throw new Error(
      'HUSKY=0 is set in the environment; Husky hooks are disabled and guardrails will not run.'
    )
  }
  const shimPath = path.join(repoRoot, HUSKY_SHIM_ENTRY)
  if (!isOwnedShim(shimPath)) {
    throw new Error(
      `Husky is active (${hooksPathValue}) but guardrail-owned ${HUSKY_SHIM_ENTRY} is missing.`
    )
  }
}

function checkHooks(repoRoot) {
  const effective = readEffectiveHooksPath(repoRoot)
  const prePushHook = path.join(repoRoot, HOOKS_DIR, 'pre-push')
  if (!existsSync(prePushHook)) {
    throw new Error(`Missing guardrail hook script: ${prePushHook}`)
  }

  if (effective.value && isHuskyPath(effective.value)) {
    verifyHuskyCheck(repoRoot, effective.value)
  } else if (effective.value !== HOOKS_DIR) {
    throw new Error(
      `Effective core.hooksPath (${effective.value ?? 'unset'}) will not run ${HOOKS_DIR}/pre-push.`
    )
  }

  resolveTools(repoRoot)
  console.log('cq install-hooks: ok (hooks and pinned tools verified).')
}

function uninstallHooks(repoRoot) {
  const localHooksPath = readLocalHooksPath(repoRoot)
  if (localHooksPath === HOOKS_DIR) {
    runGitOrThrow(repoRoot, ['config', '--local', '--unset', 'core.hooksPath'])
  }
  const shimPath = path.join(repoRoot, HUSKY_SHIM_ENTRY)
  if (isOwnedShim(shimPath)) {
    unlinkSync(shimPath)
  }
  removeExcludeEntry(repoRoot)
  console.log('cq install-hooks: uninstalled guardrail-owned hooks and configuration.')
}

export function runInstaller(cwd, argv) {
  const repoRoot = resolveRepoRoot(cwd)
  if (argv.includes('--check')) {
    checkHooks(repoRoot)
    return 0
  }
  if (argv.includes('--uninstall')) {
    uninstallHooks(repoRoot)
    return 0
  }
  if (argv.length > 0) {
    throw new Error(`Unknown option: ${argv.join(' ')}. Supported: --check, --uninstall`)
  }
  installHooks(repoRoot)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = runInstaller(process.cwd(), process.argv.slice(2))
  } catch (error) {
    console.error(`cq install-hooks: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
