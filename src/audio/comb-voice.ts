import {
  buildSynthPlan,
  grainFromColumn,
  type Params,
  type SynthPlan,
} from '../core/index.ts';

/**
 * The comb voice (spec §6.1): sustains a live-sampled magnitude column
 * through the same kernel as the record player (`grainFromColumn`).
 *
 * There is no playhead and no velocity — a comb has no time axis. The main
 * thread pushes column snapshots (~30 Hz, latest wins); each grain's column
 * follows the latest snapshot with a one-pole smoother, so moving the comb is
 * a zipper-free timbre glide. While running, grains keep synthesizing from
 * the current column: a stopped comb sustains, like a bowed string.
 *
 * Pure TypeScript with no Web Audio types, so Vitest can drive it in Node.
 * The AudioWorklet shell in `comb.worklet.ts` only forwards messages and
 * calls `render`. Scheduling is identical to `RealtimeVoice`: every grain
 * whose start falls inside the current quantum is summed into a ring
 * accumulator before the quantum is read.
 */

export interface CombVoiceOptions {
  params: Params;
  /** Device rate. Rows are Hz, so the row→bin table re-spaces to this rate. */
  playbackSampleRate: number;
  /** Session calibration gain (see spec §6.1 loudness). */
  gain?: number;
  /** One-pole smoothing toward the latest column snapshot, seconds. */
  smoothingSec?: number;
  /** Raised-cosine master fade on start/stop, seconds (spec: 10 ms). */
  fadeSec?: number;
}

export interface CombTelemetry {
  running: boolean;
  /** Max magnitude of the smoothed column — the comb's current loudness ceiling. */
  energy: number;
}

const DEFAULT_SMOOTHING_SEC = 0.02;
const DEFAULT_FADE_SEC = 0.01;

/**
 * Hard ceiling on the comb's output, applied after the calibration gain.
 *
 * The gain is fixed once, from the record's calibration or from a probe of the
 * arming column. That is only safe while the column stays as quiet as the one
 * that was probed: dragging from a quiet block (Lujiazui's opening column peaks
 * at 0.04) onto a loud one (Manhattan's reaches 1.0) multiplies the output by
 * 25x and clips ~27 dB into the 16-bit WAV clamp — a hard corner, not a
 * gradual limit, so it sounds like a broken speaker rather than a loud note.
 *
 * A tanh knee below full scale keeps peaks linear until the last 15% and then
 * rounds them off. It only engages when the calibration was wrong about this
 * column, so a correctly calibrated comb passes through untouched.
 */
const OUTPUT_LIMIT = 0.98;
const LIMIT_KNEE = 0.85;

function softLimit(sample: number): number {
  const magnitude = Math.abs(sample);
  if (magnitude <= LIMIT_KNEE) {
    return sample;
  }
  // Map [knee, ∞) onto [knee, limit) with a tanh shoulder; note this is
  // C1-continuous at the knee, so no discontinuity is introduced.
  const headroom = OUTPUT_LIMIT - LIMIT_KNEE;
  const shaped = LIMIT_KNEE + headroom * Math.tanh((magnitude - LIMIT_KNEE) / headroom);
  return sample < 0 ? -shaped : shaped;
}

export class CombVoice {
  private readonly plan: SynthPlan;
  private readonly rows: number;
  private readonly gain: number;
  private readonly hop: number;
  /** Per-grain one-pole coefficient for column smoothing. */
  private readonly smoothCoef: number;
  /** Per-sample fade phase step (phase is 0…1 over `fadeSec`). */
  private readonly fadeStep: number;

  /**
   * Overlap-add accumulator, two grains long — same layout as the record
   * voice, so a grain starting inside the current quantum can be summed
   * without aliasing onto samples that are still to be read.
   */
  private readonly ring: Float32Array;
  private readonly ringMask: number;

  /** Latest snapshot from the main thread. */
  private readonly target: Float32Array;
  /** Smoothed column the grains actually read. */
  private readonly current: Float32Array;

  private running = false;
  /** Master fade phase in [0, 1]; the raised cosine is applied on output. */
  private fade = 0;
  /** Absolute output sample index of the next sample to write. */
  private readIndex = 0;
  /** Absolute output sample index of the next grain start. */
  private nextGrain = 0;
  private grainsRendered = 0;

