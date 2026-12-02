import { describe, expect, it } from 'vitest';
import {
  buildSynthPlan,
  createRecord,
  createSynthPlan,
  grainFromColumn,
  readColumn,
  rowFrequency,
  synthesizeGrain,
} from '../src/core/index.ts';
import { CombVoice } from '../src/audio/comb-voice.ts';
import { calibrateComb } from '../src/audio/calibrate.ts';
import { CombSession } from '../src/audio/comb.ts';
import { dominantBin, SR, testParams, toneRecord } from './helpers.ts';

const QUANTUM = 128;

/** Renders `blocks` quanta through the voice, returning the concatenated output. */
function render(voice: CombVoice, blocks: number): Float32Array {
  const out = new Float32Array(blocks * QUANTUM);
  const block = new Float32Array(QUANTUM);
  for (let b = 0; b < blocks; b++) {
    voice.render(block);
    out.set(block, b * QUANTUM);
  }
  return out;
}

/** A column with a single active row, like `toneRecord` but for the comb. */
function toneColumn(rows: number, row: number): Float32Array {
  const column = new Float32Array(rows);
  column[row] = 1;
  return column;
}

function peakOf(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    peak = Math.max(peak, Math.abs(samples[i]));
  }
  return peak;
}

describe('kernel split', () => {
  it('grainFromColumn reproduces synthesizeGrain exactly', () => {
    const params = testParams();
    const record = createRecord(params);
    for (let f = 0; f < record.frames; f++) {
      record.matrix[Math.round((f * 131) % record.rows) * record.frames + f] = 1;
    }
    const plan = createSynthPlan(record, SR);
    const pos = 0.37 * (record.frames - 1);
    const viaRecord = synthesizeGrain(plan, record, pos);
    const column = new Float32Array(record.rows);
    readColumn(record, pos, column);
    const viaColumn = grainFromColumn(plan, column);
    expect(Array.from(viaColumn)).toEqual(Array.from(viaRecord));
  });

  it('buildSynthPlan matches createSynthPlan for the same record', () => {
    const params = testParams();
    const record = toneRecord(200, params);
    const a = createSynthPlan(record, 44100);
    const b = buildSynthPlan(params, record.rows, 44100);
    expect(b.fftSize).toBe(a.fftSize);
    expect(b.hop).toBe(a.hop);
    expect(b.bins).toBe(a.bins);
    expect(Array.from(b.window)).toEqual(Array.from(a.window));
    expect(Array.from(b.table.rowA)).toEqual(Array.from(a.table.rowA));
    expect(Array.from(b.table.frac)).toEqual(Array.from(a.table.frac));
    expect(Array.from(b.phase.cos)).toEqual(Array.from(a.phase.cos));
  });
});

