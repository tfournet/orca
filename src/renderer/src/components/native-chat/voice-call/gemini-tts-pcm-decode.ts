import type { GeminiTtsAudioChunkEvent } from '../../../../../shared/speech/speech-types'

function pcmS16LeToAudioBuffer(
  ctx: AudioContext,
  bytes: Uint8Array,
  sampleRate: number,
  channels: number
): AudioBuffer | null {
  const safeChannels = Math.max(1, channels)
  const frameByteSize = safeChannels * 2
  const frameCount = Math.floor(bytes.byteLength / frameByteSize)
  if (frameCount <= 0) {
    return null
  }
  const buffer = ctx.createBuffer(safeChannels, frameCount, sampleRate)
  const view = new DataView(bytes.buffer, bytes.byteOffset, frameCount * frameByteSize)
  for (let ch = 0; ch < safeChannels; ch += 1) {
    const channelData = buffer.getChannelData(ch)
    for (let i = 0; i < frameCount; i += 1) {
      const sample = view.getInt16((i * safeChannels + ch) * 2, true)
      channelData[i] = sample < 0 ? sample / 32768 : sample / 32767
    }
  }
  return buffer
}

export async function decodeGeminiChunkToAudioBuffer(
  ctx: AudioContext,
  chunk: GeminiTtsAudioChunkEvent,
  carryover: Uint8Array | null
): Promise<{ buffer: AudioBuffer | null; nextCarryover: Uint8Array | null }> {
  if (chunk.format === 'wav') {
    const copy = new Uint8Array(chunk.data.byteLength)
    copy.set(chunk.data)
    return { buffer: await ctx.decodeAudioData(copy.buffer), nextCarryover: null }
  }

  let data = chunk.data
  if (carryover && carryover.byteLength > 0) {
    const merged = new Uint8Array(carryover.byteLength + data.byteLength)
    merged.set(carryover, 0)
    merged.set(data, carryover.byteLength)
    data = merged
  }
  const frameBytes = Math.max(1, chunk.channels) * 2
  const remainder = data.byteLength % frameBytes
  const nextCarryover = remainder > 0 ? data.slice(data.byteLength - remainder) : null
  const aligned = remainder > 0 ? data.subarray(0, data.byteLength - remainder) : data
  return {
    buffer: pcmS16LeToAudioBuffer(ctx, aligned, chunk.sampleRate, chunk.channels),
    nextCarryover
  }
}
