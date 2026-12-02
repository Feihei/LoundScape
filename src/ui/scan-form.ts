import { deriveFrames, validateParams, type Params } from '../core/index.ts';

/**
 * Hard ceiling on the record matrix (rows × frames × 4 bytes). Beyond this the
 * grid costs more memory than a tab should spend on one matrix — and scan time
 * and the BVH probe grid grow with it. Raise knowingly, not casually.
 */
export const MAX_RECORD_BYTES = 256 * 1024 * 1024;

export interface ScanFormValues {
  yRows: number;
  durationS: number;
  freqMin: number;
  freqMax: number | null;
  dynRangeDb: number;
  /** Subsample rays per cell edge (steep-wall anti-aliasing). */
  aaSamples: number;
}

/** Parses the scan panel into Params; returns the first user-facing problem. */
export function buildScanParams(form: ScanFormValues, sampleRate: number): { params?: Params; error?: string } {
  const freqMax = form.freqMax !== null && Number.isFinite(form.freqMax) ? form.freqMax : null;
  const params: Params = {
    sampleRate,
    durationS: form.durationS,
    fftSize: 2048,
    hop: 512,
    freqMin: form.freqMin,
    freqMax,
    yRows: form.yRows,
    dynRangeDb: form.dynRangeDb,
    aaSamples: form.aaSamples,
    seed: 1234,
    peakNormalize: true,
    peakCeiling: 0.9,
  };
  const errors = validateParams(params);
  if (errors.length > 0) {
    return { error: errors[0] };
  }
  const nyquist = sampleRate / 2;
  if (freqMax !== null && freqMax > nyquist) {
    return { error: `freq max is above the ${Math.round(nyquist)} Hz nyquist of this device` };
  }
  const frames = deriveFrames(params);
  if (frames < 2) {
    return { error: 'duration is too short for the current grid — increase it' };
  }
  const matrixBytes = frames * params.yRows * 4;
  if (matrixBytes > MAX_RECORD_BYTES) {
    return {
      error: `grid is too large (${(matrixBytes / 1048576).toFixed(0)} MB matrix, cap ${(MAX_RECORD_BYTES / 1048576).toFixed(0)} MB) — fewer rows or a shorter duration`,
    };
  }
  return { params };
}

/** Estimation shown before a scan so the user knows what the grid costs. */
export function estimateGrid(
  rows: number,
  frames: number,
  aaSamples = 1,
): { rays: number; matrixBytes: number } {
  // Anti-aliasing multiplies rays per cell by aa²; the matrix is unchanged.
  return { rays: rows * frames * aaSamples * aaSamples, matrixBytes: rows * frames * 4 };
}
