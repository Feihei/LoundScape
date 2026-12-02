import { createSharedPhase, irfft, type SharedPhase } from './fft.ts';
import { hannWindow } from './window.ts';
import { deriveBins, deriveFrames, type Params } from './params.ts';
import type { Record } from './record.ts';
import { readColumn } from './record.ts';
import { buildRowTable, resampleRows, type RowToBinTable } from './mapping.ts';
import { sampleEnvelope, type VelocityEnvelope } from './envelope.ts';

export const MAX_VELOCITY = 8;

export interface SynthPlan {
  fftSize: number;
  hop: number;
  bins: number;
  window: Float32Array;
  phase: SharedPhase;
  table: RowToBinTable;
  column: Float32Array;
  magnitudes: Float32Array;
  spectrumRe: Float64Array;
  spectrumIm: Float64Array;
  scratchRe: Float64Array;
  scratchIm: Float64Array;
  grain: Float32Array;
}

/**
 * Precomputed per (record, playback rate) state; shared by offline and realtime.
 * `rows` is the column length the plan reads — the record's `rows`, or a comb's.
 */
export function buildSynthPlan(params: Params, rows: number, playbackSampleRate: number): SynthPlan {
  const bins = deriveBins(params);
  return {
    fftSize: params.fftSize,
    hop: params.hop,
    bins,
    window: hannWindow(params.fftSize),
    phase: createSharedPhase(bins, params.seed),
    table: buildRowTable(params, playbackSampleRate),
    column: new Float32Array(rows),
    magnitudes: new Float32Array(bins),
    spectrumRe: new Float64Array(bins),
    spectrumIm: new Float64Array(bins),
    scratchRe: new Float64Array(params.fftSize),
    scratchIm: new Float64Array(params.fftSize),
    grain: new Float32Array(params.fftSize),
  };
}

export function createSynthPlan(record: Record, playbackSampleRate = record.params.sampleRate): SynthPlan {
  return buildSynthPlan(record.params, record.rows, playbackSampleRate);
}

/**
 * The whole synthesis kernel from an explicit magnitude column: resample rows
 * → linear bins, apply the shared phase, irfft, Hann. `synthesizeGrain` is
 * `readColumn` + this; the comb voice (spec §6.1) feeds live-sampled columns
 * straight in, so record playback and the comb can never fork the DSP.
 * Returns a buffer valid until the next call on `plan`.
 */
export function grainFromColumn(plan: SynthPlan, column: Float32Array): Float32Array {
  resampleRows(column, plan.table, plan.magnitudes);
  const { bins, phase, spectrumRe, spectrumIm, grain, window, fftSize } = plan;
  for (let k = 0; k < bins; k++) {
    const m = plan.magnitudes[k];
    spectrumRe[k] = m * phase.cos[k];
    spectrumIm[k] = m * phase.sin[k];
  }
  irfft(spectrumRe, spectrumIm, fftSize, grain, plan.scratchRe, plan.scratchIm);
  for (let n = 0; n < fftSize; n++) {
    grain[n] *= window[n];
  }
  return grain;
}

/**
 * One grain: read a column, then the kernel above. Returns a buffer valid
 * until the next call on `plan`.
 */
export function synthesizeGrain(plan: SynthPlan, record: Record, pos: number): Float32Array {
  readColumn(record, pos, plan.column);
  return grainFromColumn(plan, plan.column);
}

/**
 * Playhead position at each grain start. Advance is per grain:
 * Δp = hop / (sampleRate · durationS) · v, so a 1× pass lasts durationS.
 */
export function playheadPositions(
  params: Params,
  envelope: VelocityEnvelope,
  nOut: number,
  sampleRate = params.sampleRate,
  startPosition = 0,
): Float64Array {
  if (nOut <= 0) {
    return new Float64Array(0);
  }
  const positions = new Float64Array(nOut);
  const dpPerGrain = params.hop / (sampleRate * params.durationS);
  let p = startPosition;
  for (let i = 0; i < nOut; i++) {
    positions[i] = p;
    const v = sampleEnvelope(envelope, (i * params.hop) / sampleRate, i);
    const clamped = v > MAX_VELOCITY ? MAX_VELOCITY : v < -MAX_VELOCITY ? -MAX_VELOCITY : v;
    p += dpPerGrain * clamped;
  }
  return positions;
}

export interface RenderOptions {
  /** Playback rate; defaults to the record's frozen rate. */
  sampleRate?: number;
  /** Output grains; defaults to one 1× traversal. */
  nOut?: number;
  startPosition?: number;
  peakNormalize?: boolean;
  peakCeiling?: number;
}

/**
 * Offline reference render: every grain for the given envelope, overlap-added
 * in Float64. Output length is (nOut − 1)·hop + fftSize.
 */
export function renderRecord(record: Record, envelope: VelocityEnvelope, options: RenderOptions = {}): Float32Array {
  const params = record.params;
  const sampleRate = options.sampleRate ?? params.sampleRate;
  const nOut = options.nOut ?? deriveFrames(params, sampleRate);
  if (nOut <= 0) {
    return new Float32Array(0);
  }
  const plan = createSynthPlan(record, sampleRate);
  const outLength = (nOut - 1) * params.hop + params.fftSize;
  const accumulator = new Float64Array(outLength);
  const positions = playheadPositions(params, envelope, nOut, sampleRate, options.startPosition ?? 0);

  for (let i = 0; i < nOut; i++) {
    const p = positions[i];
    if (p < 0 || p > 1) {
      continue;
    }
    const grain = synthesizeGrain(plan, record, p * (record.frames - 1));
    const offset = i * params.hop;
    for (let n = 0; n < params.fftSize; n++) {
      accumulator[offset + n] += grain[n];
    }
  }

  let peak = 0;
  for (let i = 0; i < outLength; i++) {
    const a = Math.abs(accumulator[i]);
    if (a > peak) {
      peak = a;
    }
  }
  const normalize = options.peakNormalize ?? params.peakNormalize;
  const ceiling = options.peakCeiling ?? params.peakCeiling;
  const gain = normalize && peak > 0 ? ceiling / peak : 1;

  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    out[i] = accumulator[i] * gain;
  }
  return out;
}