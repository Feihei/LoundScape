import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh } from 'three';
import { heightToMagnitude } from '../src/core/index.ts';
import { extractWorldGeometry } from '../src/scan/geometry.ts';
import {
  combSamplePoints,
  createRayField,
  sampleCombColumn,
  scanGeometry,
} from '../src/scan/scanner.ts';
import { boundsOf, scanParams } from './scan-helpers.ts';

function boxField(geometry: BoxGeometry) {
  const { positions, indices } = extractWorldGeometry(new Mesh(geometry));
  return { positions, indices, field: createRayField(positions, indices) };
}

describe('comb sampling', () => {
  it('a full-span axis-aligned comb reproduces one record column', () => {
    const { positions, indices, field } = boxField(new BoxGeometry(2, 1, 2));
    const params = scanParams(32, 16);
    const record = scanGeometry(positions, indices, params);
    if (!record) {
      throw new Error('unexpected cancellation');
    }

    const box = boundsOf(positions);
    const extX = box.maxX - box.minX;
    const extZ = box.maxZ - box.minZ;
    // The scan column's own x, so both paths cast at identical points.
    const col = 17;
    const x = box.minX + (extX * col) / (record.frames - 1);
    const column = sampleCombColumn(field, {
      cx: x,
      cz: (box.minZ + box.maxZ) / 2,
      angle: Math.PI / 2,
      length: extZ,
    }, params);

    for (let r = 0; r < record.rows; r++) {
      expect(column[r]).toBeCloseTo(record.matrix[r * record.frames + col], 6);
    }
  });

  it('samples point rows at t = r / (rows − 1) from the tail (freqMin) to the head', () => {
    const points = combSamplePoints({ cx: 10, cz: -5, angle: 0, length: 4 }, 5);
    // Tail is the low-frequency end: center − half length along the direction.
    expect(points[0]).toBeCloseTo(8, 12);
    expect(points[1]).toBeCloseTo(-5, 12);
    expect(points[4]).toBeCloseTo(10, 12);
    expect(points[8]).toBeCloseTo(12, 12);
    expect(points[9]).toBeCloseTo(-5, 12);
    const rotated = combSamplePoints({ cx: 0, cz: 0, angle: Math.PI / 2, length: 2 }, 3);
    expect(rotated[0]).toBeCloseTo(0, 12);
    expect(rotated[1]).toBeCloseTo(-1, 12);
    expect(rotated[4]).toBeCloseTo(0, 12);
    expect(rotated[5]).toBeCloseTo(1, 12);
  });

  it('a comb parallel to a ridge reads a flat profile; across it reads the crossing', () => {
    // One long box along X: thin in Z, so direction decides what the comb sees.
    const { field } = boxField(new BoxGeometry(4, 1, 1));
    const params = scanParams(8, 32);

    const along = sampleCombColumn(field, { cx: 0, cz: 0, angle: 0, length: 3 }, params);
    const top = heightToMagnitude(1, params.dynRangeDb);
    for (let r = 0; r < params.yRows; r++) {
      expect(along[r]).toBeCloseTo(top, 5);
    }

    const across = sampleCombColumn(field, { cx: 0, cz: 0, angle: Math.PI / 2, length: 3 }, params);
    // Box is 1 wide in Z against a 3-long comb: only the middle third hits.
    expect(across[0]).toBe(0);
    expect(across[params.yRows - 1]).toBe(0);
    let nonzero = 0;
    for (const m of across) {
      if (m > 0) {
        nonzero++;
      }
    }
    expect(nonzero).toBeGreaterThan(0);
    expect(nonzero).toBeLessThan(params.yRows);
  });

  it('a comb off the model is silent', () => {
    const { field } = boxField(new BoxGeometry(2, 1, 2));
    const params = scanParams(8, 16);
    const column = sampleCombColumn(
      field,
      { cx: 1000, cz: -1000, angle: 0.3, length: 1 },
      params,
    );
    expect(column.every((m) => m === 0)).toBe(true);
  });

  it('rejects malformed poses and rows', () => {
    expect(() => combSamplePoints({ cx: 0, cz: 0, angle: 0, length: -1 }, 4)).toThrow(/length/);
    expect(() => combSamplePoints({ cx: 0, cz: 0, angle: 0, length: 1 }, 1)).toThrow(/rows/);
  });

  it('edge AA blends a wall the comb crosses without darkening the ends', () => {
    const group = new Group();
    // Two plateaus meeting at z = 0.06 — between comb rows. Bbox y ∈ [0, 3]:
    // low top is yNorm 1/3, high top 1.
    const low = new Mesh(new BoxGeometry(2, 1, 1.06));
    low.position.set(0, 0.5, -0.47); // z ∈ [-1, 0.06]
    const high = new Mesh(new BoxGeometry(2, 3, 0.94));
    high.position.set(0, 1.5, 0.53); // z ∈ [0.06, 1]
    group.add(low, high);
    const { positions, indices } = extractWorldGeometry(group);
    const field = createRayField(positions, indices);
    const pose = { cx: 0, cz: 0, angle: Math.PI / 2, length: 2 };

    const plain = sampleCombColumn(field, pose, scanParams(8, 16));
    const smooth = sampleCombColumn(field, pose, scanParams(8, 16, { aaSamples: 3 }));
    const lowM = heightToMagnitude(1 / 3, 80);

    // Row 8 sits at z ≈ 0.067: a plain ray reads the high plateau, but its
    // 3× subsamples straddle the wall, so the AA column lands between.
    expect(plain[8]).toBeCloseTo(1, 6);
    expect(smooth[8]).toBeGreaterThan(lowM);
    expect(smooth[8]).toBeLessThan(1);
    // Interior rows read the same either way, and clamping keeps both comb
    // ends at full weight instead of fading them out.
    for (const r of [0, 3, 5, 12, 15]) {
      expect(smooth[r]).toBeCloseTo(plain[r], 6);
    }
  });
});
