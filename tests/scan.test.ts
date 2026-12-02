import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group } from 'three';
import { heightToMagnitude } from '../src/core/index.ts';
import { extractWorldGeometry } from '../src/scan/geometry.ts';
import { scanGeometry } from '../src/scan/scanner.ts';
import { heightfield, meshOf, scanObject, scanParams } from './scan-helpers.ts';

function peakCell(matrix: Float32Array, frames: number) {
  let best = 0;
  let value = -1;
  for (let i = 0; i < matrix.length; i++) {
    if (matrix[i] > value) {
      value = matrix[i];
      best = i;
    }
  }
  return { row: Math.floor(best / frames), col: best % frames, value };
}

function argmaxRow(matrix: Float32Array, rows: number, frames: number, col: number): number {
  let bestRow = 0;
  let value = -1;
  for (let row = 0; row < rows; row++) {
    const v = matrix[row * frames + col];
    if (v > value) {
      value = v;
      bestRow = row;
    }
  }
  return bestRow;
}

describe('BVH ray grid scan', () => {
  it('scans a flat box to a uniform matrix', () => {
    const params = scanParams(8, 8);
    const record = scanObject(meshOf(new BoxGeometry(2, 1, 2)), params);
    expect(record.rows).toBe(8);
    expect(record.frames).toBe(8);
    for (const value of record.matrix) {
      expect(value).toBeCloseTo(1, 5);
    }
  });

  it('keeps the topmost surface where boxes stack', () => {
    const params = scanParams(4, 4);
    const group = new Group();
    const lower = meshOf(new BoxGeometry(2, 1, 2));
    lower.position.y = 0.5;
    const upper = meshOf(new BoxGeometry(1, 1, 1));
    upper.position.y = 1.5;
    group.add(lower, upper);

    const record = scanObject(group, params);
    const frames = record.frames;
    const top = heightToMagnitude(1, params.dynRangeDb);
    const base = heightToMagnitude(0.5, params.dynRangeDb);
    expect(top).toBeCloseTo(1, 9);
    expect(base).toBeCloseTo(0.01, 9);
    expect(record.matrix[1 * frames + 1]).toBeCloseTo(top, 5);
    expect(record.matrix[2 * frames + 2]).toBeCloseTo(top, 5);
    expect(record.matrix[0 * frames + 0]).toBeCloseTo(base, 5);
    expect(record.matrix[3 * frames + 3]).toBeCloseTo(base, 5);
  });

  it('scans a plateau + ridge + blob heightfield', () => {
    const params = scanParams(32, 32);
    const geometry = heightfield(
      3,
      24,
      (x, z) =>
        0.2 +
        0.5 * Math.exp(-((z / 0.35) ** 2)) +
        0.8 * Math.exp(-(((x - 0.6) ** 2 + (z - 0.6) ** 2) / 0.05)),
    );
    const record = scanObject(meshOf(geometry), params);
    expect(record.matrix.every((v) => Number.isFinite(v) && v > 0)).toBe(true);

    const peak = peakCell(record.matrix, record.frames);
    const expectedCol = Math.round(((0.6 + 1.5) / 3) * 31);
    expect(Math.abs(peak.col - expectedCol)).toBeLessThanOrEqual(2);
    expect(Math.abs(peak.row - expectedCol)).toBeLessThanOrEqual(2);

    const ridgeRow = argmaxRow(record.matrix, record.rows, record.frames, 4);
    expect(Math.abs(ridgeRow - 15.5)).toBeLessThanOrEqual(2);
  });

  it('leaves holes as silence', () => {
    const params = scanParams(9, 9);
    const geometry = heightfield(
      2,
      4,
      (x) => 1 + 0.1 * x,
      (ix, iz) => (ix === 1 || ix === 2) && (iz === 1 || iz === 2),
    );
    const record = scanObject(meshOf(geometry), params);
    expect(record.matrix[4 * record.frames + 4]).toBe(0);
    expect(record.matrix[1 * record.frames + 1]).toBeGreaterThan(0);
  });

  it('merges multiple objects with their own heights', () => {
    const params = scanParams(8, 3);
    const group = new Group();
    const left = meshOf(new BoxGeometry(1, 1, 1));
    left.position.set(-1.5, 0.5, 0);
    const right = meshOf(new BoxGeometry(1, 2, 1));
    right.position.set(1.5, 1, 0);
    group.add(left, right);

    const record = scanObject(group, params);
    const frames = record.frames;
    const row = 1;
    expect(record.matrix[row * frames + 1]).toBeCloseTo(heightToMagnitude(0.5, params.dynRangeDb), 5);
    expect(record.matrix[row * frames + 6]).toBeCloseTo(1, 5);
    expect(record.matrix[row * frames + 3]).toBe(0);
    expect(record.matrix[row * frames + 4]).toBe(0);
  });

  it('rejects degenerate extents', () => {
    const params = scanParams(4, 4);
    const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);
    const flat = new Float32Array([-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1]);
    expect(() => scanGeometry(flat, indices, params)).toThrow(/vertical/);
    const line = new Float32Array([0, 0, -1, 0, 1, -1, 0, 1, 1, 0, 0, 1]);
    expect(() => scanGeometry(line, indices, params)).toThrow(/footprint/);
  });

  it('reports progress every 16 columns and cancels between batches', () => {
    const params = scanParams(32, 8);
    const { positions, indices } = extractWorldGeometry(meshOf(heightfield(2, 4, (x) => 0.5 + 0.01 * x)));

    const progress: number[] = [];
    const record = scanGeometry(positions, indices, params, {
      onProgress: (done) => progress.push(done),
    });
    expect(record).not.toBeNull();
    expect(progress).toEqual([16, 32]);

    let cancel = false;
    const cancelledProgress: number[] = [];
    const cancelled = scanGeometry(positions, indices, params, {
      onProgress: (done) => {
        cancelledProgress.push(done);
        cancel = true;
      },
      shouldCancel: () => cancel,
    });
    expect(cancelled).toBeNull();
    expect(cancelledProgress).toEqual([16]);
  });

  it('is deterministic across scans', () => {
    const params = scanParams(16, 8);
    const { positions, indices } = extractWorldGeometry(
      meshOf(heightfield(2, 4, (x, z) => 0.5 + 0.1 * Math.cos(x) + 0.05 * z)),
    );
    const a = scanGeometry(positions, indices, params);
    const b = scanGeometry(positions, indices, params);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a!.matrix).toStrictEqual(b!.matrix);
  });
});

