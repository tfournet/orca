import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_GEMINI_BWS_PROJECT_ID,
  DEFAULT_GEMINI_TTS_MODEL
} from '../../shared/speech/voice-call/bot-voice-config'
import { BwsSecretResolver, resolveBwsBinaryPath } from './bws-secret-resolver'
import {
  buildGeminiTtsRequestBody,
  GeminiTtsService,
  parseGeminiNonStreamingAudioResponse,
  parseGeminiSseAudioEvent,
  type GeminiHttpPostFn
} from './gemini-tts-service'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('BwsSecretResolver', () => {
  it('falls back to ~/.local/bin/bws when bws is not in PATH', async () => {
    const resolved = await resolveBwsBinaryPath({
      platform: 'linux',
      env: { PATH: '/usr/bin:/bin' },
      homedir: () => '/home/tester',
      fileExists: (candidate) => candidate === '/home/tester/.local/bin/bws'
    })
    expect(resolved).toBe('/home/tester/.local/bin/bws')
  })

  it('reads BWS_ACCESS_TOKEN from ~/.config/bws/access_token, caches by secret name, and uses secret get on invalidation', async () => {
    const execFile = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === 'secret' && args[1] === 'list') {
        expect(args[2]).toBe(DEFAULT_GEMINI_BWS_PROJECT_ID)
        return {
          stdout: JSON.stringify([
            {
              id: '11111111-1111-1111-1111-111111111111',
              key: 'gemini__mspness__api_key',
              value: 'AIzaTestSecretValue1234567890',
              projectId: DEFAULT_GEMINI_BWS_PROJECT_ID
            },
            {
              id: '22222222-2222-2222-2222-222222222222',
              key: 'other_gemini_key',
              value: 'AIzaSecondSecretValue9876543210',
              projectId: DEFAULT_GEMINI_BWS_PROJECT_ID
            }
          ]),
          stderr: ''
        }
      }
      if (args[0] === 'secret' && args[1] === 'get') {
        return {
          stdout: JSON.stringify({
            id: '11111111-1111-1111-1111-111111111111',
            key: 'gemini__mspness__api_key',
            value: 'AIzaRotatedSecretValue1111111111',
            projectId: DEFAULT_GEMINI_BWS_PROJECT_ID
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    })

    const resolver = new BwsSecretResolver({
      execFile,
      readFile: vi.fn(async () => '0.fake-bws-token.supersecretvalue\n'),
      fileExists: () => true,
      env: { PATH: '/usr/bin' },
      homedir: () => '/home/tester',
      platform: 'linux'
    })

    // Concurrent calls for the same secret share one bws invocation.
    const [first, second] = await Promise.all([
      resolver.resolveSecret('gemini__mspness__api_key'),
      resolver.resolveSecret('gemini__mspness__api_key')
    ])
    expect(first).toBe('AIzaTestSecretValue1234567890')
    expect(second).toBe('AIzaTestSecretValue1234567890')
    expect(execFile).toHaveBeenCalledTimes(1)

    resolver.invalidate('gemini__mspness__api_key', first)
    const rotated = await resolver.resolveSecret('gemini__mspness__api_key')
    expect(rotated).toBe('AIzaRotatedSecretValue1111111111')
    expect(execFile).toHaveBeenLastCalledWith(
      expect.any(String),
      ['secret', 'get', '11111111-1111-1111-1111-111111111111', '-o', 'json'],
      expect.any(Object)
    )

    expect(await resolver.resolveSecret('other_gemini_key')).toBe('AIzaSecondSecretValue9876543210')
    expect(await resolver.resolveSecret('gemini__mspness__api_key')).toBe(first)
    expect(execFile).toHaveBeenCalledTimes(4)
  })

  it('never leaks BWS_ACCESS_TOKEN in thrown errors', async () => {
    const fakeToken = '0.12345678-1234-1234-1234-1234567890ab.VerySecretBwsTokenValue'
    const resolver = new BwsSecretResolver({
      execFile: vi.fn(async () => {
        throw new Error(`unauthorized token=${fakeToken}`)
      }),
      env: { PATH: '/usr/bin', BWS_ACCESS_TOKEN: fakeToken },
      fileExists: () => true,
      platform: 'linux'
    })

    let caughtMessage = ''
    try {
      await resolver.resolveSecret('gemini__mspness__api_key')
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error)
    }
    expect(caughtMessage).toBe('Bitwarden CLI lookup failed.')
    expect(caughtMessage).not.toContain(fakeToken)
  })
})

