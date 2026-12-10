import https from 'node:https'
import { DEFAULT_GEMINI_TTS_MODEL } from '../../shared/speech/voice-call/bot-voice-config'

export const GEMINI_INTERACTIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/interactions'
export const DEFAULT_GEMINI_PCM_SAMPLE_RATE = 24_000
export const DEFAULT_GEMINI_PCM_CHANNELS = 1

const REQUEST_TIMEOUT_MS = 30_000

export type GeminiTtsRequestContentItem = {
  type: 'text'
  text: string
  annotations?: { type: 'speech_metadata'; style: string }[]
}

export type GeminiTtsRequestBody = {
  model: string
  input: { type: 'user_input'; content: GeminiTtsRequestContentItem[] }[]
  response_format: { type: 'audio' }
  generation_config: { speech_config: { voice: string }[] }
  store: false
  stream?: true
}

export type ParsedGeminiAudioChunk = {
  format: 'pcm_s16le' | 'wav'
  sampleRate: number
  channels: number
  data: Uint8Array
}

export type GeminiHttpResponse = {
  statusCode: number
  contentType: string
  body: AsyncIterable<Buffer | string>
}

export type GeminiHttpPostFn = (params: {
  url: string
  apiKey: string
  body: GeminiTtsRequestBody
  signal: AbortSignal
  agent: https.Agent
}) => Promise<GeminiHttpResponse>

export function buildGeminiTtsRequestBody(params: {
  text: string
  voice: string
  style?: string
  stream?: boolean
  model?: string
}): GeminiTtsRequestBody {
  const style = params.style?.trim()
  const contentItem: GeminiTtsRequestContentItem = {
    type: 'text',
    text: params.text,
    ...(style ? { annotations: [{ type: 'speech_metadata', style }] } : {})
  }
  return {
    store: false,
    model: params.model ?? DEFAULT_GEMINI_TTS_MODEL,
    input: [{ type: 'user_input', content: [contentItem] }],
    response_format: { type: 'audio' },
    generation_config: { speech_config: [{ voice: params.voice }] },
    ...(params.stream === true ? { stream: true } : {})
  }
}

function isWavBuffer(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  )
}

function formatFromMimeAndBytes(
  mimeType: string | undefined,
  bytes: Uint8Array
): 'wav' | 'pcm_s16le' | null {
  if (isWavBuffer(bytes) || (mimeType && mimeType.toLowerCase().includes('wav'))) {
    return 'wav'
  }
  return !mimeType || mimeType.toLowerCase().startsWith('audio/l16') ? 'pcm_s16le' : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractAudioNode(node: unknown): ParsedGeminiAudioChunk | null {
  if (!isRecord(node) || node.type !== 'audio' || typeof node.data !== 'string' || !node.data) {
    return null
  }
  const buf = Buffer.from(node.data, 'base64')
  if (buf.byteLength === 0) {
    return null
  }
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  const mimeType =
    typeof node.mime_type === 'string'
      ? node.mime_type
      : typeof node.mimeType === 'string'
        ? node.mimeType
        : undefined
  const format = formatFromMimeAndBytes(mimeType, bytes)
  if (!format) {
    return null
  }
  return {
    format,
    sampleRate:
      typeof node.sample_rate === 'number' && node.sample_rate > 0
        ? node.sample_rate
        : DEFAULT_GEMINI_PCM_SAMPLE_RATE,
    channels:
      typeof node.channels === 'number' && node.channels > 0
        ? node.channels
        : DEFAULT_GEMINI_PCM_CHANNELS,
    data: bytes
  }
}

/** Extracts an audio chunk from a single SSE `data:` JSON payload (`event_type: "step.delta"`). */
export function parseGeminiSseAudioEvent(dataLine: string): ParsedGeminiAudioChunk | null {
  const trimmed = dataLine.trim()
  if (!trimmed || trimmed === '[DONE]') {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!isRecord(parsed) || parsed.event_type !== 'step.delta') {
      return null
    }
    return extractAudioNode(parsed.delta)
  } catch {
    return null
  }
}

