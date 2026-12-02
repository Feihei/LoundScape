import { BufferAttribute, BufferGeometry, DoubleSide, Ray } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import {
  assertValidParams,
  deriveFrames,
  heightToMagnitude,
  type Params,
  type Record,
} from '../core/index.ts';

export interface ScanOptions {
  onProgress?: (done: number, total: number) => void;
  shouldCancel?: () => boolean;
  /** Columns per progress tick; also the cancel granularity. */
  progressEvery?: number;
}

/**
 * Time slice the worker tries to spend per batch. Small enough that a cancel
 * message is seen promptly, large enough that scheduling overhead stays noise.
 */
export const SCAN_TARGET_BATCH_MS = 8;

/** Hard cap so one absurdly cheap batch cannot grow without bound. */
const MAX_BATCH_COLUMNS = 4096;

/**
 * Adaptive batch size for the scan worker. Growth/shrink is clamped to ×2
 * per step so a single outlier timing (GC pause, tab jank) cannot overshoot;
 * ratio < 1 shrinks toward the target, ratio > 1 grows, exactly 1 is stable.
 * Pure so Vitest can pin the scheduler behaviour without timing races.
 */
export function nextBatchColumns(prev: number, batchMs: number, targetMs = SCAN_TARGET_BATCH_MS): number {
  const base = Math.max(1, Math.round(prev));
  if (!Number.isFinite(batchMs) || batchMs <= 0 || !Number.isFinite(targetMs) || targetMs <= 0) {
    // No usable timing (first batch of a very cheap grid): grow cautiously.
    return Math.min(base * 2, MAX_BATCH_COLUMNS);
  }
  const ratio = targetMs / batchMs;
  const factor = Math.min(2, Math.max(0.5, ratio));
  return Math.min(Math.max(1, Math.round(base * factor)), MAX_BATCH_COLUMNS);
}

