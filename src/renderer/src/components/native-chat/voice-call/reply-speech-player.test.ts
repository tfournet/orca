// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  GeminiTtsAudioChunkEvent,
  GeminiTtsStreamEndEvent,
  GeminiTtsSynthesizeRequest
} from '../../../../../shared/speech/speech-types'
import { resetGeminiAudioPlayerForTests } from './gemini-tts-audio-player'
import {
  pauseReplySpeech,
  playReplySpeech,
  readReplySpeech,
  resumeReplySpeech,
  stopReplySpeech
} from './reply-speech-player'

type FakeUtterance = { text: string; onend: (() => void) | null; onerror: (() => void) | null }
let queue: FakeUtterance[] = []
const spoken: string[] = []

/** The engine finishes the utterance it is playing, as a real one does when a sentence ends. */
function finishCurrent(): void {
  queue.shift()?.onend?.()
}

beforeEach(() => {
  queue = []
  spoken.length = 0
  vi.stubGlobal(
    'SpeechSynthesisUtterance',
    class {
      voice: unknown = null
      lang = ''
      rate = 1
      onend: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(public text: string) {}
    }
  )
  vi.stubGlobal('speechSynthesis', {
    speak: (utterance: FakeUtterance) => {
      spoken.push(utterance.text)
      queue.push(utterance)
    },
    // A real cancel reports the playing utterance as interrupted, after the fact.
    cancel: () => {
      const dropped = queue
      queue = []
      queueMicrotask(() => dropped.forEach((utterance) => utterance.onerror?.()))
    },
    getVoices: () => [{ name: 'Fake voice' }],
    speaking: false,
    pending: false
  })
})

