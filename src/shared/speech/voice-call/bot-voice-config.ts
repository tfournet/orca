import type {
  BotVoicesConfig,
  GeminiVoiceProfile,
  VoiceProvider,
  VoiceSettings
} from '../speech-types'
import defaultBotVoicesJson from './default-bot-voices.json'

export const DEFAULT_VOICE_PROVIDER: VoiceProvider = 'system'
export const DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts'
export const DEFAULT_GEMINI_BWS_SECRET_NAME = 'gemini__mspness__api_key'
export const DEFAULT_GEMINI_BWS_PROJECT_ID = '8bce0e50-2253-4115-81d1-b7be838001d1'

export type PartialBotVoicesConfig = {
  defaultVoice?: Partial<GeminiVoiceProfile>
  botVoices?: Record<string, GeminiVoiceProfile | null>
}

function cloneProfile(profile: GeminiVoiceProfile): GeminiVoiceProfile {
  const voice = profile.voice.trim()
  const style = typeof profile.style === 'string' ? profile.style.trim() : undefined
  const aliases = Array.isArray(profile.aliases)
    ? profile.aliases.flatMap((alias) =>
        typeof alias === 'string' && alias.trim() ? [alias.trim()] : []
      )
    : undefined
  const todo = typeof profile.todo === 'string' ? profile.todo.trim() : undefined
  return {
    voice,
    ...(style ? { style } : {}),
    ...(aliases && aliases.length > 0 ? { aliases } : {}),
    ...(todo ? { todo } : {})
  }
}

function isValidProfile(value: unknown): value is GeminiVoiceProfile {
  return (
    typeof value === 'object' &&
    value !== null &&
    'voice' in value &&
    typeof value.voice === 'string' &&
    value.voice.trim().length > 0
  )
}

export function getDefaultBotVoicesConfig(): BotVoicesConfig {
  const raw: BotVoicesConfig = defaultBotVoicesJson
  const botVoices: Record<string, GeminiVoiceProfile> = Object.create(null)
  for (const [name, profile] of Object.entries(raw.botVoices)) {
    if (isValidProfile(profile)) {
      botVoices[name] = cloneProfile(profile)
    }
  }
  return {
    defaultVoice: cloneProfile(raw.defaultVoice),
    botVoices
  }
}

export function mergeBotVoicesConfig(
  base: BotVoicesConfig,
  ...overrides: (PartialBotVoicesConfig | null | undefined)[]
): BotVoicesConfig {
  let defaultVoice = cloneProfile(base.defaultVoice)
  const botVoices: Record<string, GeminiVoiceProfile> = Object.create(null)
  for (const [name, profile] of Object.entries(base.botVoices)) {
    if (isValidProfile(profile)) {
      botVoices[name] = cloneProfile(profile)
    }
  }

  for (const override of overrides) {
    if (!override || typeof override !== 'object') {
      continue
    }
    if (isValidProfile(override.defaultVoice)) {
      defaultVoice = cloneProfile(override.defaultVoice)
    }
    if (override.botVoices && typeof override.botVoices === 'object') {
      for (const [name, profile] of Object.entries(override.botVoices)) {
        const key =
          Object.keys(botVoices).find((key) => normalizeBotKey(key) === normalizeBotKey(name)) ??
          name
        if (profile === null) {
          delete botVoices[key]
          continue
        }
        if (isValidProfile(profile)) {
          botVoices[key] = cloneProfile({ aliases: botVoices[key]?.aliases, ...profile })
        }
      }
    }
  }

  return { defaultVoice, botVoices }
}

export function parsePartialBotVoicesConfig(value: unknown): PartialBotVoicesConfig | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const result: PartialBotVoicesConfig = {}

  const defaultVoice = 'defaultVoice' in value ? value.defaultVoice : undefined
  if (isValidProfile(defaultVoice)) {
    result.defaultVoice = cloneProfile(defaultVoice)
  } else if (typeof defaultVoice === 'string' && defaultVoice.trim().length > 0) {
    result.defaultVoice = { voice: defaultVoice.trim() }
  }

  if (
    'botVoices' in value &&
    value.botVoices &&
    typeof value.botVoices === 'object' &&
    !Array.isArray(value.botVoices)
  ) {
    const mapped: Record<string, GeminiVoiceProfile | null> = Object.create(null)
    for (const [name, entry] of Object.entries(value.botVoices)) {
      if (entry === null) {
        mapped[name] = null
      } else if (isValidProfile(entry)) {
        mapped[name] = cloneProfile(entry)
      }
    }
    result.botVoices = mapped
  }

  return result.defaultVoice !== undefined || result.botVoices !== undefined ? result : null
}

function normalizeBotKey(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase()
}

function botNamePrefix(value: string): string {
  const normalized = normalizeBotKey(value)
  const separatorIndex = normalized.indexOf(' · ')
  return separatorIndex !== -1 ? normalized.slice(0, separatorIndex).trim() : normalized
}

export function resolveBotVoice(
  botName: string | null | undefined,
  config: BotVoicesConfig
): GeminiVoiceProfile {
  const fallback = cloneProfile(config.defaultVoice)
  if (!botName || !botName.trim()) {
    return fallback
  }

  const target = normalizeBotKey(botName)
  const targetPrefix = botNamePrefix(botName)
  const entries = Object.entries(config.botVoices)

  for (const [key, profile] of entries) {
    if (normalizeBotKey(key) === target) {
      return cloneProfile(profile)
    }
  }

  for (const [, profile] of entries) {
    if (profile.aliases?.some((alias) => normalizeBotKey(alias) === target)) {
      return cloneProfile(profile)
    }
  }

  for (const [key, profile] of entries) {
    const keyNorm = normalizeBotKey(key)
    const keyPrefix = botNamePrefix(key)
    if (keyPrefix === target || keyNorm === targetPrefix || keyPrefix === targetPrefix) {
      return cloneProfile(profile)
    }
    if (
      profile.aliases?.some((alias) => {
        const aliasNorm = normalizeBotKey(alias)
        const aliasPrefix = botNamePrefix(alias)
        return aliasPrefix === target || aliasNorm === targetPrefix || aliasPrefix === targetPrefix
      })
    ) {
      return cloneProfile(profile)
    }
  }

  return fallback
}

export function resolveVoiceProvider(
  voiceSettings?: Partial<Pick<VoiceSettings, 'provider'>>
): VoiceProvider {
  return voiceSettings?.provider === 'gemini' ? 'gemini' : DEFAULT_VOICE_PROVIDER
}

export function resolveGeminiBwsSecretName(
  voiceSettings?: Partial<Pick<VoiceSettings, 'geminiBwsSecretName'>>
): string {
  const name = voiceSettings?.geminiBwsSecretName
  const trimmed = typeof name === 'string' ? name.trim() : undefined
  return trimmed ? trimmed : DEFAULT_GEMINI_BWS_SECRET_NAME
}

export function resolveBotVoicesConfigFromSettings(
  voiceSettings?: Partial<Pick<VoiceSettings, 'defaultVoice' | 'botVoices'>>
): BotVoicesConfig {
  return mergeBotVoicesConfig(getDefaultBotVoicesConfig(), {
    defaultVoice: voiceSettings?.defaultVoice,
    botVoices: voiceSettings?.botVoices
  })
}
