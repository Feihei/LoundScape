import { describe, expect, it } from 'vitest';
import { fft, irfft, mulberry32 } from '../src/core/index.ts';

function randomSignal(n: number, seed = 7): { re: Float64Array; im: Float64Array } {
  const rand = mulberry32(seed);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    re[i] = rand() * 2 - 1;
    im[i] = rand() * 2 - 1;
  }
  return { re, im };
}

function naiveIrfft(halfRe: Float64Array, halfIm: Float64Array): Float64Array {
  const n = (halfRe.length - 1) * 2;
  const fullRe = new Float64Array(n);
  const fullIm = new Float64Array(n);
  for (let k = 0; k < halfRe.length; k++) {
    fullRe[k] = halfRe[k];
    fullIm[k] = halfIm[k];
  }
  for (let k = 1; k < n / 2; k++) {
    fullRe[n - k] = halfRe[k];
    fullIm[n - k] = -halfIm[k];
  }
  const out = new Float64Array(n);
  for (let t = 0; t < n; t++) {
    let sum = 0;
    for (let k = 0; k < n; k++) {
      const angle = (2 * Math.PI * k * t) / n;
      sum += fullRe[k] * Math.cos(angle) - fullIm[k] * Math.sin(angle);
    }
    out[t] = sum / n;
  }
  return out;
}

describe('fft', () => {
  it('round-trips forward then inverse', () => {
    const { re, im } = randomSignal(64);
    const expectRe = re.slice();
    const expectIm = im.slice();
    fft(re, im, false);
    fft(re, im, true);
    for (let i = 0; i < re.length; i++) {
      expect(re[i]).toBeCloseTo(expectRe[i], 10);
      expect(im[i]).toBeCloseTo(expectIm[i], 10);
    }
  });

  it('matches a naive inverse DFT for a Hermitian spectrum', () => {
    const n = 32;
    const rand = mulberry32(99);
    const halfRe = new Float64Array(n / 2 + 1);
    const halfIm = new Float64Array(n / 2 + 1);
    for (let k = 0; k <= n / 2; k++) {
      halfRe[k] = rand() * 2 - 1;
      halfIm[k] = rand() * 2 - 1;
    }
    halfIm[0] = 0;
    halfIm[n / 2] = 0;

    const out = irfft(halfRe, halfIm, n);
    const reference = naiveIrfft(halfRe, halfIm);
    for (let i = 0; i < n; i++) {
      expect(out[i]).toBeCloseTo(reference[i], 6);
    }
  });

  it('turns a unit DC bin into a constant', () => {
    const n = 16;
    const halfRe = new Float64Array(n / 2 + 1);
    const halfIm = new Float64Array(n / 2 + 1);
    halfRe[0] = 1;
    const out = irfft(halfRe, halfIm, n);
    for (let i = 0; i < n; i++) {
      expect(out[i]).toBeCloseTo(1 / n, 6);
    }
  });

  it('rejects non-power-of-two sizes', () => {
    expect(() => fft(new Float64Array(12), new Float64Array(12), false)).toThrow();
    expect(() => irfft(new Float64Array(4), new Float64Array(4), 6)).toThrow();
  });
});