/**
 * Main thread ↔ AudioWorklet protocol (spec §5.4).
 *
 * The record is structured-cloned into the worklet, never transferred: the
 * main thread keeps its matrix for the landscape and the 2D inset, so
 * transferring would leave a detached buffer behind.
 */
import type { Params, Record } from '../core/index.ts';

export type ScratchIn =
  /** Sent once per loaded record; `gain` is the session loudness calibration. */
  | { type: 'record'; record: Record; sampleRate: number; gain: number }
  /** `seek` is a normalized record position; omitted fields keep their value. */
  | { type: 'control'; targetVelocity?: number; running?: boolean; seek?: number }
  | { type: 'dispose' };

export interface ScratchTelemetry {
  type: 'telemetry';
  p: number;
  v: number;
  running: boolean;
  inRange: boolean;
}

export type ScratchOut =
  | { type: 'ready'; frames: number; rows: number }
  | ScratchTelemetry
  | { type: 'error'; error: string };

/** Worklet telemetry rate; the UI redraws at 60 fps, so 30 Hz is enough. */
export const TELEMETRY_HZ = 30;

/** Comb voice telemetry rate — the column itself moves at the sampling rate. */
export const COMB_TELEMETRY_HZ = 15;

// ── comb protocol (spec §6.1) ──────────────────────────────

export type CombIn =
  /** Sent once per armed comb session; `gain` is the session loudness calibration. */
  | { type: 'params'; params: Params; sampleRate: number; gain: number }
  /** Latest comb column snapshot; `rows` must match the installed params. */
  | { type: 'column'; column: Float32Array }
  | { type: 'control'; running?: boolean }
  | { type: 'dispose' };

export type CombOut =
  | { type: 'ready'; rows: number }
  | { type: 'telemetry'; running: boolean; energy: number }
  | { type: 'error'; error: string };
