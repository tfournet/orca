import { decodeGeminiChunkToAudioBuffer } from './gemini-tts-pcm-decode'
import {
  resetGeminiStreamClientForTests,
  type BufferedGeminiStream
} from './gemini-tts-stream-client'

export {
  getGeminiSpeechBridge,
  startBufferedGeminiStream,
  type BufferedGeminiStream,
  type GeminiSpeechBridge
} from './gemini-tts-stream-client'

export type GeminiAudioPlaybackHandle = {
  stop: () => void
}

let sharedAudioContext: AudioContext | null = null

function getAudioContext(): AudioContext | null {
  if (sharedAudioContext && sharedAudioContext.state !== 'closed') {
    return sharedAudioContext
  }
  const AudioContextCtor = globalThis.AudioContext
  if (!AudioContextCtor) {
    return null
  }
  try {
    sharedAudioContext = new AudioContextCtor()
    return sharedAudioContext
  } catch {
    return null
  }
}

export function resetGeminiAudioPlayerForTests(): void {
  resetGeminiStreamClientForTests()
  if (sharedAudioContext && typeof sharedAudioContext.close === 'function') {
    void sharedAudioContext.close().catch(() => {})
  }
  sharedAudioContext = null
}

export function playBufferedGeminiStream(
  stream: BufferedGeminiStream,
  rate: number,
  callbacks: {
    onStarted: () => void
    onEnded: () => void
    onFailed: (reason: string, partial?: boolean) => void
  }
): GeminiAudioPlaybackHandle {
  const ctx = getAudioContext()
  if (!ctx) {
    queueMicrotask(() => callbacks.onFailed('Web Audio AudioContext is unavailable.'))
    return { stop: () => {} }
  }

  let stopped = false
  let settled = false
  let nextChunkIndex = 0
  let nextStartTime = 0
  let pendingNodes = 0
  let startedAnyAudio = false
  let carryover: Uint8Array | null = null
  let processing = false
  let needsDrain = false
  const activeNodes = new Set<AudioBufferSourceNode>()
  const safeRate = Number.isFinite(rate) && rate > 0 ? rate : 1

  const settleEnded = (): void => {
    if (stopped || settled) {
      return
    }
    settled = true
    unsubscribe()
    callbacks.onEnded()
  }

  const settleFailed = (reason: string): void => {
    if (stopped || settled) {
      return
    }
    settled = true
    unsubscribe()
    callbacks.onFailed(reason, startedAnyAudio)
  }

  const checkCompletion = (): void => {
    if (stopped || settled || processing || nextChunkIndex < stream.chunks.length) {
      return
    }
    if (!stream.done || pendingNodes > 0) {
      return
    }
    if (!stream.ok || !startedAnyAudio) {
      settleFailed(stream.error ?? 'Gemini TTS returned incomplete audio.')
      return
    }
    settleEnded()
  }

  const scheduleBuffer = (buffer: AudioBuffer): void => {
    if (stopped || settled) {
      return
    }
    const source = ctx.createBufferSource()
    source.buffer = buffer
    if (source.playbackRate) {
      source.playbackRate.value = safeRate
    }
    source.connect(ctx.destination)
    const startAt = Math.max(nextStartTime, ctx.currentTime + 0.004)
    nextStartTime = startAt + buffer.duration / safeRate
    source.onended = () => {
      activeNodes.delete(source)
      source.disconnect()
      pendingNodes = Math.max(0, pendingNodes - 1)
      checkCompletion()
    }
    source.start(startAt)
    pendingNodes += 1
    activeNodes.add(source)
    if (!startedAnyAudio) {
      startedAnyAudio = true
      callbacks.onStarted()
    }
  }

  const drain = async (): Promise<void> => {
    if (processing) {
      needsDrain = true
      return
    }
    processing = true
    try {
      do {
        needsDrain = false
        while (!stopped && !settled && nextChunkIndex < stream.chunks.length) {
          const chunk = stream.chunks[nextChunkIndex]
          nextChunkIndex += 1
          try {
            const { buffer, nextCarryover } = await decodeGeminiChunkToAudioBuffer(
              ctx,
              chunk,
              carryover
            )
            carryover = nextCarryover
            if (buffer) {
              scheduleBuffer(buffer)
            }
          } catch {
            if (!startedAnyAudio) {
              settleFailed('Failed to decode Gemini audio.')
              return
            }
          }
        }
      } while (needsDrain && !stopped && !settled)
    } finally {
      processing = false
      checkCompletion()
    }
  }

  const unsubscribe = stream.subscribe(() => {
    void drain()
  })
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => settleFailed('Unable to start Web Audio.'))
  }
  void drain()

  return {
    stop() {
      if (stopped) {
        return
      }
      stopped = true
      settled = true
      unsubscribe()
      for (const node of activeNodes) {
        node.onended = null
        try {
          node.stop()
        } catch {
          // Ignore nodes that already ended.
        }
        try {
          node.disconnect()
        } catch {
          // Ignore already-disconnected nodes.
        }
      }
      activeNodes.clear()
      pendingNodes = 0
    }
  }
}