export interface RayFieldBounds {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

/**
 * One downward-raycast field over merged world-space geometry: a BVH plus the
 * combined bbox, shared by the full scan and the comb's live column sampling
 * (spec §6.1). One field per model, so scanning and combing never duplicate
 * the memory-heavy BVH.
 */
export interface RayField {
  readonly bounds: RayFieldBounds;
  /**
   * Normalized height (0…1, clamped) of the closest downward hit at (x, z);
   * NaN when nothing is hit (= silence).
   */
  heightAt(x: number, z: number): number;
}

export function createRayField(positions: Float32Array, indices: Uint32Array): RayField {
  if (positions.length === 0 || positions.length % 3 !== 0) {
    throw new Error('scan: positions must be a non-empty multiple of 3');
  }
  if (indices.length === 0 || indices.length % 3 !== 0) {
    throw new Error('scan: indices must be a non-empty multiple of 3');
  }

  const bounds = computeBounds(positions);
  const extX = bounds.maxX - bounds.minX;
  const extY = bounds.maxY - bounds.minY;
  const extZ = bounds.maxZ - bounds.minZ;
  const maxExtent = Math.max(extX, extY, extZ);
  if (!(maxExtent > 0) || !Number.isFinite(maxExtent)) {
    throw new Error('scan: geometry has zero or invalid extent');
  }
  if (!(extX > 0) || !(extZ > 0)) {
    throw new Error('scan: geometry has no X/Z footprint to scan');
  }
  if (!(extY > maxExtent * 1e-7)) {
    throw new Error('scan: geometry has no vertical (Y) extent');
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setIndex(new BufferAttribute(indices, 1));
  const bvh = new MeshBVH(geometry);

  const ray = new Ray();
  ray.direction.set(0, -1, 0);
  ray.origin.y = bounds.maxY + Math.max(1e-6, maxExtent * 1e-6);
  const invExtY = 1 / extY;

  return {
    bounds,
    heightAt(x: number, z: number): number {
      ray.origin.x = x;
      ray.origin.z = z;
      const hit = bvh.raycastFirst(ray, DoubleSide);
      if (!hit) {
        return NaN;
      }
      const yNorm = (hit.point.y - bounds.minY) * invExtY;
      return yNorm < 0 ? 0 : yNorm > 1 ? 1 : yNorm;
    },
  };
}

/** Comb pose in the horizontal plane (spec §6.1): free placement and rotation. */
export interface CombPose {
  /** Comb center in world XZ. */
  cx: number;
  cz: number;
  /**
   * Tail→head direction angle in the XZ plane (radians). The tail is
   * `freqMin`, the head `freqMax` — the same low→high direction a record
   * column walks along +Z.
   */
  angle: number;
  /**
   * Comb length in world units. It changes only the spatial footprint: the
   * full comb always spans the whole frequency range.
   */
  length: number;
}

/**
 * World (x, z) of each row sample: row `r` sits at `t = r / (rows − 1)` along
 * the comb, matching the record row grid, so a full-span axis-aligned comb
 * reproduces exactly one record column.
 */
export function combSamplePoints(pose: CombPose, rows: number): Float32Array {
  if (!Number.isInteger(rows) || rows < 2) {
    throw new Error('comb: rows must be an integer >= 2');
  }
  if (!Number.isFinite(pose.cx + pose.cz + pose.angle) || !(pose.length >= 0)) {
    throw new Error('comb: pose must be finite with a non-negative length');
  }
  const out = new Float32Array(rows * 2);
  const dx = Math.cos(pose.angle);
  const dz = Math.sin(pose.angle);
  for (let r = 0; r < rows; r++) {
    const along = (r / (rows - 1) - 0.5) * pose.length;
    out[r * 2] = pose.cx + dx * along;
    out[r * 2 + 1] = pose.cz + dz * along;
  }
  return out;
}

/**
 * One live column under a comb: `rows` downward rays through the shared
 * field, height → magnitude with the scan's own dB mapping over the global
 * bbox. No hit → 0 (silence).
 *
 * With params.aaSamples > 1 each row supersamples along the comb body — a
 * comb reads a line, so the steps it can see live between neighbouring rows
 * on that line — clamped to the comb ends. aa = 1 is the plain centered ray.
 */
export function sampleCombColumn(
  field: RayField,
  pose: CombPose,
  params: Params,
  out: Float32Array = new Float32Array(params.yRows),
): Float32Array {
  const rows = params.yRows;
  if (out.length !== rows) {
    throw new Error(`comb: out length ${out.length} does not match yRows ${rows}`);
  }
  if (!Number.isFinite(pose.cx + pose.cz + pose.angle) || !(pose.length >= 0)) {
    throw new Error('comb: pose must be finite with a non-negative length');
  }
  const aa = params.aaSamples;
  const off = aaOffsets(aa, rows > 1 ? pose.length / (rows - 1) : 0);
  const dx = Math.cos(pose.angle);
  const dz = Math.sin(pose.angle);
  const half = pose.length / 2;
  for (let r = 0; r < rows; r++) {
    const along = rows > 1 ? (r / (rows - 1) - 0.5) * pose.length : 0;
    let sum = 0;
    for (let i = 0; i < aa; i++) {
      // Clamp the total position onto the comb body, not the offset alone:
      // end rows must not sample past the tail/head.
      const a = Math.min(half, Math.max(-half, along + off[i]));
      const yNorm = field.heightAt(pose.cx + dx * a, pose.cz + dz * a);
      sum += Number.isFinite(yNorm) ? heightToMagnitude(yNorm, params.dynRangeDb) : 0;
    }
    out[r] = sum / aa;
  }
  return out;
}

/**
 * Incremental scan of a downward ray grid. The worker drives one batch at a
 * time and yields between batches so a cancel message can be delivered.
 */
export interface ScanSession {
  readonly rows: number;
  readonly frames: number;
  readonly completed: number;
  step(columns: number): number;
  done(): boolean;
  result(): Record;
}

export function createScanSession(
  positions: Float32Array,
  indices: Uint32Array,
  params: Params,
): ScanSession {
  return createFieldScanSession(createRayField(positions, indices), params);
}

/**
 * Subsample ray offsets spanning one cell, centered; n = 1 → [0]. Used by both
 * the full scan and the comb so their anti-aliasing stays consistent.
 */
function aaOffsets(n: number, cell: number): Float64Array {
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = n > 1 ? ((i / (n - 1)) - 0.5) * cell : 0;
  }
  return out;
}

export function createFieldScanSession(field: RayField, params: Params): ScanSession {
  assertValidParams(params);
  const frames = deriveFrames(params);
  const rows = params.yRows;
  const { bounds } = field;
  const extX = bounds.maxX - bounds.minX;
  const extZ = bounds.maxZ - bounds.minZ;

  // Steep-wall anti-aliasing (params.aaSamples): n×n subsample rays per cell,
  // averaged in linear magnitude — the same domain the kernel's row
  // interpolation uses, so a supersampled cell blends exactly like resampled
  // rows do. Offsets span one cell and clamp into the bbox, so border cells
  // keep full coverage instead of fading into outside-the-model silence.
  // aa = 1 reduces to a single centered ray (bit-identical to no AA).
  const aa = params.aaSamples;
  const offX = aaOffsets(aa, frames > 1 ? extX / (frames - 1) : 0);
  const offZ = aaOffsets(aa, rows > 1 ? extZ / (rows - 1) : 0);
  const invCellRays = 1 / (aa * aa);
  const clampX = (x: number) => Math.min(bounds.maxX, Math.max(bounds.minX, x));
  const clampZ = (z: number) => Math.min(bounds.maxZ, Math.max(bounds.minZ, z));

  const matrix = new Float32Array(rows * frames);
  let cursor = 0;

  const scanColumn = (col: number) => {
    const x = frames > 1 ? bounds.minX + (extX * col) / (frames - 1) : bounds.minX;
    for (let row = 0; row < rows; row++) {
      const z = rows > 1 ? bounds.minZ + (extZ * row) / (rows - 1) : bounds.minZ;
      let sum = 0;
      for (let i = 0; i < aa; i++) {
        const sx = clampX(x + offX[i]);
        for (let j = 0; j < aa; j++) {
          const sz = clampZ(z + offZ[j]);
          const yNorm = field.heightAt(sx, sz);
          sum += Number.isFinite(yNorm) ? heightToMagnitude(yNorm, params.dynRangeDb) : 0;
        }
      }
      matrix[row * frames + col] = sum * invCellRays;
    }
  };

  const session: ScanSession = {
    rows,
    frames,
    get completed() {
      return cursor;
    },
    step(columns: number): number {
      const target = Math.min(frames, cursor + Math.max(1, columns));
      for (; cursor < target; cursor++) {
        scanColumn(cursor);
      }
      return cursor;
    },
    done(): boolean {
      return cursor >= frames;
    },
    result(): Record {
      if (cursor < frames) {
        throw new Error('scan: result requested before the grid is complete');
      }
      return { rows, frames, matrix, params };
    },
  };
  return session;
}

/** Synchronous reference scan; returns null when cancelled between batches. */
export function scanGeometry(
  positions: Float32Array,
  indices: Uint32Array,
  params: Params,
  options: ScanOptions = {},
): Record | null {
  const session = createScanSession(positions, indices, params);
  const batch = Math.max(1, options.progressEvery ?? 16);
  while (!session.done()) {
    if (options.shouldCancel?.()) {
      return null;
    }
    session.step(batch);
    options.onProgress?.(session.completed, session.frames);
  }
  return session.result();
}

function computeBounds(positions: Float32Array): RayFieldBounds {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
}
