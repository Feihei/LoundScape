/**
 * Frozen scan parameters. Everything needed to interpret a Record.
 * `sampleRate` always comes from the AudioContext at scan time — never hard-coded.
 */
export interface Params {
  sampleRate: number;
  durationS: number;
  fftSize: number;
  hop: number;
  freqMin: number;
  /** null means "the Nyquist of the rate in use"; clamped again at playback. */
  freqMax: number | null;
  yRows: number;
  dynRangeDb: number;
  /** Subsample rays per cell edge for steep-wall anti-aliasing; 1 = one ray per cell. */
  aaSamples: number;
  seed: number;
  peakNormalize: boolean;
  peakCeiling: number;
}

export type ParamsInit = Partial<Omit<Params, 'sampleRate'>> & { sampleRate: number };

const DEFAULTS: Omit<Params, 'sampleRate'> = {
  durationS: 8,
  fftSize: 2048,
  hop: 512,
  freqMin: 20,
  freqMax: null,
  yRows: 512,
  dynRangeDb: 80,
  aaSamples: 1,
  seed: 1234,
  peakNormalize: true,
  peakCeiling: 0.9,
};

export function makeParams(init: ParamsInit): Params {
  return { ...DEFAULTS, ...init };
}

/** One 1× traversal spans `durationS` seconds at any sample rate. */
export function deriveFrames(params: Params, sampleRate = params.sampleRate): number {
  return Math.ceil((params.durationS * sampleRate) / params.hop);
}

export function deriveBins(params: Params): number {
  return params.fftSize / 2 + 1;
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n >= 2 && (n & (n - 1)) === 0;
}

export function validateParams(params: Params): string[] {
  const errors: string[] = [];
  const finite = (v: number) => Number.isFinite(v);

  if (!finite(params.sampleRate) || params.sampleRate <= 0) {
    errors.push('sampleRate must be a positive number');
  }
  if (!finite(params.durationS) || params.durationS <= 0) {
    errors.push('durationS must be a positive number');
  }
  if (!isPowerOfTwo(params.fftSize)) {
    errors.push('fftSize must be a power of two (>= 2)');
  }
  if (!Number.isInteger(params.hop) || params.hop <= 0 || params.hop > params.fftSize) {
    errors.push('hop must be an integer in (0, fftSize]');
  }
  if (!finite(params.freqMin) || params.freqMin <= 0) {
    errors.push('freqMin must be a positive number');
  }
  if (finite(params.sampleRate) && params.sampleRate > 0 && params.freqMin >= params.sampleRate / 2) {
    errors.push('freqMin must be below Nyquist');
  }
  if (params.freqMax !== null) {
    if (!finite(params.freqMax) || params.freqMax <= params.freqMin) {
      errors.push('freqMax must be null or greater than freqMin');
    }
  }
  if (!Number.isInteger(params.yRows) || params.yRows < 2) {
    errors.push('yRows must be an integer >= 2');
  }
  if (!finite(params.dynRangeDb) || params.dynRangeDb <= 0) {
    errors.push('dynRangeDb must be a positive number');
  }
  // 4 caps the ray cost at ×16 per cell — beyond that a scan is too slow
  // to be worth the smoothing.
  if (!Number.isInteger(params.aaSamples) || params.aaSamples < 1 || params.aaSamples > 4) {
    errors.push('aaSamples must be an integer in 1..4');
  }
  if (!Number.isInteger(params.seed)) {
    errors.push('seed must be an integer');
  }
  if (!finite(params.peakCeiling) || params.peakCeiling <= 0 || params.peakCeiling > 1) {
    errors.push('peakCeiling must be in (0, 1]');
  }
  return errors;
}

export function assertValidParams(params: Params): void {
  const errors = validateParams(params);
  if (errors.length > 0) {
    throw new Error(`invalid Params: ${errors.join('; ')}`);
  }
}