  constructor(options: CombVoiceOptions) {
    const { params } = options;
    const sampleRate = options.playbackSampleRate;
    if (!(sampleRate > 0)) {
      throw new Error('playbackSampleRate must be positive');
    }
    const smoothing = options.smoothingSec ?? DEFAULT_SMOOTHING_SEC;
    const fadeSec = options.fadeSec ?? DEFAULT_FADE_SEC;

    this.plan = buildSynthPlan(params, params.yRows, sampleRate);
    this.rows = params.yRows;
    this.gain = options.gain ?? 1;
    this.hop = params.hop;
    // τ is per grain here (grains are the only place the column is read):
    // 1 − exp(−hop/(τ·N)) is the exact one-pole step for time constant τ.
    this.smoothCoef = smoothing > 0 ? 1 - Math.exp(-this.hop / (smoothing * sampleRate)) : 1;
    this.fadeStep = fadeSec > 0 ? 1 / (fadeSec * sampleRate) : 1;

    this.ring = new Float32Array(params.fftSize * 2);
    this.ringMask = this.ring.length - 1;
    this.target = new Float32Array(this.rows);
    this.current = new Float32Array(this.rows);
  }

  get grainCount(): number {
    return this.grainsRendered;
  }

  get telemetry(): CombTelemetry {
    let energy = 0;
    for (let r = 0; r < this.rows; r++) {
      const m = Math.abs(this.current[r]);
      if (m > energy) {
        energy = m;
      }
    }
    return { running: this.running, energy };
  }

  /**
   * Replaces the column target. The smoother glides `current` toward it over
   * the next few grains; a wrong-length snapshot is a protocol bug, not data.
   */
  setColumn(column: Float32Array): void {
    if (column.length !== this.rows) {
      throw new Error(`comb column length ${column.length} does not match rows ${this.rows}`);
    }
    this.target.set(column);
  }

  /** Transport on/off. Stopping fades out over `fadeSec`. */
  setRunning(running: boolean): void {
    this.running = running;
  }

  /** Full reset: silence, columns cleared, ring cleared. */
  reset(): void {
    this.running = false;
    this.fade = 0;
    this.target.fill(0);
    this.current.fill(0);
    this.ring.fill(0);
    this.nextGrain = this.readIndex;
  }

  /** Writes one render quantum. `out.length` must not exceed `fftSize`. */
  render(out: Float32Array): void {
    const len = out.length;
    if (len === 0) {
      return;
    }
    if (len > this.plan.fftSize) {
      throw new Error(`render quantum ${len} exceeds fftSize ${this.plan.fftSize}`);
    }

    // Keep scheduling while the tail of a fade-out is still audible; the grain
    // tail is what makes the stop a fade rather than a cut.
    if (this.fade <= 0 && !this.running) {
      out.fill(0);
      // Clear the traversed span: the ring is a sum accumulator, so stale
      // samples left behind would be added onto the next grain after a restart.
      const mask = this.ringMask;
      let idx = this.readIndex & mask;
      for (let i = 0; i < len; i++) {
        this.ring[idx] = 0;
        idx = (idx + 1) & mask;
      }
      this.readIndex += len;
      this.nextGrain = this.readIndex;
      return;
    }

    if (this.nextGrain < this.readIndex) {
      this.nextGrain = this.readIndex;
    }
    const blockEnd = this.readIndex + len;
    while (this.nextGrain < blockEnd) {
      this.scheduleGrain();
    }

    const goal = this.running ? 1 : 0;
    const ring = this.ring;
    const mask = this.ringMask;
    const step = this.fadeStep;
    const gain = this.gain;
    let fade = this.fade;
    let idx = this.readIndex & mask;

    for (let i = 0; i < len; i++) {
      if (fade < goal) {
        fade = Math.min(goal, fade + step);
      } else if (fade > goal) {
        fade = Math.max(goal, fade - step);
      }
      // Raised cosine: C1-continuous, so start/stop cannot click.
      const envelope = 0.5 - 0.5 * Math.cos(Math.PI * fade);
      out[i] = softLimit(ring[idx] * envelope * gain);
      ring[idx] = 0;
      idx = (idx + 1) & mask;
    }

    this.fade = fade;
    this.readIndex += len;
  }

  /**
   * Synthesizes the grain at `nextGrain`: glide the column toward the latest
   * snapshot, then the shared kernel. The comb has no time axis, so the only
   * thing that advances is the grain clock.
   */
  private scheduleGrain(): void {
    const { ring, ringMask, target, current } = this;
    const k = this.smoothCoef;
    for (let r = 0; r < this.rows; r++) {
      current[r] += (target[r] - current[r]) * k;
    }
    const grain = grainFromColumn(this.plan, current);
    let idx = this.nextGrain & ringMask;
    for (let m = 0; m < grain.length; m++) {
      ring[idx] += grain[m];
      idx = (idx + 1) & ringMask;
    }
    this.nextGrain += this.hop;
    this.grainsRendered++;
  }
}
