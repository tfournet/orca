import { readFile, stat } from 'node:fs/promises'
import https from 'node:https'
import { join } from 'node:path'
import type {
  BotVoicesConfig,
  GeminiTtsAudioChunkEvent,
  GeminiTtsStreamEndEvent,
  GeminiTtsSynthesizeRequest,
  VoiceSettings
} from '../../shared/speech/speech-types'
import {
  mergeBotVoicesConfig,
  parsePartialBotVoicesConfig,
  resolveBotVoice,
  resolveBotVoicesConfigFromSettings,
  resolveGeminiBwsSecretName,
  type PartialBotVoicesConfig
} from '../../shared/speech/voice-call/bot-voice-config'
import { BwsSecretResolver } from './bws-secret-resolver'
import {
  buildGeminiTtsRequestBody,
  consumeGeminiJsonAudioBody,
  consumeGeminiSseAudioStream,
  defaultGeminiHttpsPost,
  drainStream,
  GEMINI_INTERACTIONS_URL,
  type GeminiHttpPostFn
} from './gemini-tts-protocol'

export {
  buildGeminiTtsRequestBody,
  DEFAULT_GEMINI_PCM_CHANNELS,
  DEFAULT_GEMINI_PCM_SAMPLE_RATE,
  GEMINI_INTERACTIONS_URL,
  parseGeminiNonStreamingAudioResponse,
  parseGeminiSseAudioEvent,
  type GeminiHttpPostFn,
  type GeminiHttpResponse,
  type GeminiTtsRequestBody,
  type ParsedGeminiAudioChunk
} from './gemini-tts-protocol'

export const RUNTIME_BOT_VOICES_FILENAME = 'bot-voices.json'

export type GeminiTtsServiceDeps = {
  secretResolver?: Pick<BwsSecretResolver, 'resolveSecret' | 'invalidate'>
  httpPost?: GeminiHttpPostFn
  getUserDataDir?: () => string | null
  endpoint?: string
}

type RuntimeOverrideCache = {
  path: string
  mtimeMs: number
  config: PartialBotVoicesConfig | null
}

export class GeminiTtsService {
  private readonly secretResolver: Pick<BwsSecretResolver, 'resolveSecret' | 'invalidate'>
  private readonly httpPost: GeminiHttpPostFn
  private readonly getUserDataDir: () => string | null
  private readonly endpoint: string
  private readonly agent = new https.Agent({ keepAlive: true, maxSockets: 4 })
  private readonly activeRequests = new Map<string, AbortController>()
  private runtimeOverrideCache: RuntimeOverrideCache | null = null

  constructor(deps: GeminiTtsServiceDeps = {}) {
    this.secretResolver = deps.secretResolver ?? new BwsSecretResolver()
    this.httpPost = deps.httpPost ?? defaultGeminiHttpsPost
    this.getUserDataDir = deps.getUserDataDir ?? (() => null)
    this.endpoint = deps.endpoint ?? GEMINI_INTERACTIONS_URL
  }

  private async loadRuntimeBotVoicesOverride(): Promise<PartialBotVoicesConfig | null> {
    const userDataDir = this.getUserDataDir()
    const targetPath = userDataDir ? join(userDataDir, RUNTIME_BOT_VOICES_FILENAME) : null
    if (!targetPath) {
      return null
    }
    try {
      const info = await stat(targetPath)
      if (!info.isFile() || info.size > 256 * 1024) {
        return null
      }
      if (
        this.runtimeOverrideCache &&
        this.runtimeOverrideCache.path === targetPath &&
        this.runtimeOverrideCache.mtimeMs === info.mtimeMs
      ) {
        return this.runtimeOverrideCache.config
      }
      const raw = await readFile(targetPath, 'utf8')
      const parsed = parsePartialBotVoicesConfig(JSON.parse(raw))
      this.runtimeOverrideCache = { path: targetPath, mtimeMs: info.mtimeMs, config: parsed }
      return parsed
    } catch {
      if (this.runtimeOverrideCache?.path === targetPath) {
        this.runtimeOverrideCache = null
      }
      return null
    }
  }

  async getEffectiveBotVoicesConfig(
    voiceSettings?: Partial<Pick<VoiceSettings, 'defaultVoice' | 'botVoices'>>
  ): Promise<BotVoicesConfig> {
    const baseAndSettings = resolveBotVoicesConfigFromSettings(voiceSettings)
    const runtimeOverride = await this.loadRuntimeBotVoicesOverride()
    return mergeBotVoicesConfig(baseAndSettings, runtimeOverride)
  }

