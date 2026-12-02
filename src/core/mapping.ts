import type { Params } from './params.ts';

/**
 * Per-bin mapping from linear FFT bins back to log-frequency record rows.
 * Built per (params, playback sample rate): records are portable across rates.
 */
export interface RowToBinTable {
  bins: number;
  /** Row below; -1 marks a bin outside [freqMin, effective freqMax]. */
  rowA: Int32Array;
  rowB: Int32Array;
  frac: Float64Array;
  effectiveFreqMax: number;
}

/** Frequency of a row on the log grid, endpoints inclusive. */
export function rowFrequency(params: Params, row: number): number {
  const nyquist = params.sampleRate / 2;
  const fMax = params.freqMax === null ? nyquist : Math.min(params.freqMax, nyquist);
  const ratio = fMax / params.freqMin;
  return params.freqMin * Math.pow(ratio, row / (params.yRows - 1));
}

export function buildRowTable(params: Params, sampleRate = params.sampleRate): RowToBinTable {
  const bins = params.fftSize / 2 + 1;
  const nyquist = sampleRate / 2;
  const fMax = params.freqMax === null ? nyquist : Math.min(params.freqMax, nyquist);
  const fMin = params.freqMin;
  const lnMin = Math.log(fMin);
  const lnSpan = Math.log(fMax) - lnMin;
  const lastRow = params.yRows - 1;

  const rowA = new Int32Array(bins);
  const rowB = new Int32Array(bins);
  const frac = new Float64Array(bins);
  const binHz = sampleRate / params.fftSize;

  for (let k = 0; k < bins; k++) {
    const f = k * binHz;
    if (lnSpan <= 0 || f < fMin || f > fMax) {
      rowA[k] = -1;
      rowB[k] = -1;
      continue;
    }
    const u = ((Math.log(f) - lnMin) / lnSpan) * lastRow;
    const i0 = Math.min(Math.floor(u), lastRow);
    const i1 = Math.min(i0 + 1, lastRow);
    rowA[k] = i0;
    rowB[k] = i1;
    frac[k] = u - i0;
  }
  return { bins, rowA, rowB, frac, effectiveFreqMax: fMax };
}

export function resampleRows(
  column: Float32Array,
  table: RowToBinTable,
  out: Float32Array = new Float32Array(table.bins),
): Float32Array {
  const { bins, rowA, rowB, frac } = table;
  for (let k = 0; k < bins; k++) {
    const a = rowA[k];
    if (a < 0) {
      out[k] = 0;
    } else {
      const va = column[a];
      const vb = column[rowB[k]];
      out[k] = va + (vb - va) * frac[k];
    }
  }
  return out;
}

export function dbToMagnitude(db: number): number {
  return Math.pow(10, db / 20);
}

/** Scan boundary: normalized height → linear magnitude (top of bbox = 0 dBFS). */
export function heightToMagnitude(yNorm: number, dynRangeDb: number): number {
  return dbToMagnitude(-dynRangeDb + yNorm * dynRangeDb);
}