describe('buildGeminiTtsRequestBody and audio parsers', () => {
  it('builds the v1beta/interactions payload with style annotation and omits annotations when style is absent', () => {
    const withStyle = buildGeminiTtsRequestBody({
      text: 'The build is green.',
      voice: 'Gacrux',
      style: 'assured and crisp',
      stream: true
    })
    expect(withStyle).toEqual({
      store: false,
      model: DEFAULT_GEMINI_TTS_MODEL,
      input: [
        {
          type: 'user_input',
          content: [
            {
              type: 'text',
              text: 'The build is green.',
              annotations: [{ type: 'speech_metadata', style: 'assured and crisp' }]
            }
          ]
        }
      ],
      response_format: { type: 'audio' },
      generation_config: { speech_config: [{ voice: 'Gacrux' }] },
      stream: true
    })

    const withoutStyle = buildGeminiTtsRequestBody({
      text: 'Fallback sentence.',
      voice: 'Zephyr'
    })
    expect(withoutStyle.input[0].content[0].annotations).toBeUndefined()
    expect(withoutStyle.stream).toBeUndefined()
  })

  it('parses SSE step.delta audio/l16 PCM chunks and non-streaming WAV responses', () => {
    const pcmBytes = Buffer.from([0x00, 0x10, 0x00, 0x20])
    const sse = parseGeminiSseAudioEvent(
      JSON.stringify({
        event_type: 'step.delta',
        delta: {
          type: 'audio',
          mime_type: 'audio/l16',
          sample_rate: 24000,
          channels: 1,
          data: pcmBytes.toString('base64')
        }
      })
    )
    expect(sse).not.toBeNull()
    expect(sse?.format).toBe('pcm_s16le')
    expect(sse?.sampleRate).toBe(24000)
    expect(sse?.channels).toBe(1)
    expect(Array.from(sse?.data ?? [])).toEqual([0x00, 0x10, 0x00, 0x20])

    const fakeWav = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.alloc(4),
      Buffer.from('WAVE'),
      Buffer.alloc(8)
    ])
    const nonStream = parseGeminiNonStreamingAudioResponse({
      steps: [
        {
          content: [{ type: 'audio', mime_type: 'audio/wav', data: fakeWav.toString('base64') }]
        }
      ]
    })
    expect(nonStream).toHaveLength(1)
    expect(nonStream[0].format).toBe('wav')
  })
})

