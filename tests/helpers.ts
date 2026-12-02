import {
  createRecord,
  fft,
  hannWindow,
  makeParams,
  rowFrequency,
  type Params,
  type Record,
} from '../src/core/index.ts';

export const SR = 48000;

export function testParams(overrides: Partial<Omit<Params, 'sampleRate'>> = {}): Params {
  return makeParams({ sampleRate: SR, ...overrides });
}

/** A record whose every column has a single active row. */
export function toneRecord(row: number, params: Params = testParams()): Record {
  const record = createRecord(params);
  if (row < 0 || row >= record.rows) {
    throw new Error('row out of range');
  }
  for (let f = 0; f < record.frames; f++) {
    record.matrix[row * record.frames + f] = 1;
  }
  return record;
}

export function expectedBinForRow(params: Params, row: number, sampleRate = params.sampleRate): number {
  const sampleRateParams = { ...params, sampleRate };
  return Math.round(rowFrequency(sampleRateParams, row) / (sampleRate / params.fftSize));
}

/** Dominant non-DC bin of a Hann-windowed slice, via the forward FFT. */
export function dominantBin(samples: Float32Array, offset: number, fftSize: number): number {
  const window = hannWindow(fftSize);
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    re[i] = samples[offset + i] * window[i];
  }
  fft(re, im, false);
  let best = 0;
  let bestPower = -1;
  for (let k = 1; k < fftSize / 2; k++) {
    const power = re[k] * re[k] + im[k] * im[k];
    if (power > bestPower) {
      bestPower = power;
      best = k;
    }
  }
  return best;
}

export function rms(samples: Float32Array, offset: number, length: number): number {
  let sum = 0;
  for (let i = 0; i < length; i++) {
    const s = samples[offset + i];
    sum += s * s;
  }
  return Math.sqrt(sum / length);
}