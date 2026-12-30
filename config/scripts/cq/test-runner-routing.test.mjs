import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectCoverageForFiles } from './coverage-runner.mjs'
import {
  copyPnpmCliInvocationIntoRepo,
  createTempTracker,
  gitText,
  OUTER_TOOLS,
  removePnpmCliInvocationFromRepo,
  withFakePnpmOnPath,
  writeExecutableFile
} from './test-repo-harness.mjs'
import { resolveTestRunnerSpec } from './test-runner-routing.mjs'
import { resolveTools } from './tools-runtime.mjs'

const temps = createTempTracker()

const MINI_VITEST = [
  "import { pathToFileURL } from 'node:url'",
  "import path from 'node:path'",
  'for (const file of process.argv.slice(2).filter((arg) => /\\.test\\.(?:mjs|ts)$/.test(arg))) {',
  '  await import(pathToFileURL(path.resolve(file)).href)',
  '}',
  ''
].join('\n')

const SCORE_SOURCE = `${[
  'export function branchy(a, b, c) {',
  '  if (a > 0) {',
  '    if (b > 0) return a + b',
  '    return a',
  '  }',
  '  if (c > 0) return c',
  '  return 0',
  '}'
].join('\n')}\n`

const SCORE_TEST = `${[
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { branchy } from './score.mjs'",
  "test('covers branchy', () => {",
  '  assert.equal(branchy(1, 2, 0), 3)',
  '  assert.equal(branchy(0, 0, 0), 0)',
  '})'
].join('\n')}\n`

function writeFile(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
}

function argvRecorder(recordPath) {
  return `${[
    "import { appendFileSync } from 'node:fs'",
    `appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify(process.argv.slice(2)) + '\\n')`,
    ''
  ].join('\n')}`
}

function initFixtureRepo(prefix) {
  const repo = temps.makeDir(prefix)
  gitText(repo, ['init', '-b', 'main'])
  symlinkSync(OUTER_TOOLS, path.join(repo, '.git', 'cq-tools'))
  return repo
}

function initRootRunnerFixture(prefix, buildScript) {
  const repo = initFixtureRepo(prefix)
  writeFile(path.join(repo, 'config', 'vitest.config.ts'), 'export default {}\n')
  writeFile(path.join(repo, 'node_modules', 'vitest', 'vitest.mjs'), MINI_VITEST)
  writeFile(
    path.join(repo, 'config', 'scripts', 'workspace-package-build', 'build-workspace-packages.mjs'),
    buildScript
  )
  return repo
}

afterEach(() => temps.cleanup())

