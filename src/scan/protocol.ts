import type { Params } from '../core/index.ts';
import type { CombPose, RayFieldBounds } from './scanner.ts';

/**
 * Worker protocol. The worker is persistent: `setup` builds one RayField (BVH
 * + bounds) that then serves full scans *and* live comb columns (spec §6.1).
 * The legacy one-shot `scan` message (positions + indices + params) is kept
 * for `scanInWorker`, which creates a throwaway worker per scan.
 */
export interface ScanRequest {
  type: 'scan';
  positions: Float32Array;
  indices: Uint32Array;
  params: Params;
}

/** Installs the shared geometry field; replies `bounds`. Replaces any previous field. */
export interface ScanSetup {
  type: 'setup';
  positions: Float32Array;
  indices: Uint32Array;
}

/** Full record cut over the field installed by `setup` (or inline, legacy form). */
export interface ScanParamsRequest {
  type: 'scan';
  params: Params;
}

/** One live comb column; replies `combColumn` with the same `seq`. */
export interface CombSampleRequest {
  type: 'comb';
  seq: number;
  pose: CombPose;
  params: Params;
}

export interface ScanCancel {
  type: 'cancel';
}

/** Drops the installed field so the worker's BVH can be freed. */
export interface ScanRelease {
  type: 'release';
}

export type ScanWorkerIn =
  | ScanRequest
  | ScanSetup
  | ScanParamsRequest
  | CombSampleRequest
  | ScanCancel
  | ScanRelease;

export type ScanWorkerOut =
  | { type: 'progress'; done: number; total: number }
  | {
      type: 'done';
      ok: true;
      rows: number;
      frames: number;
      matrix: Float32Array;
      params: Params;
    }
  | { type: 'done'; ok: false; error: string }
  | { type: 'cancelled' }
  | { type: 'bounds'; box: RayFieldBounds }
  | { type: 'combColumn'; seq: number; column: Float32Array }
  /** Setup/comb failures; scan failures use `done { ok: false }`. */
  | { type: 'error'; error: string };
