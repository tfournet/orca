import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveGitCommonDir } from './git-commands.mjs'
import { TOOL_VERSIONS } from './settings.mjs'

const PNPM_CLI_RESOLVER = 'config/scripts/tool-invocation/pnpm-cli-invocation.mjs'

export function toolsInstallDir(cwd) {
  return path.join(resolveGitCommonDir(cwd), 'cq-tools')
}

export async function loadPnpmInvocation(repoRoot, resolverOptions) {
  const resolverPath = path.join(repoRoot, PNPM_CLI_RESOLVER)
  if (!existsSync(resolverPath)) {
    throw new Error(
      `Missing ${PNPM_CLI_RESOLVER}, which the guardrails load only when they must run pnpm (isolated tool install, cloud test scripts). Restore it and retry.`
    )
  }
  const resolver = await import(pathToFileURL(resolverPath).href)
  if (typeof resolver.resolvePnpmCliInvocation !== 'function') {
    throw new Error(`${PNPM_CLI_RESOLVER} does not export resolvePnpmCliInvocation.`)
  }
  return resolver.resolvePnpmCliInvocation(resolverOptions)
}

function readPackageVersion(pkgJsonPath) {
  if (!existsSync(pkgJsonPath)) {
    return null
  }
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    return typeof parsed?.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

function verifyPackage(toolsDir, name, expectedVersion) {
  const pkgDir = path.join(toolsDir, 'node_modules', name)
  const actualVersion = readPackageVersion(path.join(pkgDir, 'package.json'))
  if (actualVersion === null) {
    throw new Error(
      `Missing isolated tool ${name}@${expectedVersion} in ${toolsDir}. Run: sh config/scripts/cq/install-hooks.sh`
    )
  }
  if (actualVersion !== expectedVersion) {
    throw new Error(
      `Isolated tool ${name} version mismatch: found ${actualVersion}, expected ${expectedVersion}. Run: sh config/scripts/cq/install-hooks.sh`
    )
  }
  return pkgDir
}

export function resolveTools(cwd) {
  const toolsDir = toolsInstallDir(cwd)
  if (!existsSync(toolsDir)) {
    throw new Error(
      `Isolated tools directory missing (${toolsDir}). Run: sh config/scripts/cq/install-hooks.sh`
    )
  }

  const jscpdDir = verifyPackage(toolsDir, 'jscpd', TOOL_VERSIONS.jscpd)
  const c8Dir = verifyPackage(toolsDir, 'c8', TOOL_VERSIONS.c8)
  const tsDir = verifyPackage(toolsDir, 'typescript', TOOL_VERSIONS.typescript)

  const jscpdBin = path.join(jscpdDir, 'run-jscpd.js')
  const c8Bin = path.join(c8Dir, 'bin', 'c8.js')
  const tsEntry = path.join(tsDir, 'lib', 'typescript.js')

  for (const [label, filePath] of [
    ['jscpd binary', jscpdBin],
    ['c8 binary', c8Bin],
    ['typescript entry', tsEntry]
  ]) {
    if (!existsSync(filePath)) {
      throw new Error(
        `Isolated ${label} missing at ${filePath}. Run: sh config/scripts/cq/install-hooks.sh`
      )
    }
  }

  return {
    toolsDir,
    versions: { ...TOOL_VERSIONS },
    jscpdBin,
    c8Bin,
    c8PackageJson: path.join(c8Dir, 'package.json'),
    tsEntry
  }
}

export function areToolsReady(cwd) {
  try {
    resolveTools(cwd)
    return true
  } catch {
    return false
  }
}

export function loadPinnedTypeScript(tools) {
  const req = createRequire(tools.tsEntry)
  return req(tools.tsEntry)
}

export function loadCoverageConverters(tools) {
  const c8Req = createRequire(realpathSync(tools.c8PackageJson))
  return {
    v8ToIstanbul: c8Req('v8-to-istanbul'),
    v8Coverage: c8Req('@bcoe/v8-coverage')
  }
}