afterEach(() => {
  stopReplySpeech()
  resetGeminiAudioPlayerForTests()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const THREE = 'First sentence here. Second sentence here. Third sentence here.'

it('reads a reply sentence by sentence and settles when it ends', async () => {
  const done = vi.fn()
  void playReplySpeech('a', THREE, null, 1).then(done)
  expect(readReplySpeech()).toEqual({ key: 'a', status: 'speaking' })
  finishCurrent()
  finishCurrent()
  finishCurrent()
  await Promise.resolve()
  expect(spoken).toEqual(['First sentence here.', 'Second sentence here.', 'Third sentence here.'])
  expect(readReplySpeech()).toEqual({ key: null, status: 'idle' })
  expect(done).toHaveBeenCalledOnce()
})

it('resumes from the sentence it paused in, ignoring the interrupted utterance', async () => {
  const done = vi.fn()
  void playReplySpeech('a', THREE, null, 1).then(done)
  finishCurrent()
  pauseReplySpeech()
  await Promise.resolve()
  expect(readReplySpeech()).toEqual({ key: 'a', status: 'paused' })
  // The interrupted second sentence did not advance the reply.
  expect(spoken).toEqual(['First sentence here.', 'Second sentence here.'])
  expect(done).not.toHaveBeenCalled()
  resumeReplySpeech()
  expect(readReplySpeech()).toEqual({ key: 'a', status: 'speaking' })
  finishCurrent()
  finishCurrent()
  await Promise.resolve()
  expect(spoken).toEqual([
    'First sentence here.',
    'Second sentence here.',
    'Second sentence here.',
    'Third sentence here.'
  ])
  expect(done).toHaveBeenCalledOnce()
})

it('plays one reply at a time: starting another stops and settles the first', async () => {
  const first = vi.fn()
  void playReplySpeech('a', THREE, null, 1).then(first)
  void playReplySpeech('b', 'Other reply.', null, 1)
  await Promise.resolve()
  expect(first).toHaveBeenCalledOnce()
  expect(readReplySpeech()).toEqual({ key: 'b', status: 'speaking' })
  await Promise.resolve()
  // The first reply's interrupted utterance must not advance or end the second.
  expect(spoken).toEqual(['First sentence here.', 'Other reply.'])
  expect(readReplySpeech().key).toBe('b')
})

it('stops only the named reply, and a paused reply can be stopped', async () => {
  const done = vi.fn()
  void playReplySpeech('a', THREE, null, 1).then(done)
  stopReplySpeech('b')
  expect(readReplySpeech().key).toBe('a')
  pauseReplySpeech()
  stopReplySpeech('a')
  await Promise.resolve()
  expect(readReplySpeech()).toEqual({ key: null, status: 'idle' })
  expect(done).toHaveBeenCalledOnce()
})

describe('Gemini TTS provider mode', () => {
  type FakeSourceNode = {
    buffer: { duration: number } | null
    playbackRate: { value: number }
    onended: (() => void) | null
    startedAt: number | null
    stopped: boolean
    connect: () => void
    disconnect: () => void
    start: (when?: number) => void
    stop: () => void
  }

  function setupFakeGeminiEnvironment() {
    const startedRequests: GeminiTtsSynthesizeRequest[] = []
    const cancelledRequestIds: string[] = []
    const chunkListeners = new Set<(event: GeminiTtsAudioChunkEvent) => void>()
    const endListeners = new Set<(event: GeminiTtsStreamEndEvent) => void>()
    const activeNodes: FakeSourceNode[] = []

    const fakeBridge = {
      startGeminiTts: vi.fn(async (req: GeminiTtsSynthesizeRequest) => {
        startedRequests.push(req)
      }),
      cancelGeminiTts: vi.fn(async (requestId: string) => {
        cancelledRequestIds.push(requestId)
      }),
      onGeminiTtsChunk: vi.fn((cb: (event: GeminiTtsAudioChunkEvent) => void) => {
        chunkListeners.add(cb)
        return () => chunkListeners.delete(cb)
      }),
      onGeminiTtsEnd: vi.fn((cb: (event: GeminiTtsStreamEndEvent) => void) => {
        endListeners.add(cb)
        return () => endListeners.delete(cb)
      })
    }

    vi.stubGlobal(
      'AudioContext',
      class {
        state = 'running'
        currentTime = 0
        destination = {}
        resume = vi.fn(async () => {})
        close = vi.fn(async () => {})
        createBuffer(_channels: number, length: number, sampleRate: number) {
          const channel = new Float32Array(length)
          return {
            duration: length / sampleRate,
            getChannelData: () => channel
          }
        }
        createBufferSource(): FakeSourceNode {
          const node: FakeSourceNode = {
            buffer: null,
            playbackRate: { value: 1 },
            onended: null,
            startedAt: null,
            stopped: false,
            connect: () => {},
            disconnect: () => {},
            start: (when = 0) => {
              node.startedAt = when
              activeNodes.push(node)
            },
            stop: () => {
              node.stopped = true
            }
          }
          return node
        }
      }
    )

    vi.stubGlobal('api', { speech: fakeBridge })

    const emitPcmChunk = (requestId: string, sampleCount = 2400) => {
      const pcm = new Uint8Array(sampleCount * 2)
      const view = new DataView(pcm.buffer)
      for (let i = 0; i < sampleCount; i += 1) {
        view.setInt16(i * 2, 1000, true)
      }
      const event: GeminiTtsAudioChunkEvent = {
        requestId,
        format: 'pcm_s16le',
        sampleRate: 24000,
        channels: 1,
        data: pcm
      }
      for (const listener of chunkListeners) {
        listener(event)
      }
    }

    const emitEnd = (event: GeminiTtsStreamEndEvent) => {
      for (const listener of endListeners) {
        listener(event)
      }
    }

    const finishNextAudioNode = () => {
      const node = activeNodes.shift()
      expect(node).toBeDefined()
      node?.onended?.()
    }

    return {
      startedRequests,
      cancelledRequestIds,
      activeNodes,
      emitPcmChunk,
      emitEnd,
      finishNextAudioNode
    }
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  it('prefetches sentence N+1 while sentence N plays, respects rate, and settles when finished', async () => {
    const env = setupFakeGeminiEnvironment()
    const done = vi.fn()

    void playReplySpeech('g1', THREE, null, 1.25, {
      provider: 'gemini',
      botName: 'Peggy · Feature Architect'
    }).then(done)

    expect(env.startedRequests.map((r) => r.text)).toEqual(['First sentence here.'])
    expect(env.startedRequests[0].botName).toBe('Peggy · Feature Architect')

    env.emitPcmChunk(env.startedRequests[0].requestId)
    env.emitEnd({ requestId: env.startedRequests[0].requestId, ok: true })
    await flush()
    expect(env.startedRequests.map((r) => r.text)).toEqual([
      'First sentence here.',
      'Second sentence here.'
    ])
    env.emitPcmChunk(env.startedRequests[1].requestId)
    env.emitEnd({ requestId: env.startedRequests[1].requestId, ok: true })
    await flush()

    expect(env.activeNodes).toHaveLength(1)
    expect(env.activeNodes[0].playbackRate.value).toBe(1.25)

    // Finishing sentence 0 plays prefetched sentence 1 immediately (no duplicate request for sentence 1)
    // and starts prefetching sentence 2.
    env.finishNextAudioNode()
    await flush()
    expect(env.startedRequests.map((r) => r.text)).toEqual([
      'First sentence here.',
      'Second sentence here.',
      'Third sentence here.'
    ])
    expect(env.activeNodes).toHaveLength(1)

    // Deliver sentence 2 audio and finish sentence 1 then sentence 2.
    env.emitPcmChunk(env.startedRequests[2].requestId)
    env.emitEnd({ requestId: env.startedRequests[2].requestId, ok: true })
    env.finishNextAudioNode()
    await flush()
    env.finishNextAudioNode()
    await flush()

    expect(readReplySpeech()).toEqual({ key: null, status: 'idle' })
    expect(done).toHaveBeenCalledWith('finished')
  })

  it('pauses and resumes from buffered sentence chunks without re-fetching, and stop cancels active + prefetched streams', async () => {
    const env = setupFakeGeminiEnvironment()
    const done = vi.fn()

    void playReplySpeech('g2', THREE, null, 1, {
      provider: 'gemini',
      botName: 'Stephen · QA'
    }).then(done)

    env.emitPcmChunk(env.startedRequests[0].requestId)
    env.emitEnd({ requestId: env.startedRequests[0].requestId, ok: true })
    await flush()
    expect(env.activeNodes).toHaveLength(1)

    pauseReplySpeech()
    expect(readReplySpeech()).toEqual({ key: 'g2', status: 'paused' })
    expect(env.activeNodes[0].stopped).toBe(true)

    resumeReplySpeech()
    await flush()
    // Replays sentence 0 from buffered chunks — no extra Gemini request was issued.
    expect(env.startedRequests).toHaveLength(2)
    expect(readReplySpeech()).toEqual({ key: 'g2', status: 'speaking' })

    stopReplySpeech('g2')
    await flush()
    // Sentence 1 was still in-flight (prefetched) and must be cancelled on stop.
    expect(env.cancelledRequestIds).toContain(env.startedRequests[1].requestId)
    expect(done).toHaveBeenCalledWith('stopped')
    expect(readReplySpeech()).toEqual({ key: null, status: 'idle' })
  })

  it('automatically falls back to system speech when Gemini synthesis fails', async () => {
    const env = setupFakeGeminiEnvironment()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const done = vi.fn()

    void playReplySpeech('g3', 'First sentence. Second sentence.', null, 1, {
      provider: 'gemini',
      botName: 'Bruce · Bug Hunter'
    }).then(done)

    // Failed initial synthesis never starts the speculative request.
    env.emitEnd({
      requestId: env.startedRequests[0].requestId,
      ok: false,
      error: 'Gemini TTS returned HTTP 503'
    })
    await flush()

    expect(warnSpy).toHaveBeenCalledOnce()
    expect(env.startedRequests).toHaveLength(1)
    expect(spoken).toEqual(['First sentence.'])
    expect(readReplySpeech()).toEqual({ key: 'g3', status: 'speaking' })

    finishCurrent()
    expect(spoken).toEqual(['First sentence.', 'Second sentence.'])
    finishCurrent()
    await flush()
    expect(done).toHaveBeenCalledWith('finished')
  })
})
