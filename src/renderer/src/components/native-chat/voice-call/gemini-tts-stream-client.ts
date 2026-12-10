import type {
  GeminiTtsAudioChunkEvent,
  GeminiTtsStreamEndEvent,
  GeminiTtsSynthesizeRequest
} from '../../../../../shared/speech/speech-types'

export type GeminiSpeechBridge = {
  startGeminiTts: (request: GeminiTtsSynthesizeRequest) => Promise<void>
  cancelGeminiTts: (requestId: string) => Promise<void>
  onGeminiTtsChunk: (callback: (data: GeminiTtsAudioChunkEvent) => void) => () => void
  onGeminiTtsEnd: (callback: (data: GeminiTtsStreamEndEvent) => void) => () => void
}

export type BufferedGeminiStream = {
  readonly requestId: string
  readonly chunks: GeminiTtsAudioChunkEvent[]
  done: boolean
  ok: boolean
  aborted: boolean
  error?: string
  subscribe: (listener: () => void) => () => void
  cancel: () => void
}

type InternalStream = BufferedGeminiStream & {
  listeners: Set<() => void>
  cancelled: boolean
}

let requestCounter = 0
const activeStreams = new Map<string, InternalStream>()
let unsubscribeBridge: (() => void) | null = null
let activeBridgeRef: GeminiSpeechBridge | null = null

export function getGeminiSpeechBridge(): GeminiSpeechBridge | null {
  if (typeof window === 'undefined') {
    return null
  }
  const speech = window.api?.speech
  if (
    !speech ||
    typeof speech.startGeminiTts !== 'function' ||
    typeof speech.cancelGeminiTts !== 'function' ||
    typeof speech.onGeminiTtsChunk !== 'function' ||
    typeof speech.onGeminiTtsEnd !== 'function'
  ) {
    return null
  }
  return {
    startGeminiTts: speech.startGeminiTts,
    cancelGeminiTts: speech.cancelGeminiTts,
    onGeminiTtsChunk: speech.onGeminiTtsChunk,
    onGeminiTtsEnd: speech.onGeminiTtsEnd
  }
}

function notifyStream(stream: InternalStream): void {
  for (const listener of stream.listeners) {
    listener()
  }
}

function maybeDetachBridgeListeners(): void {
  if (activeStreams.size === 0 && unsubscribeBridge) {
    unsubscribeBridge()
    unsubscribeBridge = null
  }
}

function ensureBridgeListeners(bridge: GeminiSpeechBridge): void {
  if (unsubscribeBridge && activeBridgeRef === bridge) {
    return
  }
  unsubscribeBridge?.()
  activeBridgeRef = bridge
  const offChunk = bridge.onGeminiTtsChunk((event) => {
    const stream = activeStreams.get(event.requestId)
    if (!stream || stream.cancelled || stream.done) {
      return
    }
    stream.chunks.push(event)
    notifyStream(stream)
  })
  const offEnd = bridge.onGeminiTtsEnd((event) => {
    const stream = activeStreams.get(event.requestId)
    if (!stream) {
      return
    }
    activeStreams.delete(event.requestId)
    if (stream.done) {
      return
    }
    stream.done = true
    stream.ok = event.ok
    stream.aborted = Boolean(event.aborted)
    stream.error = event.error
    notifyStream(stream)
    maybeDetachBridgeListeners()
  })
  unsubscribeBridge = () => {
    offChunk()
    offEnd()
    activeBridgeRef = null
  }
}

export function startBufferedGeminiStream(
  bridge: GeminiSpeechBridge,
  params: Omit<GeminiTtsSynthesizeRequest, 'requestId'>
): BufferedGeminiStream {
  ensureBridgeListeners(bridge)
  const requestId = `gemini-tts-${++requestCounter}`
  const listeners = new Set<() => void>()

  const stream: InternalStream = {
    requestId,
    chunks: [],
    done: false,
    ok: false,
    aborted: false,
    listeners,
    cancelled: false,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    cancel() {
      if (stream.cancelled) {
        return
      }
      stream.cancelled = true
      const wasActive = activeStreams.delete(requestId)
      if (!stream.done) {
        stream.done = true
        stream.ok = false
        stream.aborted = true
        notifyStream(stream)
      }
      if (wasActive) {
        void bridge.cancelGeminiTts(requestId).catch(() => {})
      }
      maybeDetachBridgeListeners()
    }
  }

  activeStreams.set(requestId, stream)
  void bridge.startGeminiTts({ requestId, ...params, stream: params.stream ?? true }).catch(() => {
    if (stream.cancelled || stream.done) {
      return
    }
    activeStreams.delete(requestId)
    stream.done = true
    stream.ok = false
    stream.error = 'Failed to start Gemini TTS.'
    notifyStream(stream)
    maybeDetachBridgeListeners()
  })

  return stream
}

export function resetGeminiStreamClientForTests(): void {
  const streams = Array.from(activeStreams.values())
  for (const stream of streams) {
    stream.cancel()
  }
  activeStreams.clear()
  unsubscribeBridge?.()
  unsubscribeBridge = null
}
