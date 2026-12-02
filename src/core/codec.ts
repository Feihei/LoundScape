import { assertValidParams, deriveFrames, validateParams, type Params } from './params.ts';
import type { Record } from './record.ts';

const MAGIC = [0x4c, 0x53, 0x52, 0x31]; // "LSR1"
export const LSR_VERSION = 1;

interface LsrHeader {
  version: number;
  rows: number;
  frames: number;
  dtype: 'f32';
  params: Params;
}

/**
 * .lsr v1: "LSR1" magic, u32 LE header length, UTF-8 JSON header, then the
 * Float32 row-major matrix. One-pass parse, no base64, worker-transferable.
 */
export function encodeRecord(record: Record): Uint8Array {
  assertValidParams(record.params);
  if (record.matrix.length !== record.rows * record.frames) {
    throw new Error('record matrix length does not match rows × frames');
  }
  const header: LsrHeader = {
    version: LSR_VERSION,
    rows: record.rows,
    frames: record.frames,
    dtype: 'f32',
    params: record.params,
  };
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(8 + headerBytes.length + record.matrix.length * 4);
  out.set(MAGIC, 0);
  const view = new DataView(out.buffer);
  view.setUint32(4, headerBytes.length, true);
  out.set(headerBytes, 8);
  let offset = 8 + headerBytes.length;
  for (let i = 0; i < record.matrix.length; i++) {
    view.setFloat32(offset, record.matrix[i], true);
    offset += 4;
  }
  return out;
}

export function decodeRecord(data: Uint8Array): Record {
  if (data.length < 8) {
    throw new Error('.lsr too short');
  }
  for (let i = 0; i < MAGIC.length; i++) {
    if (data[i] !== MAGIC[i]) {
      throw new Error('bad .lsr magic');
    }
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const headerLength = view.getUint32(4, true);
  const matrixOffset = 8 + headerLength;
  if (matrixOffset > data.length) {
    throw new Error('.lsr header length exceeds file size');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(data.subarray(8, matrixOffset)));
  } catch {
    throw new Error('.lsr header is not valid JSON');
  }
  const header = parsed as Partial<LsrHeader>;
  if (typeof header !== 'object' || header === null) {
    throw new Error('.lsr header must be an object');
  }
  if (header.version !== LSR_VERSION) {
    throw new Error(`unsupported .lsr version ${String(header.version)}`);
  }
  if (header.dtype !== 'f32') {
    throw new Error(`unsupported .lsr dtype ${String(header.dtype)}`);
  }
  if (!Number.isInteger(header.rows) || !Number.isInteger(header.frames) || header.rows! <= 0 || header.frames! <= 0) {
    throw new Error('.lsr rows/frames must be positive integers');
  }
  if (!header.params || typeof header.params !== 'object') {
    throw new Error('.lsr header is missing params');
  }
  // Records written before aaSamples existed carry no default; fill it so
  // old .lsr files keep loading instead of failing validation.
  const raw = header.params as Omit<Params, 'aaSamples'> & { aaSamples?: number };
  const params: Params = { ...raw, aaSamples: raw.aaSamples ?? 1 };
  const errors = validateParams(params);
  if (errors.length > 0) {
    throw new Error(`.lsr params invalid: ${errors.join('; ')}`);
  }
  if (header.rows !== params.yRows) {
    throw new Error('.lsr rows does not match params.yRows');
  }
  if (header.frames !== deriveFrames(params)) {
    throw new Error('.lsr frames does not match params');
  }

  const matrixBytes = data.length - matrixOffset;
  const expectedBytes = header.rows! * header.frames! * 4;
  if (matrixBytes !== expectedBytes) {
    throw new Error(`.lsr matrix length ${matrixBytes} does not match expected ${expectedBytes}`);
  }

  const matrix = new Float32Array(header.rows! * header.frames!);
  let offset = matrixOffset;
  for (let i = 0; i < matrix.length; i++) {
    matrix[i] = view.getFloat32(offset, true);
    offset += 4;
  }
  return { rows: header.rows!, frames: header.frames!, matrix, params };
}