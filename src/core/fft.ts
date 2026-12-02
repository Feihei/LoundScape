import { mulberry32 } from './random.ts';

interface FftTables {
  rev: Uint32Array;
  cos: Float64Array;
  sin: Float64Array;
}

const tableCache = new Map<number, FftTables>();

function tablesFor(n: number): FftTables {
  const cached = tableCache.get(n);
  if (cached) {
    return cached;
  }
  const bits = Math.round(Math.log2(n));
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) {
      r |= ((i >>> b) & 1) << (bits - 1 - b);
    }
    rev[i] = r;
  }
  const half = n >> 1;
  const cos = new Float64Array(half);
  const sin = new Float64Array(half);
  for (let i = 0; i < half; i++) {
    const angle = (2 * Math.PI * i) / n;
    cos[i] = Math.cos(angle);
    sin[i] = Math.sin(angle);
  }
  const tables = { rev, cos, sin };
  tableCache.set(n, tables);
  return tables;
}

export function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n >= 2 && (n & (n - 1)) === 0;
}

/**
 * In-place iterative radix-2 Cooley-Tukey FFT. `inverse` uses the positive
 * twiddle sign and 1/n scaling. Length must be a power of two.
 */
export function fft(re: Float64Array, im: Float64Array, inverse = false): void {
  const n = re.length;
  if (im.length !== n || !isPowerOfTwo(n)) {
    throw new Error('fft expects equal-length power-of-two arrays');
  }
  const { rev, cos, sin } = tablesFor(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const halfSize = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < halfSize; k++) {
        const tw = k * step;
        const wr = cos[tw];
        const wi = inverse ? sin[tw] : -sin[tw];
        const a = start + k;
        const b = a + halfSize;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

/**
 * Real inverse FFT from a half-spectrum (bins 0..n/2). Mirrors conjugates
 * internally, so callers only supply non-negative frequencies.
 */
export function irfft(
  halfRe: Float64Array,
  halfIm: Float64Array,
  n: number,
  out: Float32Array = new Float32Array(n),
  scratchRe?: Float64Array,
  scratchIm?: Float64Array,
): Float32Array {
  if (!isPowerOfTwo(n) || halfRe.length !== n / 2 + 1 || halfIm.length !== n / 2 + 1) {
    throw new Error('irfft expects n power of two and n/2 + 1 bins');
  }
  const re = scratchRe ?? new Float64Array(n);
  const im = scratchIm ?? new Float64Array(n);
  const half = n >> 1;
  re.fill(0);
  im.fill(0);
  for (let k = 0; k <= half; k++) {
    re[k] = halfRe[k];
    im[k] = halfIm[k];
  }
  for (let k = 1; k < half; k++) {
    re[n - k] = halfRe[k];
    im[n - k] = -halfIm[k];
  }
  fft(re, im, true);
  for (let i = 0; i < n; i++) {
    out[i] = re[i];
  }
  return out;
}

export interface SharedPhase {
  cos: Float64Array;
  sin: Float64Array;
}

/**
 * One seeded phase vector per record load, reused by every grain.
 * Per-grain random phase would decorrelate overlap-add and smear tones into noise.
 */
export function createSharedPhase(bins: number, seed: number): SharedPhase {
  const rand = mulberry32(seed);
  const cos = new Float64Array(bins);
  const sin = new Float64Array(bins);
  for (let k = 0; k < bins; k++) {
    const phi = 2 * Math.PI * rand();
    cos[k] = Math.cos(phi);
    sin[k] = Math.sin(phi);
  }
  // DC and Nyquist must stay real for a Hermitian spectrum.
  sin[0] = 0;
  if (bins > 1) {
    sin[bins - 1] = 0;
  }
  return { cos, sin };
}