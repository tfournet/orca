import { constants as fsConstants } from 'node:fs'
import { access, readFile as nodeReadFile } from 'node:fs/promises'
import { homedir as nodeHomedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { runProcess } from '@orca/process-host'
import { DEFAULT_GEMINI_BWS_PROJECT_ID } from '../../shared/speech/voice-call/bot-voice-config'

const BWS_EXEC_TIMEOUT_MS = 15_000
const BWS_MAX_BUFFER_BYTES = 16 * 1024 * 1024

export type BwsExecFileFn = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }
) => Promise<{ stdout: string; stderr: string }>

export type BwsSecretResolverDeps = {
  execFile?: BwsExecFileFn
  readFile?: (path: string, encoding: 'utf8') => Promise<string>
  fileExists?: (path: string) => boolean | Promise<boolean>
  env?: NodeJS.ProcessEnv
  homedir?: () => string
  platform?: NodeJS.Platform
}

type CachedSecretEntry = { value: string | null; secretId?: string }
type BwsSecretRecord = {
  id?: string
  key?: string
  value?: string
  projectId?: string
  project_id?: string
}

async function defaultFileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function resolveBwsBinaryPath(
  deps: Pick<BwsSecretResolverDeps, 'env' | 'homedir' | 'platform' | 'fileExists'> = {}
): Promise<string> {
  const platform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  const home = (deps.homedir ?? nodeHomedir)()
  const fileExists = deps.fileExists ?? defaultFileExists
  const binaryName = platform === 'win32' ? 'bws.exe' : 'bws'

  for (const dir of (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : delimiter)) {
    const trimmed = dir.trim()
    if (!trimmed) {
      continue
    }
    const candidate = join(trimmed, binaryName)
    if (await fileExists(candidate)) {
      return candidate
    }
  }

  const fallbacks =
    platform === 'win32'
      ? [join(home, '.local', 'bin', 'bws.exe')]
      : [
          join(home, '.local', 'bin', 'bws'),
          '/usr/local/bin/bws',
          '/opt/homebrew/bin/bws',
          '/usr/bin/bws'
        ]
  for (const candidate of fallbacks) {
    if (await fileExists(candidate)) {
      return candidate
    }
  }
  return binaryName
}

async function defaultRunBws(
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }
): Promise<{ stdout: string; stderr: string }> {
  const result = await runProcess({
    program: file,
    args: [...args],
    env: options.env,
    timeoutMs: options.timeout,
    maxOutputBytes: options.maxBuffer
  })
  if (result.timedOut) {
    throw new Error('bws timed out.')
  }
  if (result.code !== 0) {
    throw new Error('Bitwarden CLI failed.')
  }
  return { stdout: result.stdout, stderr: result.stderr }
}

export class BwsSecretResolver {
  private readonly execFile: BwsExecFileFn
  private readonly readFile: (path: string, encoding: 'utf8') => Promise<string>
  private readonly fileExists: (path: string) => boolean | Promise<boolean>
  private readonly env: NodeJS.ProcessEnv
  private readonly homedir: () => string
  private readonly platform: NodeJS.Platform
  private entry:
    | {
        name: string
        secret?: CachedSecretEntry
        pending?: Promise<string>
      }
    | undefined

  constructor(deps: BwsSecretResolverDeps = {}) {
    this.execFile = deps.execFile ?? defaultRunBws
    this.readFile = deps.readFile ?? nodeReadFile
    this.fileExists = deps.fileExists ?? defaultFileExists
    this.env = deps.env ?? process.env
    this.homedir = deps.homedir ?? nodeHomedir
    this.platform = deps.platform ?? process.platform
  }

  invalidate(secretName: string, rejectedValue: string): void {
    if (this.entry?.name === secretName && this.entry.secret?.value === rejectedValue) {
      this.entry.secret.value = null
    }
  }

  async resolveSecret(secretName: string): Promise<string> {
    const name = secretName.trim()
    if (!name) {
      throw new Error('Bitwarden secret name is empty.')
    }
    if (this.entry?.name !== name) {
      this.entry = { name }
    }
    const entry = this.entry
    if (entry.secret?.value) {
      return entry.secret.value
    }
    entry.pending ??= this.fetchSecret(name, entry.secret?.secretId)
      .then((secret) => {
        entry.secret = secret
        return secret.value
      })
      .finally(() => {
        entry.pending = undefined
      })
    return entry.pending
  }

  private async resolveAccessToken(): Promise<string> {
    const envToken = this.env.BWS_ACCESS_TOKEN?.trim()
    if (envToken) {
      return envToken
    }
    const tokenPath = join(this.homedir(), '.config', 'bws', 'access_token')
    try {
      const trimmed = (await this.readFile(tokenPath, 'utf8')).trim()
      if (!trimmed) {
        throw new Error('Bitwarden access token file is empty.')
      }
      return trimmed
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        throw new Error('BWS_ACCESS_TOKEN is not set and ~/.config/bws/access_token was not found.')
      }
      throw new Error('Failed to read Bitwarden access token.')
    }
  }

  private async runBwsJson(args: readonly string[], token: string): Promise<unknown> {
    const bwsPath = await resolveBwsBinaryPath({
      env: this.env,
      homedir: this.homedir,
      platform: this.platform,
      fileExists: this.fileExists
    })
    try {
      const { stdout } = await this.execFile(bwsPath, args, {
        env: { ...this.env, BWS_ACCESS_TOKEN: token },
        timeout: BWS_EXEC_TIMEOUT_MS,
        maxBuffer: BWS_MAX_BUFFER_BYTES
      })
      return JSON.parse(stdout)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        throw new Error('Bitwarden Secrets Manager CLI (bws) was not found.')
      }
      throw new Error('Bitwarden CLI lookup failed.')
    }
  }

  private async fetchSecret(
    secretName: string,
    cachedId?: string
  ): Promise<{ value: string; secretId?: string }> {
    const token = await this.resolveAccessToken()
    const projectId = DEFAULT_GEMINI_BWS_PROJECT_ID
    const matches = (item: unknown): item is BwsSecretRecord => {
      if (
        !item ||
        typeof item !== 'object' ||
        !('key' in item) ||
        item.key !== secretName ||
        !('value' in item) ||
        typeof item.value !== 'string'
      ) {
        return false
      }
      const itemProject =
        'projectId' in item ? item.projectId : 'project_id' in item ? item.project_id : undefined
      return (
        (itemProject === undefined || itemProject === projectId) &&
        (!('id' in item) || typeof item.id === 'string')
      )
    }

    if (cachedId) {
      const record = await this.runBwsJson(['secret', 'get', cachedId, '-o', 'json'], token).catch(
        () => null
      )
      if (record && matches(record) && record.value?.trim()) {
        return { value: record.value.trim(), secretId: cachedId }
      }
    }

    const records = await this.runBwsJson(['secret', 'list', projectId, '-o', 'json'], token)
    const match = Array.isArray(records) ? records.find(matches) : undefined
    if (!match?.value?.trim()) {
      throw new Error('Gemini key not found in the Bitwarden secrets project.')
    }
    return { value: match.value.trim(), secretId: match.id }
  }
}