describe('CombVoice', () => {
  it('a single active row sustains at that row frequency', () => {
    const params = testParams();
    const rows = params.yRows;
    // High row on purpose: at low rows the linear FFT bins undersample the
    // log grid, so an isolated low row can fall between bins (same as the
    // record path — a real comb column is spatially smooth, never a spike).
    const row = Math.round(rows * 0.78);
    const voice = new CombVoice({ params, playbackSampleRate: SR });
    voice.setColumn(toneColumn(rows, row));
    voice.setRunning(true);

    const blocks = Math.ceil((0.5 * SR) / QUANTUM);
    const samples = render(voice, blocks);

    const offset = Math.floor(samples.length / 2);
    const expected = Math.round(rowFrequency(params, row) / (SR / params.fftSize));
    expect(dominantBin(samples, offset, params.fftSize)).toBe(expected);
  });

  it('a stopped comb sustains: the steady state is periodic with one hop', () => {
    const params = testParams();
    const rows = params.yRows;
    const voice = new CombVoice({ params, playbackSampleRate: SR });
    voice.setColumn(toneColumn(rows, Math.round(rows * 0.78)));
    voice.setRunning(true);

    const samples = render(voice, Math.ceil((1.5 * SR) / QUANTUM));
    // After the column smoother has converged (well inside 1 s), every grain
    // is identical, so the OLA repeats with period hop, bit for bit.
    const from = SR;
    const span = 512;
    for (let i = 0; i < span; i++) {
      expect(samples[from + i]).toBe(samples[from + i + params.hop]);
    }
    expect(peakOf(samples)).toBeGreaterThan(0);
  });

  it('glides between column snapshots without a click', () => {
    const params = testParams();
    const rows = params.yRows;
    const voice = new CombVoice({ params, playbackSampleRate: SR });
    voice.setColumn(toneColumn(rows, Math.round(rows * 0.3)));
    voice.setRunning(true);
    render(voice, Math.ceil((0.3 * SR) / QUANTUM));

    voice.setColumn(toneColumn(rows, Math.round(rows * 0.7)));
    const glide = render(voice, Math.ceil((0.4 * SR) / QUANTUM));

    // No discontinuity: a click would show up as a near full-scale jump
    // between adjacent samples; the smoother keeps deltas far below that.
    let maxDelta = 0;
    for (let i = 1; i < glide.length; i++) {
      maxDelta = Math.max(maxDelta, Math.abs(glide[i] - glide[i - 1]));
    }
    expect(maxDelta).toBeLessThan(0.5);

    // And the glide actually arrives: the tail settles on the new row's tone.
    const offset = glide.length - 2 * params.fftSize;
    const expected = Math.round(
      rowFrequency(params, Math.round(rows * 0.7)) / (SR / params.fftSize),
    );
    expect(Math.abs(dominantBin(glide, offset, params.fftSize) - expected)).toBeLessThanOrEqual(1);
  });

  it('starts and stops with a raised-cosine fade, not a click', () => {
    const params = testParams();
    const rows = params.yRows;
    const voice = new CombVoice({ params, playbackSampleRate: SR });
    voice.setColumn(toneColumn(rows, Math.round(rows * 0.5)));

    expect(render(voice, 2).every((s) => s === 0)).toBe(true);

    voice.setRunning(true);
    const onset = render(voice, 4);
    expect(Math.abs(onset[0])).toBeLessThan(1e-3);
    expect(Math.abs(onset[QUANTUM - 1])).toBeGreaterThan(Math.abs(onset[0]));

    voice.setRunning(false);
    const tail = render(voice, 64);
    expect(Math.abs(tail[0])).toBeGreaterThan(0);
    expect(Math.abs(tail[tail.length - 1])).toBeLessThan(1e-6);
    expect(render(voice, 4).every((s) => s === 0)).toBe(true);
  });

  it('a restart after a stop does not replay stale accumulator samples', () => {
    const params = testParams();
    const rows = params.yRows;
    const voice = new CombVoice({ params, playbackSampleRate: SR });
    voice.setColumn(toneColumn(rows, Math.round(rows * 0.5)));
    voice.setRunning(true);
    render(voice, 20);
    voice.setRunning(false);
    render(voice, 128);
    expect(render(voice, 8).every((s) => s === 0)).toBe(true);

    voice.setRunning(true);
    const again = render(voice, 4);
    expect(Math.abs(again[0])).toBeLessThan(1e-3);
  });

  it('applies the session calibration gain', () => {
    const params = testParams();
    const rows = params.yRows;
    const column = toneColumn(rows, Math.round(rows * 0.5));
    const plain = new CombVoice({ params, playbackSampleRate: SR });
    const quiet = new CombVoice({ params, playbackSampleRate: SR, gain: 0.25 });
    for (const voice of [plain, quiet]) {
      voice.setColumn(column);
      voice.setRunning(true);
    }
    const a = render(plain, 32);
    const b = render(quiet, 32);
    expect(peakOf(a)).toBeGreaterThan(0);
    expect(peakOf(b) / peakOf(a)).toBeCloseTo(0.25, 4);
  });

  it('is deterministic for the same control sequence', () => {
    const params = testParams();
    const rows = params.yRows;
    const run = () => {
      const voice = new CombVoice({ params, playbackSampleRate: SR });
      voice.setColumn(toneColumn(rows, Math.round(rows * 0.5)));
      voice.setRunning(true);
      const first = render(voice, 16);
      voice.setColumn(toneColumn(rows, Math.round(rows * 0.6)));
      const second = render(voice, 16);
      return Array.from(new Float32Array([...first, ...second]));
    };
    expect(run()).toEqual(run());
  });

  it('rejects a wrong-length column and an oversized quantum', () => {
    const params = testParams();
    const voice = new CombVoice({ params, playbackSampleRate: SR });
    expect(() => voice.setColumn(new Float32Array(params.yRows + 1))).toThrow(/length/);
    expect(() => voice.render(new Float32Array(params.fftSize + 1))).toThrow(/quantum/);
  });

  it('reports column energy in telemetry', () => {
    const params = testParams();
    const rows = params.yRows;
    const voice = new CombVoice({ params, playbackSampleRate: SR });
    voice.setColumn(toneColumn(rows, 10));
    expect(voice.telemetry.energy).toBe(0);
    voice.setRunning(true);
    render(voice, 16);
    expect(voice.telemetry.energy).toBeGreaterThan(0);
    expect(voice.telemetry.running).toBe(true);
  });
});