describe('runner routing (root build, cloud package runner)', () => {
  it('builds workspace packages before collecting root coverage', async () => {
    const buildArgs = path.join(temps.makeDir('cq-route-log-'), 'build-args.jsonl')
    const repo = initRootRunnerFixture('cq-route-root-', argvRecorder(buildArgs))
    writeFile(path.join(repo, 'src', 'score.mjs'), SCORE_SOURCE)
    writeFile(path.join(repo, 'src', 'score.test.mjs'), SCORE_TEST)

    const tools = resolveTools(repo)
    const covMap = await collectCoverageForFiles({
      repoRoot: repo,
      tools,
      testFiles: ['src/score.test.mjs'],
      targetFiles: ['src/score.mjs']
    })
    expect(readFileSync(buildArgs, 'utf8')).toBe('[]\n')
    expect(covMap.get('src/score.mjs')).toBeDefined()
  })

  it('runs pass/fail root tests through the repository wrapper after the workspace build', async () => {
    const invocations = path.join(temps.makeDir('cq-route-log-'), 'invocations.jsonl')
    const repo = initRootRunnerFixture('cq-route-wrapper-', argvRecorder(invocations))
    writeFile(
      path.join(repo, 'config', 'scripts', 'test-runtime', 'execution-policy', 'run-vitest.mjs'),
      argvRecorder(invocations)
    )

    const spec = await resolveTestRunnerSpec(repo, {
      area: 'root',
      packageDir: '.',
      files: ['src/a.test.ts', 'src/b.test.ts']
    })
    for (const step of [...spec.prepare, spec.run]) {
      const run = spawnSync(step.command, step.args, { cwd: step.cwd, encoding: 'utf8' })
      expect(run.status).toBe(0)
    }
    expect(readFileSync(invocations, 'utf8')).toBe(
      `[]\n${JSON.stringify([
        'run',
        '--config',
        path.join(repo, 'config', 'vitest.config.ts'),
        '--maxWorkers=2',
        'src/a.test.ts',
        'src/b.test.ts'
      ])}\n`
    )
  })

  it('does not let preparation coverage satisfy the missing-coverage check', async () => {
    const repo = initFixtureRepo('cq-route-coverage-')
    copyPnpmCliInvocationIntoRepo(repo)
    const relayDir = path.join(repo, 'cloud', 'apps', 'relay')
    mkdirSync(path.join(repo, 'cloud', 'node_modules'), { recursive: true })
    writeFile(
      path.join(repo, 'cloud', 'package.json'),
      JSON.stringify({ name: 'orca-cloud', private: true })
    )
    writeFile(
      path.join(relayDir, 'package.json'),
      JSON.stringify({
        name: '@orca-cloud/relay',
        scripts: { pretest: 'node pretest.mjs', test: 'no-node-process-here' }
      })
    )
    writeFile(path.join(relayDir, 'pretest.mjs'), '')
    writeFile(path.join(relayDir, 'src', 'a.ts'), SCORE_SOURCE)
    writeFile(path.join(relayDir, 'src', 'a.test.ts'), SCORE_TEST.replace('./score.mjs', './a.ts'))
    const fakeBin = path.join(repo, 'fake-bin')
    // Only the preparation step is a Node process; the test step writes no V8 coverage.
    writeExecutableFile(
      path.join(fakeBin, 'pnpm'),
      [
        '#!/bin/sh',
        'case " $* " in',
        '  *" run pretest "*) exec node pretest.mjs ;;',
        '  *" run test "*) exit 0 ;;',
        'esac',
        ''
      ].join('\n')
    )

    await expect(
      withFakePnpmOnPath(fakeBin, () =>
        collectCoverageForFiles({
          repoRoot: repo,
          tools: resolveTools(repo),
          testFiles: ['cloud/apps/relay/src/a.test.ts'],
          targetFiles: ['cloud/apps/relay/src/a.ts']
        })
      )
    ).rejects.toThrow(/produced no V8 coverage data/)
  })

  it('prepares and runs cloud tests through the nearest package test script with explicit selectors', async () => {
    const repo = initFixtureRepo('cq-route-cloud-')
    const relayDir = path.join(repo, 'cloud', 'apps', 'relay')
    mkdirSync(path.join(repo, 'cloud', 'node_modules'), { recursive: true })
    writeFile(
      path.join(repo, 'cloud', 'package.json'),
      JSON.stringify({ name: 'orca-cloud', private: true })
    )
    writeFile(
      path.join(relayDir, 'package.json'),
      JSON.stringify({
        name: '@orca-cloud/relay',
        scripts: { pretest: 'node pretest-placeholder.mjs', test: 'node runner-placeholder.mjs' }
      })
    )
    writeFile(path.join(relayDir, 'src', 'a.ts'), SCORE_SOURCE)
    writeFile(path.join(relayDir, 'src', 'a.test.ts'), SCORE_TEST.replace('./score.mjs', './a.ts'))
    writeFile(path.join(repo, 'cloud', 'mini-vitest.mjs'), MINI_VITEST)
    copyPnpmCliInvocationIntoRepo(repo)
    const fakeBin = path.join(repo, 'fake-bin')
    const recordPath = path.join(repo, 'pnpm-record.txt')
    writeExecutableFile(
      path.join(fakeBin, 'pnpm'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> "${recordPath}"`,
        'case " $* " in *" run test "*) ;; *) exit 0 ;; esac',
        'while [ "$1" != test ]; do shift; done',
        'shift',
        `exec node "${path.join(repo, 'cloud', 'mini-vitest.mjs')}" "$@"`,
        ''
      ].join('\n')
    )

    const tools = resolveTools(repo)
    const covMap = await withFakePnpmOnPath(fakeBin, () =>
      collectCoverageForFiles({
        repoRoot: repo,
        tools,
        testFiles: ['cloud/apps/relay/src/a.test.ts'],
        targetFiles: ['cloud/apps/relay/src/a.ts']
      })
    )
    expect(readFileSync(recordPath, 'utf8').split('\n').filter(Boolean)).toEqual([
      '--config.enable-pre-post-scripts=false run pretest',
      '--config.enable-pre-post-scripts=false run test src/a.test.ts --maxWorkers=2'
    ])
    expect(covMap.get('cloud/apps/relay/src/a.ts')).toBeDefined()
  })

  it('runs pnpm exactly as the repository resolver says and fails closed when that resolver is missing', async () => {
    const repo = initFixtureRepo('cq-route-resolver-')
    writeFile(
      path.join(repo, 'cloud', 'apps', 'relay', 'package.json'),
      JSON.stringify({ name: '@orca-cloud/relay', scripts: { test: 'vitest run' } })
    )
    mkdirSync(path.join(repo, 'cloud', 'node_modules'), { recursive: true })
    const group = {
      area: 'cloud',
      packageDir: 'cloud/apps/relay',
      files: ['cloud/apps/relay/src/a.test.ts']
    }
    copyPnpmCliInvocationIntoRepo(repo)
    const cliRecord = path.join(repo, 'cli-record.txt')
    const fakeCli = path.join(repo, 'fake-pnpm-cli.mjs')
    writeFile(fakeCli, argvRecorder(cliRecord))
    const { npm_execpath } = process.env
    process.env.npm_execpath = fakeCli
    let spec
    try {
      spec = await resolveTestRunnerSpec(repo, group)
    } finally {
      if (npm_execpath === undefined) {
        delete process.env.npm_execpath
      } else {
        process.env.npm_execpath = npm_execpath
      }
    }
    expect(spec.run).toEqual({
      cwd: path.join(repo, 'cloud', 'apps', 'relay'),
      command: process.execPath,
      args: [
        fakeCli,
        '--config.enable-pre-post-scripts=false',
        'run',
        'test',
        'src/a.test.ts',
        '--maxWorkers=2'
      ],
      shell: false
    })
    const run = spawnSync(spec.run.command, spec.run.args, {
      cwd: spec.run.cwd,
      encoding: 'utf8'
    })
    expect(run.status, run.stderr).toBe(0)
    expect(readFileSync(cliRecord, 'utf8')).toBe(
      `${JSON.stringify([
        '--config.enable-pre-post-scripts=false',
        'run',
        'test',
        'src/a.test.ts',
        '--maxWorkers=2'
      ])}\n`
    )

    removePnpmCliInvocationFromRepo(repo)
    await expect(resolveTestRunnerSpec(repo, group)).rejects.toThrow(/pnpm-cli-invocation\.mjs/)
  })
})
