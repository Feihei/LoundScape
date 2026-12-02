import { describe, expect, it } from 'vitest';
import {
  deriveBins,
  deriveFrames,
  makeParams,
  validateParams,
  type Params,
} from '../src/core/index.ts';

function errorsOf(overrides: Partial<Params> & { sampleRate?: number }): string[] {
  const params = makeParams({ sampleRate: 48000, ...overrides });
  return validateParams(params);
}

describe('params', () => {
  it('fills documented defaults', () => {
    const params = makeParams({ sampleRate: 48000 });
    expect(params.durationS).toBe(8);
    expect(params.fftSize).toBe(2048);
    expect(params.hop).toBe(512);
    expect(params.freqMin).toBe(20);
    expect(params.freqMax).toBeNull();
    expect(params.yRows).toBe(512);
    expect(params.dynRangeDb).toBe(80);
    expect(params.aaSamples).toBe(1);
    expect(params.seed).toBe(1234);
    expect(params.peakNormalize).toBe(true);
    expect(params.peakCeiling).toBe(0.9);
    expect(validateParams(params)).toEqual([]);
  });

  it('derives frames per playback rate and bins per fft size', () => {
    const params = makeParams({ sampleRate: 48000 });
    expect(deriveFrames(params)).toBe(750);
    expect(deriveFrames(params, 44100)).toBe(690);
    expect(deriveBins(params)).toBe(1025);
  });

  it('rejects invalid grids and ranges', () => {
    expect(errorsOf({ fftSize: 1000 })).not.toEqual([]);
    expect(errorsOf({ hop: 0 })).not.toEqual([]);
    expect(errorsOf({ hop: 4096 })).not.toEqual([]);
    expect(errorsOf({ yRows: 1 })).not.toEqual([]);
    expect(errorsOf({ freqMin: 0 })).not.toEqual([]);
    expect(errorsOf({ freqMin: 30000 })).not.toEqual([]);
    expect(errorsOf({ freqMax: 10 })).not.toEqual([]);
    expect(errorsOf({ dynRangeDb: 0 })).not.toEqual([]);
    expect(errorsOf({ aaSamples: 0 })).not.toEqual([]);
    expect(errorsOf({ aaSamples: 5 })).not.toEqual([]);
    expect(errorsOf({ aaSamples: 2.5 })).not.toEqual([]);
    expect(errorsOf({ peakCeiling: 1.5 })).not.toEqual([]);
    expect(errorsOf({ seed: 1.5 })).not.toEqual([]);
    expect(errorsOf({ sampleRate: 0 })).not.toEqual([]);
  });
});