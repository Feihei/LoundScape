import { describe, expect, it } from 'vitest';
import {
  constantVelocity,
  createRecord,
  encodeWavMonoPcm,
  playheadPositions,
  renderRecord,
  type Params,
  type Record,
} from '../src/core/index.ts';
import { SR, dominantBin, expectedBinForRow, rms, testParams, toneRecord } from './helpers.ts';

function rampRecord(params: Params): Record {
  const record = createRecord(params);
  for (let f = 0; f < record.frames; f++) {
    const u = record.frames > 1 ? f / (record.frames - 1) : 0;
    const row = Math.round(250 + u * 250);
    record.matrix[row * record.frames + f] = 1;
  }
  return record;
}

function peakOf(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) {
      peak = a;
    }
  }
  return peak;
}

describe('synthesis', () => {
  it('renders an active row as a tone at that row frequency', () => {
    const params = testParams();
    const record = toneRecord(400, params);
    const out = renderRecord(record, constantVelocity(0), { nOut: 16, peakNormalize: false });
    expect(out.length).toBe(15 * params.hop + params.fftSize);
    const bin = dominantBin(out, 4096, params.fftSize);
    const expected = expectedBinForRow(params, 400);
    expect(Math.abs(bin - expected)).toBeLessThanOrEqual(1);
    expect(rms(out, 4096, params.fftSize)).toBeGreaterThan(0);
  });

  it('renders a flat constant record as a steady broadband signal', () => {
    const params = testParams();
    const record = createRecord(params);
    record.matrix.fill(1);
    const out = renderRecord(record, constantVelocity(0), { nOut: 64, peakNormalize: false });
    const a = rms(out, 2048, params.fftSize);
    const b = rms(out, 2048 + 4 * params.hop, params.fftSize);
    expect(a).toBeGreaterThan(0);
    expect(Math.abs(a - b) / a).toBeLessThan(1e-6);
  });

  it('produces the documented render length for one 1× pass', () => {
    const params = testParams();
    const out = renderRecord(toneRecord(400, params), constantVelocity(1));
    expect(out.length).toBe((750 - 1) * params.hop + params.fftSize);
  });

  it('is deterministic across renders and WAV encodes', () => {
    const params = testParams();
    const record = toneRecord(400, params);
    const a = renderRecord(record, constantVelocity(1), { nOut: 32 });
    const b = renderRecord(record, constantVelocity(1), { nOut: 32 });
    expect(a).toStrictEqual(b);
    expect(encodeWavMonoPcm(a, SR)).toStrictEqual(encodeWavMonoPcm(b, SR));
  });

  it('mirrors playhead positions when reversing from the end', () => {
    const params = testParams();
    const forward = playheadPositions(params, constantVelocity(1), 64);
    const reverse = playheadPositions(params, constantVelocity(-1), 64, params.sampleRate, 1);
    for (let i = 0; i < forward.length; i++) {
      expect(reverse[i]).toBeCloseTo(1 - forward[i], 10);
    }
  });

  it('walks the columns backwards under reverse playback', () => {
    const params = testParams();
    const record = rampRecord(params);
    const nOut = 94;
    const early = 8 * params.hop;
    const late = (nOut - 1) * params.hop + params.fftSize - params.fftSize - 8 * params.hop;

    const forward = renderRecord(record, constantVelocity(8), { nOut, peakNormalize: false });
    const fwdEarly = dominantBin(forward, early, params.fftSize);
    const fwdLate = dominantBin(forward, late, params.fftSize);
    expect(fwdLate).toBeGreaterThan(fwdEarly);

    const reverse = renderRecord(record, constantVelocity(-8), {
      nOut,
      startPosition: 1,
      peakNormalize: false,
    });
    const revEarly = dominantBin(reverse, early, params.fftSize);
    const revLate = dominantBin(reverse, late, params.fftSize);
    expect(revEarly).toBeGreaterThan(revLate);
  });

  it('is silent beyond the record edges', () => {
    const params = testParams();
    const record = toneRecord(400, params);

    const backwards = renderRecord(record, constantVelocity(-1), { nOut: 8, peakNormalize: false });
    expect(rms(backwards, 0, params.fftSize)).toBeGreaterThan(0);
    for (let i = params.fftSize; i < backwards.length; i++) {
      expect(backwards[i]).toBe(0);
    }

    const fast = renderRecord(record, constantVelocity(8), { nOut: 200, peakNormalize: false });
    const lastAudibleEnd = 93 * params.hop + params.fftSize;
    for (let i = lastAudibleEnd; i < fast.length; i++) {
      expect(fast[i]).toBe(0);
    }

    const outside = renderRecord(record, constantVelocity(0), { nOut: 8, startPosition: 1.5 });
    expect(peakOf(outside)).toBe(0);
  });

  it('normalizes to the peak ceiling by default', () => {
    const params = testParams();
    const record = toneRecord(400, params);
    const normalized = renderRecord(record, constantVelocity(0), { nOut: 8 });
    expect(peakOf(normalized)).toBeCloseTo(params.peakCeiling, 6);
    const raw = renderRecord(record, constantVelocity(0), { nOut: 8, peakNormalize: false });
    expect(peakOf(raw)).toBeLessThan(0.01);
  });

  it('plays a 48 kHz record correctly at 44.1 kHz', () => {
    const params = testParams();
    const record = toneRecord(400, params);
    const out = renderRecord(record, constantVelocity(0), {
      nOut: 16,
      sampleRate: 44100,
      peakNormalize: false,
    });
    expect(out.length).toBe(15 * params.hop + params.fftSize);
    const bin = dominantBin(out, 4096, params.fftSize);
    const expected = expectedBinForRow(params, 400, 44100);
    expect(Math.abs(bin - expected)).toBeLessThanOrEqual(1);
  });

  it('produces a longer buffer for a longer envelope', () => {
    const params = testParams();
    const record = toneRecord(400, params);
    const nOut = 100;
    const out = renderRecord(record, constantVelocity(1), { nOut });
    expect(out.length).toBe((nOut - 1) * params.hop + params.fftSize);
  });
});