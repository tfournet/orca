import { app } from 'electron'
import type { IpcHandleRegistrar } from './lazy-ipc-handle-group'
import { abortWhenRendererGone } from './renderer-requests/renderer-lifetime-abort'
import type { GeminiTtsSynthesizeRequest } from '../../shared/speech/speech-types'
import type { Store } from '../persistence/loading-store/store'
import { GeminiTtsService } from '../speech/gemini-tts-service'

export function registerGeminiTtsHandlers(store: Store, ipc: IpcHandleRegistrar): void {
  const geminiTts = new GeminiTtsService({
    getUserDataDir: () => {
      try {
        return app.getPath('userData')
      } catch {
        return null
      }
    }
  })

  ipc.handle('speech:startGeminiTts', (event, request: GeminiTtsSynthesizeRequest) => {
    if (
      !request ||
      typeof request.requestId !== 'string' ||
      !request.requestId ||
      request.requestId.length > 80 ||
      typeof request.text !== 'string' ||
      request.text.length > 2_000 ||
      (request.botName != null && typeof request.botName !== 'string')
    ) {
      throw new Error('Invalid Gemini TTS request.')
    }
    const settings = store.getSettings().voice
    if (settings?.provider !== 'gemini') {
      throw new Error('Gemini TTS is disabled.')
    }
    const sender = event.sender
    const rendererLifetime = abortWhenRendererGone(sender)
    const sendSafe = (channel: string, payload: unknown): void => {
      if (!rendererLifetime.signal.aborted && !sender.isDestroyed()) {
        sender.send(channel, payload)
      }
    }
    void geminiTts
      .synthesizeStream(
        request,
        settings,
        {
          onChunk: (chunk) => sendSafe('speech:geminiTtsChunk', chunk),
          onEnd: (end) => sendSafe('speech:geminiTtsEnd', end)
        },
        { signal: rendererLifetime.signal, ownerId: sender.id }
      )
      .finally(() => {
        rendererLifetime.dispose()
      })
  })

  ipc.handle('speech:cancelGeminiTts', (event, requestId: unknown) => {
    if (typeof requestId === 'string' && requestId) {
      geminiTts.cancel(requestId, event.sender.id)
    }
  })
}
