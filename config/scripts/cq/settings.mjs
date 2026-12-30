export const BASELINE_SCHEMA_VERSION = 1
export const BASELINE_PATH = 'config/scripts/cq/baseline.json'
export const TOOLS_MANIFEST_DIR = 'config/scripts/cq/tools'
export const HOOKS_DIR = 'config/scripts/cq/hooks'
export const GUARDRAIL_DIR = 'config/scripts/cq'

export const TOOL_VERSIONS = Object.freeze({
  c8: '12.0.0',
  jscpd: '5.4.3',
  typescript: '6.0.3'
})

export const SUBPROCESS_TIMEOUTS_MS = Object.freeze({
  git: 2 * 60_000,
  scan: 20 * 60_000,
  tests: 15 * 60_000,
  hook: 10 * 60_000,
  install: 10 * 60_000
})

export const SOURCE_EXTENSIONS = Object.freeze([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs'
])

export const EXCLUDED_DIRECTORIES = Object.freeze(['node_modules', 'dist', 'coverage'])

export const JSCPD_SETTINGS = Object.freeze({
  minLines: 5,
  minTokens: 40,
  formats: 'typescript,tsx,javascript',
  crossFormats: 'javascript,typescript,tsx',
  maxSize: '100mb',
  workers: 2
})

export const SUPPRESSION_PATTERN =
  /eslint-disable(?:-next-line|-line)?|oxlint-disable(?:-next-line|-line)?|@ts-ignore|@ts-expect-error|@ts-nocheck|ast-grep-ignore|jscpd:ignore-start|jscpd:ignore-end/g

export const CRAP_THRESHOLD = 10

export const UPSTREAM_REPO_SLUG = 'stablyai/orca'
export const FORK_BASE_CONFIG_KEY = 'cq.forkBaseRef'
export const DEFAULT_FORK_BASE_REF = 'refs/remotes/origin/main'
export const HOOK_OWNERSHIP_MARKER = '# cq-guardrail-owned'
export const EXCLUDE_MARKER_START = '# cq-guardrail-start'
export const EXCLUDE_MARKER_END = '# cq-guardrail-end'
export const EMPTY_STDIN_REFUSAL = 'Refusing empty pre-push stdin'

export const TEST_FILE_PATTERN = /\.(?:test|spec|e2e|bench|eval)\.[cm]?[jt]sx?$/
export const DECLARATION_FILE_PATTERN = /\.d\.[cm]?ts$/
export const FIXTURE_FILE_PATTERN =
  /(?:^|\/)(?:__fixtures__|__tests__|test-fixtures)\/|\.fixture\.[cm]?[jt]sx?$/

export function baselineSettingsSnapshot() {
  return {
    extensions: [...SOURCE_EXTENSIONS],
    excludedDirectories: [...EXCLUDED_DIRECTORIES],
    jscpd: { ...JSCPD_SETTINGS },
    crapThreshold: CRAP_THRESHOLD
  }
}
