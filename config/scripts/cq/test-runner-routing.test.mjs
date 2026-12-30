import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectCoverageForFiles } from './coverage-runner.mjs'
import { createTempTracker, gitText, OUTER_TOOLS } from './test-repo-harness.mjs'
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

function writeExecutable(filePath, lines) {
  writeFile(filePath, lines.join('\n'))
  chmodSync(filePath, 0o755)
}

function initFixtureRepo(prefix) {
  const repo = temps.makeDir(prefix)
  gitText(repo, ['init', '-b', 'main'])
  symlinkSync(OUTER_TOOLS, path.join(repo, '.git', 'cq-tools'))
  return repo
}

function withFakeBin(dir, run) {
  const { PATH } = process.env
  process.env.PATH = `${dir}${path.delimiter}${PATH}`
  try {
    return run()
  } finally {
    process.env.PATH = PATH
  }
}

afterEach(() => temps.cleanup())

describe('runner routing (root build, cloud package runner)', () => {
  it('builds workspace packages before collecting root coverage', async () => {
    const repo = initFixtureRepo('cq-route-root-')
    writeFile(path.join(repo, 'src', 'score.mjs'), SCORE_SOURCE)
    writeFile(path.join(repo, 'src', 'score.test.mjs'), SCORE_TEST)
    writeFile(path.join(repo, 'config', 'vitest.config.ts'), 'export default {}\n')
    writeFile(path.join(repo, 'node_modules', 'vitest', 'vitest.mjs'), MINI_VITEST)
    writeFile(
      path.join(
        repo,
        'config',
        'scripts',
        'workspace-package-build',
        'build-workspace-packages.mjs'
      ),
      `${[
        "import { appendFileSync } from 'node:fs'",
        "appendFileSync('workspace-build-ran.txt', 'build\\n')",
        ''
      ].join('\n')}`
    )

    const tools = resolveTools(repo)
    const covMap = await collectCoverageForFiles({
      repoRoot: repo,
      tools,
      testFiles: ['src/score.test.mjs'],
      targetFiles: ['src/score.mjs']
    })
    expect(readFileSync(path.join(repo, 'workspace-build-ran.txt'), 'utf8')).toBe('build\n')
    expect(covMap.get('src/score.mjs')).toBeDefined()
  })

  it('runs pass/fail root tests through the repository wrapper after the workspace build', async () => {
    const repo = initFixtureRepo('cq-route-wrapper-')
    const invocations = path.join(repo, 'invocations.jsonl')
    const recorder = (label) =>
      `${[
        "import { appendFileSync } from 'node:fs'",
        `appendFileSync('${invocations}', JSON.stringify(['${label}', ...process.argv.slice(2)]) + '\\n')`,
        ''
      ].join('\n')}`
    writeFile(path.join(repo, 'config', 'vitest.config.ts'), 'export default {}\n')
    writeFile(path.join(repo, 'node_modules', 'vitest', 'vitest.mjs'), MINI_VITEST)
    writeFile(
      path.join(
        repo,
        'config',
        'scripts',
        'workspace-package-build',
        'build-workspace-packages.mjs'
      ),
      recorder('build')
    )
    writeFile(
      path.join(repo, 'config', 'scripts', 'test-runtime', 'execution-policy', 'run-vitest.mjs'),
      recorder('wrapper')
    )

    const spec = resolveTestRunnerSpec(repo, {
      area: 'root',
      packageDir: '.',
      files: ['src/a.test.ts', 'src/b.test.ts']
    })
    for (const step of [...spec.prepare, spec.run]) {
      const run = spawnSync(step.command, step.args, { cwd: step.cwd, encoding: 'utf8' })
      expect(run.status).toBe(0)
    }
    expect(readFileSync(invocations, 'utf8')).toBe(
      `${JSON.stringify(['build'])}\n${JSON.stringify([
        'wrapper',
        'run',
        '--config',
        path.join(repo, 'config', 'vitest.config.ts'),
        '--maxWorkers=2',
        'src/a.test.ts',
        'src/b.test.ts'
      ])}\n`
    )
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
    const fakeBin = path.join(repo, 'fake-bin')
    const recordPath = path.join(repo, 'pnpm-record.txt')
    writeExecutable(path.join(fakeBin, 'pnpm'), [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> "${recordPath}"`,
      'case " $* " in *" run test "*) ;; *) exit 0 ;; esac',
      'while [ "$1" != test ]; do shift; done',
      'shift',
      `exec node "${path.join(repo, 'cloud', 'mini-vitest.mjs')}" "$@"`,
      ''
    ])

    const tools = resolveTools(repo)
    const covMap = await withFakeBin(fakeBin, () =>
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
})
