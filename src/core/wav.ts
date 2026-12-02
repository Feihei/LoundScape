export type BitDepth = 16 | 24;

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

function clampSample(sample: number): number {
  if (!Number.isFinite(sample)) {
    return 0;
  }
  return sample > 1 ? 1 : sample < -1 ? -1 : sample;
}

/**
 * Mono PCM WAV. Float32 export is intentionally not offered; 16-bit is the
 * default, 24-bit optional.
 */
export function encodeWavMonoPcm(samples: Float32Array, sampleRate: number, bitDepth: BitDepth = 16): Uint8Array {
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new Error('sampleRate must be a positive integer');
  }
  if (bitDepth !== 16 && bitDepth !== 24) {
    throw new Error('bitDepth must be 16 or 24');
  }
  const bytesPerSample = bitDepth / 8;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true);
  view.setUint16(32, bytesPerSample, true);
  view.setUint16(34, bitDepth, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  if (bitDepth === 16) {
    for (let i = 0; i < samples.length; i++) {
      view.setInt16(offset, Math.round(clampSample(samples[i]) * 32767), true);
      offset += 2;
    }
  } else {
    for (let i = 0; i < samples.length; i++) {
      const v = Math.round(clampSample(samples[i]) * 8388607);
      const u = v < 0 ? v + 0x1000000 : v;
      view.setUint8(offset, u & 0xff);
      view.setUint8(offset + 1, (u >> 8) & 0xff);
      view.setUint8(offset + 2, (u >> 16) & 0xff);
      offset += 3;
    }
  }
  return new Uint8Array(buffer);
}