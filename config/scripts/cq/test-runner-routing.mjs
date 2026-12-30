import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { loadPnpmInvocation } from './tools-runtime.mjs'

const WORKSPACE_PACKAGE_BUILD_SCRIPT =
  'config/scripts/workspace-package-build/build-workspace-packages.mjs'
const ROOT_TEST_WRAPPER = 'config/scripts/test-runtime/execution-policy/run-vitest.mjs'
const ROOT_VITEST_CONFIG = 'config/vitest.config.ts'
const PNPM_SCRIPT_PREFIX = ['--config.enable-pre-post-scripts=false', 'run']

function nodeStep(cwd, args) {
  return { cwd, command: process.execPath, args, shell: false }
}

async function pnpmStep(repoRoot, cwd, scriptName, scriptArgs) {
  const { command, prefixArgs, shell } = await loadPnpmInvocation(repoRoot)
  return {
    cwd,
    command,
    args: [...prefixArgs, ...PNPM_SCRIPT_PREFIX, scriptName, ...scriptArgs],
    shell
  }
}

function rootRunnerPaths(repoRoot) {
  const vitestBin = path.join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs')
  const configPath = path.join(repoRoot, ROOT_VITEST_CONFIG)
  if (!existsSync(vitestBin) || !existsSync(configPath)) {
    throw new Error('Root Vitest runner is missing. Run pnpm install first.')
  }
  return { vitestBin, configPath }
}

function rootSpec(repoRoot, files, coverage) {
  const { vitestBin, configPath } = rootRunnerPaths(repoRoot)
  const buildScript = path.join(repoRoot, WORKSPACE_PACKAGE_BUILD_SCRIPT)
  if (!existsSync(buildScript)) {
    throw new Error(`Workspace package build script is missing: ${WORKSPACE_PACKAGE_BUILD_SCRIPT}`)
  }
  // Bun workers write no V8 coverage, so coverage collection runs Vitest under Node.
  const entry = coverage ? vitestBin : path.join(repoRoot, ROOT_TEST_WRAPPER)
  return {
    prepare: [nodeStep(repoRoot, [buildScript])],
    run: nodeStep(repoRoot, [entry, 'run', '--config', configPath, '--maxWorkers=2', ...files])
  }
}

function guardrailSpec(repoRoot, files) {
  const { vitestBin, configPath } = rootRunnerPaths(repoRoot)
  return {
    prepare: [],
    run: nodeStep(repoRoot, [vitestBin, 'run', '--config', configPath, '--maxWorkers=2', ...files])
  }
}

function mobileSpec(repoRoot, files) {
  const mobileDir = path.join(repoRoot, 'mobile')
  const vitestBin = path.join(mobileDir, 'node_modules', 'vitest', 'vitest.mjs')
  if (!existsSync(vitestBin)) {
    throw new Error(
      'Mobile test dependencies are missing. Install them with: pnpm --dir mobile install'
    )
  }
  const mobileFiles = files.map((file) => path.posix.relative('mobile', file))
  return {
    prepare: [],
    run: nodeStep(mobileDir, [vitestBin, 'run', '--maxWorkers=2', ...mobileFiles])
  }
}

async function cloudSpec(repoRoot, packageDir, files) {
  if (!existsSync(path.join(repoRoot, 'cloud', 'node_modules'))) {
    throw new Error(
      'Cloud test dependencies are missing. Install them with: pnpm --dir cloud install'
    )
  }
  const packageAbs = path.join(repoRoot, packageDir)
  const manifestPath = path.join(packageAbs, 'package.json')
  const scripts = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8')).scripts
    : undefined
  if (packageDir === 'cloud' || typeof scripts?.test !== 'string') {
    throw new Error(`No package with a test script owns ${files.join(', ')}.`)
  }
  const packageFiles = files.map((file) => path.posix.relative(packageDir, file))
  return {
    prepare:
      typeof scripts.pretest === 'string'
        ? [await pnpmStep(repoRoot, packageAbs, 'pretest', [])]
        : [],
    run: await pnpmStep(repoRoot, packageAbs, 'test', [...packageFiles, '--maxWorkers=2'])
  }
}

function nodeTestSpec(repoRoot, files) {
  return { prepare: [], run: nodeStep(repoRoot, ['--test', ...files]) }
}

export async function resolveTestRunnerSpec(repoRoot, group, { coverage = false } = {}) {
  switch (group.area) {
    case 'mobile':
      return mobileSpec(repoRoot, group.files)
    case 'cloud':
      return cloudSpec(repoRoot, group.packageDir, group.files)
    case 'root':
      return rootSpec(repoRoot, group.files, coverage)
    case 'guardrail':
      return guardrailSpec(repoRoot, group.files)
    default:
      return nodeTestSpec(repoRoot, group.files)
  }
}