  cancel(requestId: string, ownerId?: number): void {
    const key = JSON.stringify([ownerId, requestId])
    const controller = this.activeRequests.get(key)
    if (controller) {
      this.activeRequests.delete(key)
      controller.abort()
    }
  }

  dispose(): void {
    for (const controller of this.activeRequests.values()) {
      controller.abort()
    }
    this.activeRequests.clear()
    this.agent.destroy()
  }

  async synthesizeStream(
    request: GeminiTtsSynthesizeRequest,
    voiceSettings: Partial<VoiceSettings> | undefined,
    callbacks: {
      onChunk: (chunk: GeminiTtsAudioChunkEvent) => void
      onEnd: (end: GeminiTtsStreamEndEvent) => void
    },
    options?: { signal?: AbortSignal; ownerId?: number }
  ): Promise<void> {
    const { requestId } = request
    const trimmedText = request.text.trim()
    if (!trimmedText) {
      callbacks.onEnd({ requestId, ok: true })
      return
    }

    const key = JSON.stringify([options?.ownerId, requestId])
    this.cancel(requestId, options?.ownerId)
    const controller = new AbortController()
    this.activeRequests.set(key, controller)
    const onExternalAbort = (): void => {
      controller.abort()
    }
    if (options?.signal) {
      if (options.signal.aborted) {
        controller.abort()
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    const secretName = resolveGeminiBwsSecretName(voiceSettings)

    try {
      const config = await this.getEffectiveBotVoicesConfig(voiceSettings)
      const resolved = resolveBotVoice(request.botName, config)
      const body = buildGeminiTtsRequestBody({
        text: trimmedText,
        voice: resolved.voice,
        style: resolved.style,
        stream: request.stream !== false
      })

      let apiKey = await this.secretResolver.resolveSecret(secretName)
      if (controller.signal.aborted) {
        callbacks.onEnd({ requestId, ok: false, aborted: true })
        return
      }

      const post = (payload = body) =>
        this.httpPost({
          url: this.endpoint,
          apiKey,
          body: payload,
          signal: controller.signal,
          agent: this.agent
        })
      let response = await post()

      if (response.statusCode === 401 || response.statusCode === 403) {
        await drainStream(response.body)
        this.secretResolver.invalidate(secretName, apiKey)
        apiKey = await this.secretResolver.resolveSecret(secretName)
        if (controller.signal.aborted) {
          callbacks.onEnd({ requestId, ok: false, aborted: true })
          return
        }
        response = await post()
      }

      if (body.stream && (response.statusCode === 406 || response.statusCode === 501)) {
        await drainStream(response.body)
        const { stream: _stream, ...unaryBody } = body
        response = await post(unaryBody)
      }

      if (response.statusCode !== 200) {
        if (response.statusCode === 401 || response.statusCode === 403) {
          this.secretResolver.invalidate(secretName, apiKey)
        }
        await drainStream(response.body)
        callbacks.onEnd({
          requestId,
          ok: false,
          error: `Gemini TTS returned HTTP ${response.statusCode}`
        })
        return
      }

      const emittedChunks = response.contentType.toLowerCase().includes('text/event-stream')
        ? await consumeGeminiSseAudioStream(
            requestId,
            response.body,
            controller.signal,
            callbacks.onChunk
          )
        : await consumeGeminiJsonAudioBody(
            requestId,
            response.body,
            controller.signal,
            callbacks.onChunk
          )

      if (controller.signal.aborted) {
        callbacks.onEnd({ requestId, ok: false, aborted: true })
        return
      }
      if (emittedChunks === 0) {
        callbacks.onEnd({ requestId, ok: false, error: 'Gemini TTS returned no audio data.' })
        return
      }
      callbacks.onEnd({ requestId, ok: true })
    } catch (error) {
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        callbacks.onEnd({ requestId, ok: false, aborted: true })
        return
      }
      callbacks.onEnd({ requestId, ok: false, error: 'Gemini TTS synthesis failed.' })
    } finally {
      options?.signal?.removeEventListener('abort', onExternalAbort)
      if (this.activeRequests.get(key) === controller) {
        this.activeRequests.delete(key)
      }
    }
  }
}
