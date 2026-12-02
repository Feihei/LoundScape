import { describe, expect, it } from 'vitest';
import {
  buildRowTable,
  dbToMagnitude,
  heightToMagnitude,
  resampleRows,
  rowFrequency,
} from '../src/core/index.ts';
import { testParams } from './helpers.ts';

describe('mapping', () => {
  it('spaces rows log-uniformly between freqMin and Nyquist', () => {
    const params = testParams();
    const rows = params.yRows;
    expect(rowFrequency(params, 0)).toBeCloseTo(params.freqMin, 9);
    expect(rowFrequency(params, rows - 1)).toBeCloseTo(params.sampleRate / 2, 6);
    const ratio = rowFrequency(params, 1) / rowFrequency(params, 0);
    for (let r = 1; r < rows - 1; r++) {
      expect(rowFrequency(params, r + 1) / rowFrequency(params, r)).toBeCloseTo(ratio, 9);
    }
  });

  it('maps dB height to linear magnitude with documented endpoints', () => {
    expect(heightToMagnitude(1, 80)).toBeCloseTo(1, 12);
    expect(heightToMagnitude(0, 80)).toBeCloseTo(1e-4, 12);
    expect(heightToMagnitude(0.5, 80)).toBeCloseTo(0.01, 12);
    expect(dbToMagnitude(-6)).toBeCloseTo(0.501187, 5);
  });

  it('maps active bins to their row frequency', () => {
    const params = testParams();
    const table = buildRowTable(params);
    const row = 400;
    const column = new Float32Array(params.yRows);
    column[row] = 1;
    const bins = resampleRows(column, table);
    let best = -1;
    let bestValue = -1;
    for (let k = 0; k < bins.length; k++) {
      if (bins[k] > bestValue) {
        bestValue = bins[k];
        best = k;
      }
    }
    const expected = rowFrequency(params, row) / (params.sampleRate / params.fftSize);
    expect(Math.abs(best - expected)).toBeLessThanOrEqual(1);
  });

  it('silences bins outside [freqMin, effective freqMax]', () => {
    const params = testParams({ freqMax: 10000 });
    const table = buildRowTable(params);
    const binHz = params.sampleRate / params.fftSize;
    for (let k = 0; k < table.bins; k++) {
      const f = k * binHz;
      if (f < params.freqMin || f > 10000) {
        expect(table.rowA[k]).toBe(-1);
      } else {
        expect(table.rowA[k]).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('clamps freqMax to the playback Nyquist', () => {
    const params = testParams({ freqMax: 30000 });
    const table = buildRowTable(params, 44100);
    expect(table.effectiveFreqMax).toBe(22050);
    const column = new Float32Array(params.yRows).fill(1);
    const bins = resampleRows(column, table);
    expect(bins[bins.length - 1]).toBeGreaterThan(0);
  });
});