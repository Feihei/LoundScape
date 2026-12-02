import { deriveFrames, assertValidParams, type Params } from './params.ts';

/** Magnitude spectrogram: log-frequency rows × time frames, row-major. Pure data. */
export interface Record {
  rows: number;
  frames: number;
  /** rows × frames, row-major: index = row * frames + col. Linear magnitude; 0 = silence. */
  matrix: Float32Array;
  params: Params;
}

export function createRecord(params: Params, matrix?: Float32Array): Record {
  assertValidParams(params);
  const rows = params.yRows;
  const frames = deriveFrames(params);
  const size = rows * frames;
  if (matrix && matrix.length !== size) {
    throw new Error(`matrix length ${matrix.length} does not match rows × frames = ${size}`);
  }
  return { rows, frames, matrix: matrix ?? new Float32Array(size), params };
}

/**
 * Column at a fractional position, linearly interpolated between the two
 * nearest frames. `pos` is in [0, frames - 1]; the result is written to `out`.
 */
export function readColumn(
  record: Record,
  pos: number,
  out: Float32Array = new Float32Array(record.rows),
): Float32Array {
  const clamped = pos < 0 ? 0 : pos > record.frames - 1 ? record.frames - 1 : pos;
  const i0 = Math.floor(clamped);
  const frac = clamped - i0;
  const i1 = i0 + 1 < record.frames ? i0 + 1 : i0;
  const { rows, frames, matrix } = record;
  for (let r = 0; r < rows; r++) {
    const a = matrix[r * frames + i0];
    const b = matrix[r * frames + i1];
    out[r] = a + (b - a) * frac;
  }
  return out;
}