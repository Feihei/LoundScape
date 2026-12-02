import { describe, expect, it } from 'vitest';
import { constantVelocity, encodeWavMonoPcm, renderRecord } from '../src/core/index.ts';
import { heightfield, meshOf, scanObject, scanParams } from './scan-helpers.ts';
import { dominantBin, expectedBinForRow } from './helpers.ts';

describe('scan → synth end to end', () => {
  it('renders a scanned ridge as a tone at the ridge row', () => {
    const params = scanParams(64, 64);
    const row = 32;
    const z0 = -1 + (2 * row) / 63;
    const geometry = heightfield(
      2,
      32,
      (x, z) => 0.2 + 0.8 * Math.exp(-(((z - z0) / 0.1) ** 2)) + 0.05 * x,
    );
    const record = scanObject(meshOf(geometry), params);
    expect(record.frames).toBe(64);
    expect(record.rows).toBe(64);

    const audio = renderRecord(record, constantVelocity(1));
    expect(audio.length).toBe((64 - 1) * params.hop + params.fftSize);

    const bin = dominantBin(audio, 8192, params.fftSize);
    const expected = expectedBinForRow(params, row);
    expect(Math.abs(bin - expected)).toBeLessThanOrEqual(2);

    const wav = encodeWavMonoPcm(audio, params.sampleRate);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF');
    expect(wav.length).toBe(44 + audio.length * 2);
  });
});