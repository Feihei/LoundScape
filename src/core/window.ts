const cache = new Map<number, Float32Array>();

/**
 * Hann window matching numpy.hanning: 0.5 − 0.5·cos(2πn/(N−1)).
 * The N−1 denominator (not N) keeps the endpoints at exactly zero.
 */
export function hannWindow(n: number): Float32Array {
  const cached = cache.get(n);
  if (cached) {
    return cached;
  }
  if (!Number.isInteger(n) || n < 2) {
    throw new Error('hannWindow expects n >= 2');
  }
  const w = new Float32Array(n);
  const denom = n - 1;
  for (let i = 0; i < n; i++) {
    w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / denom);
  }
  cache.set(n, w);
  return w;
}