/** Extracts audio chunks from a non-streaming `v1beta/interactions` JSON response. */
export function parseGeminiNonStreamingAudioResponse(json: unknown): ParsedGeminiAudioChunk[] {
  if (!isRecord(json)) {
    return []
  }
  const chunks: ParsedGeminiAudioChunk[] = []
  const collect = (items: unknown): void => {
    if (!Array.isArray(items)) {
      return
    }
    for (const node of items) {
      if (!isRecord(node)) {
        continue
      }
      const chunk = extractAudioNode(node)
      if (chunk) {
        chunks.push(chunk)
      }
      if (Array.isArray(node.content)) {
        collect(node.content)
      }
    }
  }
  collect(json.steps)
  collect(json.outputs)
  return chunks
}

export function defaultGeminiHttpsPost(params: {
  url: string
  apiKey: string
  body: GeminiTtsRequestBody
  signal: AbortSignal
  agent: https.Agent
}): Promise<GeminiHttpResponse> {
  return new Promise((resolve, reject) => {
    if (params.signal.aborted) {
      const abortErr = new Error('Request aborted')
      abortErr.name = 'AbortError'
      reject(abortErr)
      return
    }
    const payload = JSON.stringify(params.body)
    const req = https.request(
      params.url,
      {
        method: 'POST',
        agent: params.agent,
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'x-goog-api-key': params.apiKey
        }
      },
      (res) => {
        const onAbort = (): void => {
          res.destroy()
        }
        params.signal.addEventListener('abort', onAbort, { once: true })
        res.once('close', () => params.signal.removeEventListener('abort', onAbort))
        const rawContentType = res.headers['content-type']
        const contentType = Array.isArray(rawContentType)
          ? rawContentType.join('; ')
          : (rawContentType ?? '')
        resolve({ statusCode: res.statusCode ?? 0, contentType, body: res })
      }
    )

    const onAbort = (): void => {
      const abortErr = new Error('Request aborted')
      abortErr.name = 'AbortError'
      req.destroy(abortErr)
    }
    params.signal.addEventListener('abort', onAbort, { once: true })
    req.once('close', () => params.signal.removeEventListener('abort', onAbort))
    req.once('timeout', () => {
      req.destroy(new Error('Gemini TTS request timed out.'))
    })
    req.once('error', reject)
    req.write(payload)
    req.end()
  })
}

export async function consumeGeminiSseAudioStream(
  requestId: string,
  body: AsyncIterable<Buffer | string>,
  signal: AbortSignal,
  onChunk: (chunk: ParsedGeminiAudioChunk & { requestId: string }) => void
): Promise<number> {
  let emitted = 0
  let sseBuffer = ''
  const handleLine = (line: string): void => {
    if (!line.startsWith('data:')) {
      return
    }
    const chunk = parseGeminiSseAudioEvent(line.slice(5))
    if (chunk) {
      emitted += 1
      onChunk({ requestId, ...chunk })
    }
  }
  for await (const raw of body) {
    if (signal.aborted) {
      return emitted
    }
    sseBuffer += typeof raw === 'string' ? raw : raw.toString('utf8')
    const lines = sseBuffer.split(/\r?\n/)
    sseBuffer = lines.pop() ?? ''
    for (const line of lines) {
      handleLine(line)
    }
  }
  if (!signal.aborted && sseBuffer) {
    handleLine(sseBuffer)
  }
  return emitted
}

export async function consumeGeminiJsonAudioBody(
  requestId: string,
  body: AsyncIterable<Buffer | string>,
  signal: AbortSignal,
  onChunk: (chunk: ParsedGeminiAudioChunk & { requestId: string }) => void
): Promise<number> {
  const rawText = await readStreamText(body, 32 * 1024 * 1024)
  if (signal.aborted) {
    return 0
  }
  const chunks = parseGeminiNonStreamingAudioResponse(JSON.parse(rawText))
  for (const chunk of chunks) {
    onChunk({ requestId, ...chunk })
  }
  return chunks.length
}

export async function drainStream(body: AsyncIterable<Buffer | string>): Promise<void> {
  try {
    for await (const _chunk of body) {
      // Drain socket cleanly so keep-alive connection stays healthy.
    }
  } catch {
    // Ignore errors while draining error bodies.
  }
}

export async function readStreamText(
  body: AsyncIterable<Buffer | string>,
  maxBytes: number
): Promise<string> {
  const parts: Buffer[] = []
  let total = 0
  for await (const chunk of body) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (total < maxBytes) {
      const remaining = maxBytes - total
      parts.push(buf.byteLength > remaining ? buf.subarray(0, remaining) : buf)
      total += Math.min(buf.byteLength, remaining)
    }
  }
  return Buffer.concat(parts).toString('utf8')
}
