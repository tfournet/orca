import { useSyncExternalStore } from 'react'
import type { VoiceProvider } from '../../../../../shared/speech/speech-types'
import { voiceCallSpeechChunks } from '../../../../../shared/speech/voice-call/voice-call-spoken-text'
import {
  getGeminiSpeechBridge,
  playBufferedGeminiStream,
  startBufferedGeminiStream,
  type BufferedGeminiStream,
  type GeminiAudioPlaybackHandle,
  type GeminiSpeechBridge
} from './gemini-tts-audio-player'

export type ReplySpeechStatus = 'idle' | 'speaking' | 'paused'

/** Which reply is being read aloud, by its message id, and whether it is playing or paused. */
export type ReplySpeechState = { key: string | null; status: ReplySpeechStatus }

const IDLE: ReplySpeechState = { key: null, status: 'idle' }

/** How a reading ended: read to its end, stopped by the user, or cut off by another reply starting. */
export type ReplySpeechEnd = 'finished' | 'stopped' | 'replaced'

export type ReplySpeechOptions = {
  provider?: VoiceProvider
  botName?: string | null
}

type Session = {
  key: string
  chunks: string[]
  /** The piece playing, or the one Resume starts from. */
  index: number
  voice: SpeechSynthesisVoice | null
  rate: number
  mode: VoiceProvider
  botName?: string | null
  geminiBridge: GeminiSpeechBridge | null
  geminiStreams: Map<number, BufferedGeminiStream>
  geminiPlayback: GeminiAudioPlaybackHandle | null
  finish: (how: ReplySpeechEnd) => void
}

let state: ReplySpeechState = IDLE
let session: Session | null = null
// Bumped for each utterance spoken, so an abandoned one's late end or error event is ignored.
let run = 0
// Chromium can drop an utterance nothing references, and then never fires its end event.
let current: SpeechSynthesisUtterance | null = null
const listeners = new Set<() => void>()

function engine(): SpeechSynthesis | null {
  return typeof window !== 'undefined' && 'speechSynthesis' in window
    ? window.speechSynthesis
    : null
}

function setState(next: ReplySpeechState): void {
  state = next
  for (const listener of listeners) {
    listener()
  }
}

function stopGeminiSessionAudio(target: Session, cancelStreams: boolean): void {
  target.geminiPlayback?.stop()
  target.geminiPlayback = null
  if (cancelStreams) {
    for (const stream of target.geminiStreams.values()) {
      stream.cancel()
    }
    target.geminiStreams.clear()
  }
}

function endSession(how: ReplySpeechEnd): void {
  const ended = session
  session = null
  current = null
  if (ended) {
    stopGeminiSessionAudio(ended, true)
  }
  setState(IDLE)
  ended?.finish(how)
}

function speakSystemFrom(index: number): void {
  const synth = engine()
  if (!session || !synth || index >= session.chunks.length) {
    endSession('finished')
    return
  }
  session.index = index
  const mine = ++run
  const utterance = new SpeechSynthesisUtterance(session.chunks[index])
  if (session.voice) {
    utterance.voice = session.voice
    utterance.lang = session.voice.lang
  }
  utterance.rate = session.rate
  // A failed piece is skipped rather than ending the reply.
  utterance.onend = utterance.onerror = () => {
    if (mine === run && state.status === 'speaking') {
      speakSystemFrom(index + 1)
    }
  }
  current = utterance
  synth.speak(current)
}

function ensureGeminiStream(target: Session, sentenceIndex: number): BufferedGeminiStream | null {
  if (!target.geminiBridge || sentenceIndex < 0 || sentenceIndex >= target.chunks.length) {
    return null
  }
  const existing = target.geminiStreams.get(sentenceIndex)
  if (existing && !existing.aborted) {
    return existing
  }
  const stream = startBufferedGeminiStream(target.geminiBridge, {
    text: target.chunks[sentenceIndex],
    botName: target.botName,
    stream: true
  })
  target.geminiStreams.set(sentenceIndex, stream)
  return stream
}

function speakGeminiFrom(index: number): void {
  const active = session
  if (!active || index >= active.chunks.length) {
    endSession('finished')
    return
  }
  active.index = index
  const mine = ++run

  const currentStream = ensureGeminiStream(active, index)
  if (!currentStream) {
    fallbackToSystem(active, index, 'Gemini TTS bridge is unavailable.')
    return
  }

  active.geminiPlayback?.stop()
  active.geminiPlayback = playBufferedGeminiStream(currentStream, active.rate, {
    onStarted: () => {
      ensureGeminiStream(active, index + 1)
    },
    onEnded: () => {
      if (mine !== run || session !== active || state.status !== 'speaking') {
        return
      }
      active.geminiPlayback = null
      active.geminiStreams.delete(index)
      speakGeminiFrom(index + 1)
    },
    onFailed: (reason, partial) => {
      if (mine !== run || session !== active || state.status !== 'speaking') {
        return
      }
      fallbackToSystem(active, partial ? index + 1 : index, reason)
    }
  })
}

