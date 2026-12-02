import { describe, expect, it } from 'vitest';
import { createRecord, decodeRecord, encodeRecord, LSR_VERSION } from '../src/core/index.ts';
import { testParams } from './helpers.ts';

function sampleRecord() {
  const params = testParams({ freqMax: 12000 });
  const record = createRecord(params);
  for (let i = 0; i < record.matrix.length; i++) {
    record.matrix[i] = (i % 97) * 0.01 + 0.001;
  }
  return record;
}

describe('.lsr codec', () => {
  it('round-trips params and matrix exactly', () => {
    const record = sampleRecord();
    const bytes = encodeRecord(record);
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe('LSR1');
    const back = decodeRecord(bytes);
    expect(back.rows).toBe(record.rows);
    expect(back.frames).toBe(record.frames);
    expect(back.params).toStrictEqual(record.params);
    expect(back.matrix).toStrictEqual(record.matrix);
  });

  it('writes a versioned JSON header', () => {
    const bytes = encodeRecord(sampleRecord());
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headerLength = view.getUint32(4, true);
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength)));
    expect(header.version).toBe(LSR_VERSION);
    expect(header.dtype).toBe('f32');
    expect(header.params.freqMax).toBe(12000);
    expect(bytes.length).toBe(8 + headerLength + header.rows * header.frames * 4);
  });

  it('rejects a bad magic', () => {
    const bytes = encodeRecord(sampleRecord());
    bytes[0] = 0x58;
    expect(() => decodeRecord(bytes)).toThrow(/magic/);
  });

  it('rejects an unsupported version', () => {
    const bytes = encodeRecord(sampleRecord());
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headerLength = view.getUint32(4, true);
    const header = new TextDecoder().decode(bytes.subarray(8, 8 + headerLength));
    const marker = '"version":';
    const index = header.indexOf(marker);
    expect(index).toBeGreaterThanOrEqual(0);
    bytes[8 + index + marker.length] = '2'.charCodeAt(0);
    expect(() => decodeRecord(bytes)).toThrow(/version/);
  });

  it('loads a legacy header written before aaSamples', () => {
    const bytes = encodeRecord(sampleRecord());
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headerLength = view.getUint32(4, true);
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength)));
    delete header.params.aaSamples;
    const headerBytes = new TextEncoder().encode(JSON.stringify(header));
    const rebuilt = new Uint8Array(8 + headerBytes.length + (bytes.length - 8 - headerLength));
    rebuilt.set(bytes.subarray(0, 4), 0);
    new DataView(rebuilt.buffer).setUint32(4, headerBytes.length, true);
    rebuilt.set(headerBytes, 8);
    rebuilt.set(bytes.subarray(8 + headerLength), 8 + headerBytes.length);
    const back = decodeRecord(rebuilt);
    expect(back.params.aaSamples).toBe(1);
  });

  it('rejects truncated or oversized data', () => {
    const bytes = encodeRecord(sampleRecord());
    expect(() => decodeRecord(bytes.slice(0, bytes.length - 4))).toThrow(/matrix length/);
    expect(() => decodeRecord(bytes.slice(0, 20))).toThrow();
    const copy = bytes.slice();
    new DataView(copy.buffer, copy.byteOffset, copy.byteLength).setUint32(4, copy.length + 100, true);
    expect(() => decodeRecord(copy)).toThrow(/header length/);
  });
});