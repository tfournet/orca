import { useSyncExternalStore } from 'react'
import { i18n } from '@/i18n/i18n'
import { useAppStore } from '@/store/index'
import type { VoiceProvider } from '../../../../../shared/speech/speech-types'
import {
  playReplySpeech,
  stopReplySpeech,
  type ReplySpeechEnd,
  type ReplySpeechOptions
} from './reply-speech-player'
import { isReplySpeechAvailable, resolveReplySpeech } from './reply-speech-voice'

const NO_VOICES: SpeechSynthesisVoice[] = []
let cachedVoices: SpeechSynthesisVoice[] = NO_VOICES

function synth(): SpeechSynthesis | null {
  return typeof window !== 'undefined' && 'speechSynthesis' in window
    ? window.speechSynthesis
    : null
}

function readVoices(): SpeechSynthesisVoice[] {
  const voices = synth()?.getVoices() ?? NO_VOICES
  // getVoices() returns a new array each call; keep identity stable for useSyncExternalStore.
  if (
    voices.length !== cachedVoices.length ||
    voices.some((voice, i) => voice.voiceURI !== cachedVoices[i]?.voiceURI)
  ) {
    cachedVoices = voices.length ? voices : NO_VOICES
  }
  return cachedVoices
}

function subscribeVoices(onChange: () => void): () => void {
  const engine = synth()
  engine?.addEventListener('voiceschanged', onChange)
  return () => engine?.removeEventListener('voiceschanged', onChange)
}

/** The system voices speech synthesis offers; empty where the OS has none (Linux without speech-dispatcher). */
export function useSpeechVoices(): SpeechSynthesisVoice[] {
  return useSyncExternalStore(subscribeVoices, readVoices, () => NO_VOICES)
}

/** True when reply speech can play: either Gemini TTS is selected or system voices exist. */
export function useReplySpeechAvailable(): boolean {
  const voices = useSpeechVoices()
  const provider = useAppStore((store) => store.settings?.voice?.provider)
  return isReplySpeechAvailable(voices, { provider })
}

export type SpeechPlayback = { done: Promise<ReplySpeechEnd>; cancel: () => void }

/** Reads `text` aloud as the reply `key` through the shared player, so its row shows Pause and Stop. */
export function speakText(
  key: string,
  text: string,
  voice: SpeechSynthesisVoice | null,
  rate: number,
  options?: ReplySpeechOptions
): SpeechPlayback {
  return {
    done: playReplySpeech(key, text, voice, rate, options),
    cancel: () => stopReplySpeech(key)
  }
}

/**
 * The voice, speed and provider replies are read with, from Settings > Voice > Voice calls, read
 * when speech starts. The voice call, each reply's Read aloud and the settings preview all use it,
 * so they always sound the same.
 */
export function readReplySpeechVoice(): {
  voice: SpeechSynthesisVoice | null
  rate: number
  provider: VoiceProvider
} {
  return resolveReplySpeech(
    readVoices(),
    useAppStore.getState().settings?.voice,
    i18n.resolvedLanguage ?? i18n.language
  )
}