describe('steep-wall anti-aliasing (aaSamples)', () => {
  // Two plateaus of different height meeting at x = 0.1 — between grid
  // columns, so no ray sits exactly on the wall. Bbox y ∈ [0, 3]: the low
  // top is yNorm 1/3, the high top 1.
  function stepScan(aaSamples: number) {
    const group = new Group();
    const low = meshOf(new BoxGeometry(1.1, 1, 2));
    low.position.set(-0.45, 0.5, 0); // x ∈ [-1, 0.1]
    const high = meshOf(new BoxGeometry(0.9, 3, 2));
    high.position.set(0.55, 1.5, 0); // x ∈ [0.1, 1]
    group.add(low, high);
    const params = scanParams(9, 5, { aaSamples });
    const record = scanObject(group, params);
    return { record, params, lowM: heightToMagnitude(1 / 3, params.dynRangeDb) };
  }

  it('blends a wall column between the plateau magnitudes', () => {
    const { record, lowM } = stepScan(1);
    const smooth = stepScan(3).record;
    const frames = record.frames;
    const row = 2; // uniform in z, any row reads the same
    const cell = (col: number) => record.matrix[row * frames + col];
    // cols sit at x = -1 + col/4: col 4 = 0 (low side), col 5 = 0.25 (high).
    expect(cell(4)).toBeCloseTo(lowM, 6);
    expect(cell(5)).toBeCloseTo(1, 6);

    const smoothCell = (col: number) => smooth.matrix[row * frames + col];
    const blended = smoothCell(4);
    expect(blended).toBeGreaterThan(lowM + 1e-4);
    expect(blended).toBeLessThan(1 - 1e-4);
    // Plateau cells away from the wall stay on their exact levels, and the
    // border column keeps full coverage thanks to the bbox clamp.
    expect(smoothCell(3)).toBeCloseTo(lowM, 6);
    expect(smoothCell(5)).toBeCloseTo(1, 6);
    expect(smoothCell(0)).toBeCloseTo(cell(0), 6);
  });
});