function fallbackToSystem(target: Session, index: number, reason: string): void {
  console.warn(`[voice] Gemini TTS failed; falling back to system speech: ${reason}`)
  stopGeminiSessionAudio(target, true)
  target.mode = 'system'
  const synth = engine()
  if (!synth || synth.getVoices().length === 0) {
    endSession('finished')
    return
  }
  if (synth.speaking || synth.pending) {
    synth.cancel()
  }
  speakSystemFrom(index)
}

function speakFrom(index: number): void {
  if (!session) {
    endSession('finished')
    return
  }
  if (session.mode === 'gemini') {
    speakGeminiFrom(index)
  } else {
    speakSystemFrom(index)
  }
}

/**
 * Reads `text` aloud as the reply `key`, cutting off whatever else is being read. The promise settles
 * with how the reading ended, not when it pauses.
 */
export function playReplySpeech(
  key: string,
  text: string,
  voice: SpeechSynthesisVoice | null,
  rate: number,
  options?: ReplySpeechOptions
): Promise<ReplySpeechEnd> {
  // Cancelling the engine here as well would be a second cancel just before speak; the guarded one below is enough.
  if (session) {
    endSession('replaced')
  }
  // One sentence per utterance, so Resume replays at most the sentence it paused in.
  const chunks = voiceCallSpeechChunks(text, 220, false)
  if (chunks.length === 0) {
    return Promise.resolve('finished')
  }

  const requestedProvider: VoiceProvider = options?.provider === 'gemini' ? 'gemini' : 'system'
  const geminiBridge = requestedProvider === 'gemini' ? getGeminiSpeechBridge() : null

  if (requestedProvider === 'gemini' && geminiBridge) {
    const synth = engine()
    if (synth && (synth.speaking || synth.pending)) {
      synth.cancel()
    }
    return new Promise((finish) => {
      session = {
        key,
        chunks,
        index: 0,
        voice,
        rate,
        mode: 'gemini',
        botName: options?.botName,
        geminiBridge,
        geminiStreams: new Map(),
        geminiPlayback: null,
        finish
      }
      setState({ key, status: 'speaking' })
      speakFrom(0)
    })
  }

  if (requestedProvider === 'gemini' && !geminiBridge) {
    console.warn('[voice] Gemini TTS bridge is unavailable; falling back to system speech.')
  }

  const synth = engine()
  if (!synth) {
    return Promise.resolve('finished')
  }
  // Cancel only what is queued: on macOS a cancel just before speak can silence the next utterance.
  if (synth.speaking || synth.pending) {
    synth.cancel()
  }
  return new Promise((finish) => {
    session = {
      key,
      chunks,
      index: 0,
      voice,
      rate,
      mode: 'system',
      botName: options?.botName,
      geminiBridge: null,
      geminiStreams: new Map(),
      geminiPlayback: null,
      finish
    }
    setState({ key, status: 'speaking' })
    speakFrom(0)
  })
}

/**
 * Pauses at the current sentence. Chromium's own pause() is unreliable (some voices ignore it, and a
 * long pause can lose the utterance), so this cancels and Resume replays the sentence it stopped in.
 */
export function pauseReplySpeech(): void {
  if (!session || state.status !== 'speaking') {
    return
  }
  current = null
  if (session.mode === 'gemini') {
    // Keep buffered chunks for the current sentence so Resume replays without re-synthesizing.
    stopGeminiSessionAudio(session, false)
  } else {
    engine()?.cancel()
  }
  setState({ key: session.key, status: 'paused' })
}

export function resumeReplySpeech(): void {
  if (!session || state.status !== 'paused') {
    return
  }
  setState({ key: session.key, status: 'speaking' })
  speakFrom(session.index)
}

/** Stops the reply being read; with `key`, only if it is that reply. */
export function stopReplySpeech(key?: string): void {
  if (!session || (key !== undefined && session.key !== key)) {
    return
  }
  if (session.mode === 'system') {
    engine()?.cancel()
  }
  endSession('stopped')
}

export function readReplySpeech(): ReplySpeechState {
  return state
}

export function subscribeReplySpeech(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useReplySpeech(): ReplySpeechState {
  return useSyncExternalStore(subscribeReplySpeech, readReplySpeech, readReplySpeech)
}
