import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh } from 'three';
import {
  DEFAULT_MAX_TRIANGLES,
  DEFAULT_MAX_VERTICES,
  extractWorldGeometry,
} from '../src/scan/geometry.ts';
import { nextBatchColumns, SCAN_TARGET_BATCH_MS } from '../src/scan/scanner.ts';
import { buildScanParams, MAX_RECORD_BYTES } from '../src/ui/scan-form.ts';
import { lodCaps, pickLodTier } from '../src/viewer/landscape.ts';

describe('adaptive scan batching', () => {
  it('keeps the batch stable when the slice matches the target', () => {
    expect(nextBatchColumns(16, SCAN_TARGET_BATCH_MS)).toBe(16);
    expect(nextBatchColumns(16, 8)).toBe(16);
  });

  it('grows on cheap batches and shrinks on expensive ones, at most ×2 per step', () => {
    expect(nextBatchColumns(16, 1)).toBe(32);
    expect(nextBatchColumns(16, 2)).toBe(32);
    // 8 ms target / 32 ms batch → factor clamped to 0.5 → 8.
    expect(nextBatchColumns(16, 32)).toBe(8);
    expect(nextBatchColumns(16, 100)).toBe(8);
  });

  it('never returns below one column or above the hard cap', () => {
    expect(nextBatchColumns(1, 10_000)).toBe(1);
    expect(nextBatchColumns(100_000, 0.001)).toBeLessThanOrEqual(4096);
  });

  it('treats unusable timings as "grow cautiously"', () => {
    expect(nextBatchColumns(8, 0)).toBe(16);
    expect(nextBatchColumns(8, Number.NaN)).toBe(16);
  });
});

describe('landscape LOD tiers', () => {
  it('maps device profiles to tiers', () => {
    expect(pickLodTier({ cores: 16 })).toBe('high');
    expect(pickLodTier({})).toBe('high');
    expect(pickLodTier({ cores: 4 })).toBe('medium');
    expect(pickLodTier({ memoryGb: 4 })).toBe('medium');
    expect(pickLodTier({ cores: 2 })).toBe('low');
    expect(pickLodTier({ memoryGb: 2 })).toBe('low');
  });

  it('maps tiers to display-grid caps with high as the historical default', () => {
    expect(lodCaps('high')).toEqual({ maxTimeSegments: 256, maxFreqSegments: 192 });
    expect(lodCaps('medium').maxTimeSegments).toBeLessThan(256);
    expect(lodCaps('low').maxFreqSegments).toBeLessThan(lodCaps('medium').maxFreqSegments);
  });
});

describe('scan geometry memory limits', () => {
  it('caps the default limits far above everyday models', () => {
    expect(DEFAULT_MAX_VERTICES).toBeGreaterThanOrEqual(16_000_000);
    expect(DEFAULT_MAX_TRIANGLES).toBeGreaterThanOrEqual(4_000_000);
  });

  it('rejects geometry above the vertex cap', () => {
    const mesh = new Mesh(new BoxGeometry(2, 1, 2));
    expect(() => extractWorldGeometry(mesh, { maxVertices: 2 })).toThrow(/too many vertices/);
  });

  it('rejects geometry above the triangle cap', () => {
    const mesh = new Mesh(new BoxGeometry(2, 1, 2));
    expect(() => extractWorldGeometry(mesh, { maxTriangles: 1 })).toThrow(/too many triangles/);
  });

  it('caps count expanded instances, not just source meshes', () => {
    const instanced = new Mesh(new BoxGeometry(1, 1, 1));
    const group = new Group();
    group.add(instanced);
    expect(() => extractWorldGeometry(group, { maxVertices: 8 })).toThrow(/too many vertices/);
  });

  it('still scans normal geometry with default limits', () => {
    const { positions, indices } = extractWorldGeometry(new Mesh(new BoxGeometry(2, 1, 2)));
    expect(positions.length).toBe(24 * 3);
    expect(indices.length).toBe(36);
  });
});

describe('record matrix memory ceiling', () => {
  const base = {
    yRows: 512,
    freqMin: 20,
    freqMax: null,
    dynRangeDb: 80,
    aaSamples: 1,
  };

  it('accepts ordinary grids', () => {
    const { params, error } = buildScanParams({ ...base, durationS: 8 }, 48_000);
    expect(error).toBeUndefined();
    expect(params).toBeDefined();
  });

  it('rejects grids whose matrix exceeds the byte cap', () => {
    // matrixBytes = durationS * sampleRate * 4; pick 4× the cap.
    const durationS = (MAX_RECORD_BYTES * 4) / 48_000 / 4;
    const { error, params } = buildScanParams({ ...base, durationS }, 48_000);
    expect(params).toBeUndefined();
    expect(error).toMatch(/grid is too large/);
  });
});
