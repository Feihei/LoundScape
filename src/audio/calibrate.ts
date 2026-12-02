import { constantVelocity, renderRecord, type Params, type Record } from '../core/index.ts';

/**
 * Loudness calibration: render raw, find the peak, and scale to the ceiling.
 * Pure function of the samples so the same numbers drive playback, the panel
 * readout and the exported WAV.
 */
export interface Calibration {
  /** Peak of the raw render, linear. 0 for silence. */
  peak: number;
  /** Gain applied to reach the ceiling. 1 when there is nothing to normalize. */
  gain: number;
  ceiling: number;
}

export function measurePeak(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) {
      peak = a;
    }
  }
  return peak;
}

export function computeCalibration(peak: number, ceiling = 0.9): Calibration {
  const safeCeiling = ceiling > 0 && ceiling <= 1 ? ceiling : 0.9;
  const gain = peak > 0 && Number.isFinite(peak) ? safeCeiling / peak : 1;
  return { peak, gain, ceiling: safeCeiling };
}

/** Returns a calibrated copy; the input stays untouched for comparison/QA. */
export function applyCalibration(samples: Float32Array, calibration: Calibration): Float32Array {
  const out = new Float32Array(samples.length);
  const gain = calibration.gain;
  for (let i = 0; i < samples.length; i++) {
    out[i] = samples[i] * gain;
  }
  return out;
}

export function gainToDb(gain: number): number {
  return gain > 0 ? 20 * Math.log10(gain) : -Infinity;
}

/**
 * Comb-mode loudness calibration (spec §6.1): with no record to probe, one
 * short render of sustained grains from the first comb column fixes the
 * gain — same philosophy as the record calibration, one gain per load.
 */
export function calibrateComb(params: Params, column: Float32Array, sampleRate: number): Calibration {
  if (column.length !== params.yRows) {
    throw new Error(`calibrateComb: column length ${column.length} does not match yRows ${params.yRows}`);
  }
  // A one-frame record whose only column is the comb's current reading; the
  // render walks no playhead (velocity 0), so every grain sees that column.
  const probeRecord: Record = { rows: params.yRows, frames: 1, matrix: column, params };
  const raw = renderRecord(probeRecord, constantVelocity(0), {
    sampleRate,
    nOut: COMB_PROBE_GRAINS,
    peakNormalize: false,
  });
  // A sustained note never ends, so calibrate on the *steady state*: the
  // render's ramp-in and its truncation tail have different peak structure
  // than the periodic overlap-add the voice actually sustains (the tail loses
  // overlap terms, which with a random-phase spectrum can peak higher).
  const overlap = params.fftSize / params.hop;
  const steady = raw.subarray(params.fftSize, (COMB_PROBE_GRAINS - overlap) * params.hop);
  return computeCalibration(measurePeak(steady), params.peakCeiling);
}

/** Probe length: ramp-in + a long periodic steady span, minus the tail. */
const COMB_PROBE_GRAINS = 68;
