import {
  createSynthPlan,
  synthesizeGrain,
  MAX_VELOCITY,
  type Record,
  type SynthPlan,
} from '../core/index.ts';

/**
 * The realtime synthesis voice: the same kernel as the offline renderer
 * (`synthesizeGrain`), driven one render quantum at a time.
 *
 * Pure TypeScript with no Web Audio types, so Vitest can drive it in Node by
 * feeding 128-sample blocks. The AudioWorklet shell in `scratch.worklet.ts`
 * only forwards messages and calls `render`.
 *
 * Scheduling (spec §5.4): every grain whose start falls inside the current
 * quantum is synthesized and summed into a ring accumulator *before* the
 * quantum is read, so a block is final when it is written. Latency is one
 * quantum plus the velocity smoother and device output — not `fftSize − hop`.
 */

export interface VoiceOptions {
  record: Record;
  /** Device rate. The record is portable, so this may differ from `params.sampleRate`. */
  playbackSampleRate: number;
  /** Session calibration gain (`peakCeiling / probePeak`), so realtime matches the WAV. */
  gain?: number;
  /** One-pole velocity smoothing time constant, seconds (spec: 20 ms). */
  smoothingSec?: number;
  /** Raised-cosine master fade on start/stop/edge, seconds (spec: 10 ms). */
  fadeSec?: number;
}

export interface VoiceTelemetry {
  /** Playhead position in [0, 1]. Outside the range the voice is silent. */
  p: number;
  /** Smoothed velocity, 1× units. */
  v: number;
  running: boolean;
  inRange: boolean;
}

const DEFAULT_SMOOTHING_SEC = 0.02;
const DEFAULT_FADE_SEC = 0.01;

function clampVelocity(v: number): number {
  if (!Number.isFinite(v)) {
    return 0;
  }
  return v > MAX_VELOCITY ? MAX_VELOCITY : v < -MAX_VELOCITY ? -MAX_VELOCITY : v;
}

export class RealtimeVoice {
  private readonly record: Record;
  private readonly plan: SynthPlan;
  private readonly sampleRate: number;
  private readonly gain: number;
  private readonly hop: number;
  private readonly durationS: number;
  /** Per-sample one-pole coefficient for velocity smoothing. */
  private readonly smoothCoef: number;
  /** Per-sample fade phase step (phase is 0…1 over `fadeSec`). */
  private readonly fadeStep: number;

  /**
   * Overlap-add accumulator. Two grains long, so a grain starting inside the
   * current quantum can be summed without aliasing onto samples that are
   * still to be read.
   */
  private readonly ring: Float32Array;
  private readonly ringMask: number;

  private target = 0;
  private velocity = 0;
  private smoothed = 0;
  private position = 0;
  private running = false;
  /** Master fade phase in [0, 1]; the raised cosine is applied on output. */
  private fade = 0;
  /** Absolute output sample index of the next sample to write. */
  private readIndex = 0;
  /** Absolute output sample index of the next grain start. */
  private nextGrain = 0;
  private grainsRendered = 0;

  constructor(options: VoiceOptions) {
    const { record } = options;
    const sampleRate = options.playbackSampleRate;
    if (!(sampleRate > 0)) {
      throw new Error('playbackSampleRate must be positive');
    }
    const smoothing = options.smoothingSec ?? DEFAULT_SMOOTHING_SEC;
    const fadeSec = options.fadeSec ?? DEFAULT_FADE_SEC;

    this.record = record;
    this.sampleRate = sampleRate;
    this.gain = options.gain ?? 1;
    this.hop = record.params.hop;
    this.durationS = record.params.durationS;
    this.plan = createSynthPlan(record, sampleRate);

    // 1 - exp(-1/τN) is the exact one-pole step for a time constant τ.
    this.smoothCoef = smoothing > 0 ? 1 - Math.exp(-1 / (smoothing * sampleRate)) : 1;
    this.fadeStep = fadeSec > 0 ? 1 / (fadeSec * sampleRate) : 1;

    this.ring = new Float32Array(record.params.fftSize * 2);
    this.ringMask = this.ring.length - 1;
  }

