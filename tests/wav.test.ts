import { describe, expect, it } from 'vitest';
import { encodeWavMonoPcm } from '../src/core/index.ts';

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return new TextDecoder().decode(bytes.subarray(offset, offset + length));
}

describe('WAV encoder', () => {
  it('writes a valid 16-bit mono PCM header and samples', () => {
    const samples = new Float32Array([0, 0.25, -0.25, 1, -1, 2]);
    const bytes = encodeWavMonoPcm(samples, 48000, 16);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    expect(ascii(bytes, 0, 4)).toBe('RIFF');
    expect(ascii(bytes, 8, 4)).toBe('WAVE');
    expect(ascii(bytes, 12, 4)).toBe('fmt ');
    expect(ascii(bytes, 36, 4)).toBe('data');
    expect(view.getUint32(4, true)).toBe(36 + samples.length * 2);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(48000);
    expect(view.getUint32(28, true)).toBe(48000 * 2);
    expect(view.getUint16(32, true)).toBe(2);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(samples.length * 2);
    expect(bytes.length).toBe(44 + samples.length * 2);

    const data = [0, 1, 2, 3, 4, 5].map((i) => view.getInt16(44 + i * 2, true));
    expect(data).toEqual([0, 8192, -8192, 32767, -32767, 32767]);
  });

  it('writes 24-bit samples as three little-endian bytes', () => {
    const bytes = encodeWavMonoPcm(new Float32Array([1, -1]), 44100, 24);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getUint16(34, true)).toBe(24);
    expect(view.getUint32(40, true)).toBe(6);
    expect(bytes.length).toBe(44 + 6);
    expect([bytes[44], bytes[45], bytes[46]]).toEqual([0xff, 0xff, 0x7f]);
    expect([bytes[47], bytes[48], bytes[49]]).toEqual([0x01, 0x00, 0x80]);
  });

  it('is deterministic for identical input', () => {
    const samples = new Float32Array(1000).map((_, i) => Math.sin(i / 10) * 0.5);
    expect(encodeWavMonoPcm(samples, 48000)).toStrictEqual(encodeWavMonoPcm(samples, 48000));
  });
});