describe('comb calibration', () => {
  it('the probe gain brings a sustained column up to the ceiling', () => {
    const params = testParams();
    const rows = params.yRows;
    const column = toneColumn(rows, Math.round(rows * 0.78));
    const { gain } = calibrateComb(params, column, SR);
    expect(gain).toBeGreaterThan(1);

    const voice = new CombVoice({ params, playbackSampleRate: SR, gain });
    voice.setColumn(column);
    voice.setRunning(true);
    const samples = render(voice, Math.ceil((1.2 * SR) / QUANTUM));
    // The OLA steady state of the very column the probe rendered, so the
    // sustained note lands at the ceiling, not just somewhere near it.
    expect(peakOf(samples)).toBeCloseTo(params.peakCeiling, 2);
  });

  it('a silent column yields unity gain and a foreign gain is passed through', () => {
    const params = testParams();
    expect(calibrateComb(params, new Float32Array(params.yRows), SR).gain).toBe(1);
    expect(CombSession.gainFor(params, null, 0.5, SR)).toBe(0.5);
    expect(CombSession.gainFor(params, toneColumn(params.yRows, 400), null, SR)).toBeGreaterThan(1);
    expect(CombSession.gainFor(params, toneColumn(params.yRows, 400), 0.7, SR)).toBe(0.7);
  });

  it('rejects a column of the wrong length', () => {
    expect(() => calibrateComb(testParams(), new Float32Array(3), SR)).toThrow(/length/);
  });
});

describe('comb output limiting', () => {
  /**
   * Regression for the reported "comb sounds much louder after the clip-plane
   * fix, it clips". The gain is fixed once, from the arming column; dragging
   * from a quiet block onto a dense one used to overshoot full scale by 27 dB.
   * Measured on the real example models' first columns: Lujiazui 0.040,
   * Manhattan 1.000 — a 25x swing from one column to the next.
   */
  it('never exceeds full scale when the comb glides to a much louder column', () => {
    const params = testParams();
    const rows = params.yRows;
    // A broad, low-energy column (many rows quiet) is the realistic "thin"
    // block: it needs a real gain boost, unlike a single tone which already
    // renders near full scale.
    const quiet = new Float32Array(rows);
    for (let r = 0; r < rows; r++) {
      quiet[r] = 0.02;
    }
    const loud = new Float32Array(rows);
    for (let r = 0; r < rows; r++) {
      loud[r] = 0.2 + 0.8 * (r / (rows - 1));
    }

    // Calibrate the gain on the quiet column, exactly as arming does.
    const { gain } = calibrateComb(params, quiet, SR);
    expect(gain).toBeGreaterThan(1);

    const voice = new CombVoice({ params, playbackSampleRate: SR, gain });
    voice.setColumn(quiet);
    voice.setRunning(true);
    render(voice, Math.ceil((0.8 * SR) / QUANTUM));

    // ...then drag onto the dense block without re-arming.
    voice.setColumn(loud);
    const after = render(voice, Math.ceil((1.5 * SR) / QUANTUM));

    expect(peakOf(after)).toBeLessThanOrEqual(1);
    // The limiter must not mute it either: still audibly at the ceiling.
    expect(peakOf(after)).toBeGreaterThan(0.9);
  });

  it('leaves a correctly calibrated column untouched (no knee contact)', () => {
    const params = testParams();
    const column = toneColumn(params.yRows, Math.round(params.yRows * 0.78));
    const { gain } = calibrateComb(params, column, SR);

    const voice = new CombVoice({ params, playbackSampleRate: SR, gain });
    voice.setColumn(column);
    voice.setRunning(true);
    const samples = render(voice, Math.ceil((1.2 * SR) / QUANTUM));
    // Same assertion as the calibration test: the steady state is the ceiling,
    // so the soft knee below it must not have altered the waveform.
    expect(peakOf(samples)).toBeCloseTo(params.peakCeiling, 2);
  });
});