describe('GeminiTtsService', () => {
  it('loads runtime bot-voices.json overrides dynamically and streams SSE PCM chunks across split frames', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'orca-bot-voices-test-'))
    tempDirs.push(userData)
    await writeFile(
      join(userData, 'bot-voices.json'),
      JSON.stringify({
        botVoices: {
          'Tony · Builder': { voice: 'Schedar', style: 'sharp and upbeat' }
        }
      }),
      'utf8'
    )

    const pcmBase64 = Buffer.from([1, 2, 3, 4]).toString('base64')
    const ssePayload = `data: {"event_type":"interaction.created"}\n\ndata: {"event_type":"step.delta","delta":{"type":"audio","mime_type":"audio/l16","sample_rate":24000,"channels":1,"data":"${pcmBase64}"}}\n\ndata: {"event_type":"interaction.completed"}\n\n`
    const capturedBodies: unknown[] = []

    const httpPost: GeminiHttpPostFn = async ({ body }) => {
      capturedBodies.push(body)
      return {
        statusCode: 200,
        contentType: 'text/event-stream',
        body: (async function* () {
          // Split right in the middle of a JSON line to verify SSE framing.
          yield Buffer.from(ssePayload.slice(0, 60), 'utf8')
          yield Buffer.from(ssePayload.slice(60), 'utf8')
        })()
      }
    }

    const service = new GeminiTtsService({
      secretResolver: {
        resolveSecret: vi.fn(async () => 'AIzaFakeKey12345678901234567890'),
        invalidate: vi.fn()
      },
      httpPost,
      getUserDataDir: () => userData
    })

    const receivedChunks: number[][] = []
    let endEvent: unknown = null
    await service.synthesizeStream(
      { requestId: 'req-1', text: 'Ready to ship.', botName: 'Tony · Builder' },
      {},
      {
        onChunk: (chunk) => receivedChunks.push(Array.from(chunk.data)),
        onEnd: (end) => {
          endEvent = end
        }
      }
    )

    expect(receivedChunks).toEqual([[1, 2, 3, 4]])
    expect(endEvent).toEqual({ requestId: 'req-1', ok: true })
    expect(capturedBodies).toHaveLength(1)
    expect(capturedBodies[0]).toMatchObject({
      model: DEFAULT_GEMINI_TTS_MODEL,
      stream: true,
      generation_config: { speech_config: [{ voice: 'Schedar' }] }
    })
    service.dispose()
  })

  it('invalidates cached key and retries once on 401, and redacts API key from error responses', async () => {
    const apiKey = 'AIzaSuperSecretApiKey987654321098'
    const invalidate = vi.fn()
    const resolveSecret = vi.fn(async () => apiKey)
    let attempts = 0

    const httpPost: GeminiHttpPostFn = async () => {
      attempts += 1
      return {
        statusCode: 401,
        contentType: 'application/json',
        body: (async function* () {
          yield Buffer.from(`invalid key ${apiKey}`, 'utf8')
        })()
      }
    }

    const service = new GeminiTtsService({
      secretResolver: { resolveSecret, invalidate },
      httpPost
    })

    const endEvents: { ok: boolean; error?: string }[] = []
    await service.synthesizeStream(
      { requestId: 'req-auth', text: 'Hello.', botName: 'Stephen · QA' },
      {},
      {
        onChunk: () => {},
        onEnd: (end) => {
          endEvents.push(end)
        }
      }
    )

    expect(attempts).toBe(2)
    expect(invalidate).toHaveBeenCalledTimes(2)
    expect(endEvents).toHaveLength(1)
    expect(endEvents[0].ok).toBe(false)
    expect(endEvents[0].error).toContain('HTTP 401')
    expect(endEvents[0].error).not.toContain(apiKey)
    service.dispose()
  })

  it('aborts an in-flight request cleanly when cancel() is called', async () => {
    let observedSignal: AbortSignal | undefined
    const ready = Promise.withResolvers<void>()
    const httpPost: GeminiHttpPostFn = async ({ signal }) => {
      observedSignal = signal
      return {
        statusCode: 200,
        contentType: 'text/event-stream',
        body: {
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                new Promise<IteratorResult<Buffer>>((resolve) => {
                  ready.resolve()
                  signal.addEventListener(
                    'abort',
                    () => resolve({ done: true, value: undefined }),
                    { once: true }
                  )
                })
            }
          }
        }
      }
    }

    const service = new GeminiTtsService({
      secretResolver: {
        resolveSecret: vi.fn(async () => 'AIzaFakeKey12345678901234567890'),
        invalidate: vi.fn()
      },
      httpPost
    })

    let endEvent: { ok: boolean; aborted?: boolean } | null = null
    const run = service.synthesizeStream(
      { requestId: 'req-cancel', text: 'Cancel me.', botName: 'Peggy · Feature Architect' },
      {},
      {
        onChunk: () => {},
        onEnd: (end) => {
          endEvent = end
        }
      }
    )

    await ready.promise
    service.cancel('req-cancel')
    await run

    expect(observedSignal?.aborted).toBe(true)
    expect(endEvent).toEqual({ requestId: 'req-cancel', ok: false, aborted: true })
    service.dispose()
  })
})
