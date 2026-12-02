/**
 * Pointer → playhead velocity, as a pure function of the drag.
 *
 * The platter metaphor: dragging across the whole stage width is one traversal
 * of the record, so moving a full width in `durationS` seconds is 1×. Velocity
 * is therefore `(dx / width) · durationS / dt`. No inertia model in v1
 * (spec §6) — release drops the target to 0 and the smoother/fade absorbs it.
 */

export interface DragSample {
  /** Normalized horizontal travel since the last sample, in stage widths. */
  dxNorm: number;
  /** Seconds since the last sample. */
  dtSec: number;
}

export interface GestureOptions {
  /** Record length at 1×; scales drag distance into velocity. */
  durationS: number;
  /** Clamp for |v|; the kernel clamps again at MAX_VELOCITY. */
  maxVelocity?: number;
  /** One-pole smoothing applied to the measured velocity, seconds. */
  smoothingSec?: number;
  /** Floor for `dtSec`, so a tiny timestamp delta cannot produce a huge spike. */
  minDtSec?: number;
  /** Drag below this fraction of a width per second reads as a stop (freeze). */
  deadZone?: number;
}

export const GESTURE_DEFAULTS: Required<Omit<GestureOptions, 'durationS'>> = {
  maxVelocity: 8,
  smoothingSec: 0.03,
  minDtSec: 1 / 240,
  deadZone: 0.02,
};

/** Instantaneous (unsmoothed) velocity for one drag sample. */
export function velocityFromDrag(sample: DragSample, options: GestureOptions): number {
  const { durationS } = options;
  const maxVelocity = options.maxVelocity ?? GESTURE_DEFAULTS.maxVelocity;
  const minDt = options.minDtSec ?? GESTURE_DEFAULTS.minDtSec;
  if (!(durationS > 0) || !Number.isFinite(sample.dxNorm)) {
    return 0;
  }
  const dt = Math.max(minDt, sample.dtSec);
  const v = (sample.dxNorm / dt) * durationS;
  if (!Number.isFinite(v)) {
    return 0;
  }
  return v > maxVelocity ? maxVelocity : v < -maxVelocity ? -maxVelocity : v;
}

/**
 * Stateful drag tracker. Feeds `onVelocity` at pointer rate; the worklet
 * smooths again at audio rate, so a jittery pointer never reaches the grain
 * scheduler unfiltered.
 */
export class ScratchGesture {
  private readonly options: Required<GestureOptions>;
  private lastX = 0;
  private lastT = 0;
  private active = false;
  private smoothed = 0;
  private lastVelocity = 0;

  constructor(options: GestureOptions) {
    this.options = {
      durationS: options.durationS,
      maxVelocity: options.maxVelocity ?? GESTURE_DEFAULTS.maxVelocity,
      smoothingSec: options.smoothingSec ?? GESTURE_DEFAULTS.smoothingSec,
      minDtSec: options.minDtSec ?? GESTURE_DEFAULTS.minDtSec,
      deadZone: options.deadZone ?? GESTURE_DEFAULTS.deadZone,
    };
  }

  get isActive(): boolean {
    return this.active;
  }

  /** Last emitted (smoothed) velocity, 1× units. */
  get velocity(): number {
    return this.lastVelocity;
  }

  down(xNorm: number, timeMs: number): void {
    this.active = true;
    this.lastX = xNorm;
    this.lastT = timeMs;
    this.smoothed = 0;
    this.lastVelocity = 0;
  }

  /** Returns the velocity to apply, already smoothed and clamped. */
  move(xNorm: number, timeMs: number): number {
    if (!this.active) {
      return 0;
    }
    const dtSec = (timeMs - this.lastT) / 1000;
    const raw = velocityFromDrag({ dxNorm: xNorm - this.lastX, dtSec }, this.options);
    this.lastX = xNorm;
    this.lastT = timeMs;

    const dead = Math.abs(raw) < this.options.deadZone ? 0 : raw;
    // Frame-rate independent one-pole: pointer events are ~8 ms apart, the
    // audio-rate smoother in the worklet handles the rest.
    const k = 1 - Math.exp(-Math.max(0, dtSec) / this.options.smoothingSec);
    this.smoothed += (dead - this.smoothed) * (Number.isFinite(k) ? k : 1);
    this.lastVelocity = this.smoothed;
    return this.smoothed;
  }

  /** Release: velocity target goes to 0 (or `keep` in "keep running" mode). */
  up(keep = false): number {
    this.active = false;
    this.lastVelocity = keep ? this.smoothed : 0;
    this.smoothed = this.lastVelocity;
    return this.lastVelocity;
  }
}