  get frames(): number {
    return this.record.frames;
  }

  /** Grains synthesized so far; lets tests prove scheduling is live. */
  get grainCount(): number {
    return this.grainsRendered;
  }

  get telemetry(): VoiceTelemetry {
    return {
      p: this.position,
      v: clampVelocity(this.smoothed),
      running: this.running,
      inRange: this.inRange(),
    };
  }

  /** Scratch target; the one-pole smoother turns it into zipper-free motion. */
  setTargetVelocity(velocity: number): void {
    this.target = clampVelocity(velocity);
  }

  /** Transport on/off. Stopping fades out over `fadeSec` and holds the playhead. */
  setRunning(running: boolean): void {
    this.running = running;
  }

  /** Jumps the playhead without a fade; used when arming from a click. */
  seek(position: number): void {
    this.position = Number.isFinite(position) ? position : 0;
  }

  /** Full reset: silence, playhead at `position`, ring cleared. */
  reset(position = 0): void {
    this.target = 0;
    this.velocity = 0;
    this.smoothed = 0;
    this.running = false;
    this.fade = 0;
    this.position = position;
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
    if (this.fade <= 0 && (!this.running || !this.inRange())) {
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
      // Silent, so the smoother may jump: the raised-cosine fade covers the start.
      this.velocity = this.target;
      this.smoothed = this.velocity;
      return;
    }

    if (this.nextGrain < this.readIndex) {
      this.nextGrain = this.readIndex;
    }
    // Position only moves at grain boundaries, so the block's fade target is
    // constant and can be resolved once.
    const blockEnd = this.readIndex + len;
    while (this.nextGrain < blockEnd) {
      this.scheduleGrain();
    }

    const goal = this.running && this.inRange() ? 1 : 0;
    const ring = this.ring;
    const mask = this.ringMask;
    const coef = this.smoothCoef;
    const step = this.fadeStep;
    const target = this.target;
    const gain = this.gain;
    let velocity = this.velocity;
    let fade = this.fade;
    let idx = this.readIndex & mask;

    for (let i = 0; i < len; i++) {
      velocity += (target - velocity) * coef;
      if (fade < goal) {
        fade = Math.min(goal, fade + step);
      } else if (fade > goal) {
        fade = Math.max(goal, fade - step);
      }
      // Raised cosine: C1-continuous, so start/stop cannot click.
      const envelope = 0.5 - 0.5 * Math.cos(Math.PI * fade);
      out[i] = ring[idx] * envelope * gain;
      ring[idx] = 0;
      idx = (idx + 1) & mask;
    }

    this.velocity = velocity;
    this.smoothed = velocity;
    this.fade = fade;
    this.readIndex += len;
  }

  private inRange(): boolean {
    return this.position >= 0 && this.position <= 1;
  }

  /**
   * Synthesizes the grain at `nextGrain` and advances the playhead one grain.
   * Advance mirrors `playheadPositions`, so a constant-velocity pass takes
   * exactly `durationS` seconds at any device rate.
   */
  private scheduleGrain(): void {
    const { record, plan, ring, ringMask } = this;
    // Off the record is silence (vinyl-style stop), so the grain loop keeps the
    // transport moving without spending an irfft per grain.
    if (this.inRange()) {
      const grain = synthesizeGrain(plan, record, this.position * (record.frames - 1));
      let idx = this.nextGrain & ringMask;
      for (let m = 0; m < grain.length; m++) {
        ring[idx] += grain[m];
        idx = (idx + 1) & ringMask;
      }
    }
    this.nextGrain += this.hop;
    this.grainsRendered++;
    this.position += (this.hop / (this.sampleRate * this.durationS)) * clampVelocity(this.velocity);
  }
}
