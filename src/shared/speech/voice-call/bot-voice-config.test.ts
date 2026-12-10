import { describe, expect, it } from 'vitest'
import {
  DEFAULT_GEMINI_BWS_SECRET_NAME,
  getDefaultBotVoicesConfig,
  mergeBotVoicesConfig,
  parsePartialBotVoicesConfig,
  resolveBotVoice,
  resolveBotVoicesConfigFromSettings,
  resolveGeminiBwsSecretName,
  resolveVoiceProvider
} from './bot-voice-config'

describe('default-bot-voices.json and pure-config bot voice resolution', () => {
  const config = getDefaultBotVoicesConfig()

  it('seeds all 10 Orca bots and never uses rejected Puck or Algenib anywhere in config', () => {
    expect(Object.keys(config.botVoices)).toHaveLength(10)
    expect(config.defaultVoice.voice).toBe('Zephyr')
    expect(config.defaultVoice.voice).not.toBe('Puck')
    expect(config.defaultVoice.voice).not.toBe('Algenib')

    for (const [name, profile] of Object.entries(config.botVoices)) {
      expect(profile.voice, `bot ${name}`).not.toBe('Puck')
      expect(profile.voice, `bot ${name}`).not.toBe('Algenib')
      expect(profile.voice.length, `bot ${name}`).toBeGreaterThan(0)
    }
  })

  it('maps all 8 approved bots to their exact approved studio voices and styles', () => {
    const approved: [string, string, string][] = [
      ['Bruce · Bug Hunter', 'Sadaltager', 'calm, methodical and dry, like reading lab notes'],
      ['Stephen · QA', 'Charon', 'calm, exact and a little wry; measured pace'],
      ['Wanda · Code Health', 'Achernar', 'quiet, soft and precise; unhurried, exact numbers'],
      ['Natasha · PR Reviewer', 'Kore', 'calm, cool and direct; surgical, no fluff'],
      [
        'Peggy · Feature Architect',
        'Gacrux',
        'assured, articulate and composed; crisp British delivery, plain and persuasive'
      ],
      [
        'Pepper · Rules Keeper',
        'Erinome',
        'composed, polished and precise; efficient chief-of-staff'
      ],
      ['Darcy · Relay', 'Despina', 'calm, exact and dry; brief, businesslike liaison'],
      ['Agatha · Flake Hunter', 'Sulafat', 'knowing and sly, warm with a playful edge; unhurried']
    ]

    for (const [botName, expectedVoice, expectedStyle] of approved) {
      const resolved = resolveBotVoice(botName, config)
      expect(resolved.voice).toBe(expectedVoice)
      expect(resolved.style).toBe(expectedStyle)
    }
  })

  it('marks undecided Tony · Builder and Fury with non-Puck/Algenib placeholders and TODO notes', () => {
    const tony = resolveBotVoice('Tony · Builder', config)
    expect(tony.voice).toBe('Orus')
    expect(tony.todo).toContain('TODO')

    const fury = resolveBotVoice('Fury', config)
    expect(fury.voice).toBe('Fenrir')
    expect(fury.todo).toContain('TODO')

    // Alias declared in JSON config resolves cleanly without hard-coded TS logic.
    const furyAlias = resolveBotVoice('Nick Fury · Lane Manager', config)
    expect(furyAlias.voice).toBe('Fenrir')
    expect(furyAlias.style).toBe(fury.style)
  })

  it('matches case-insensitively and by prefix before " · "', () => {
    expect(resolveBotVoice('peggy · feature architect', config).voice).toBe('Gacrux')
    expect(resolveBotVoice('Peggy', config).voice).toBe('Gacrux')
    expect(resolveBotVoice('Nick Fury', config).voice).toBe('Fenrir')
    expect(resolveBotVoice('BRUCE', config).voice).toBe('Sadaltager')
  })

  it('falls back to config.defaultVoice for unknown or absent bots', () => {
    expect(resolveBotVoice('Unknown Bot', config)).toEqual({ voice: 'Zephyr' })
    expect(resolveBotVoice(null, config)).toEqual({ voice: 'Zephyr' })
    expect(resolveBotVoice('', config)).toEqual({ voice: 'Zephyr' })
  })

  it('applies pure-config overrides for bots and defaultVoice without any code changes', () => {
    const settingsMerged = resolveBotVoicesConfigFromSettings({
      defaultVoice: { voice: 'Leda' },
      botVoices: {
        'Tony · Builder': { voice: 'Schedar', style: 'crisp and quick' },
        Fury: {
          voice: 'Iapetus',
          style: 'steady floor boss',
          aliases: ['Nick Fury · Lane Manager']
        }
      }
    })
    expect(resolveBotVoice('Tony · Builder', settingsMerged)).toEqual({
      voice: 'Schedar',
      style: 'crisp and quick'
    })
    expect(resolveBotVoice('Nick Fury · Lane Manager', settingsMerged).voice).toBe('Iapetus')
    expect(resolveBotVoice('Brand New Bot', settingsMerged)).toEqual({ voice: 'Leda' })

    // Runtime JSON override file layers cleanly over persisted settings.
    const runtimePatch = parsePartialBotVoicesConfig({
      defaultVoice: { voice: 'Aoede' },
      botVoices: {
        'Tony · Builder': { voice: 'Umbriel', style: 'dry showman' }
      }
    })
    const effective = mergeBotVoicesConfig(settingsMerged, runtimePatch)
    expect(resolveBotVoice('Tony · Builder', effective).voice).toBe('Umbriel')
    expect(resolveBotVoice('Fury', effective).voice).toBe('Iapetus')
    expect(resolveBotVoice('Unknown', effective).voice).toBe('Aoede')
  })

  it('defaults voice provider to system and secret name to gemini__mspness__api_key', () => {
    expect(resolveVoiceProvider(undefined)).toBe('system')
    expect(resolveVoiceProvider({})).toBe('system')
    expect(resolveVoiceProvider({ provider: 'gemini' })).toBe('gemini')
    expect(resolveGeminiBwsSecretName(undefined)).toBe(DEFAULT_GEMINI_BWS_SECRET_NAME)
    expect(resolveGeminiBwsSecretName({ geminiBwsSecretName: 'custom_key' })).toBe('custom_key')
  })
})
