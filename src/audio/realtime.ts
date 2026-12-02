import {
  keyframeEnvelope,
  type Record,
  type VelocityEnvelope,
} from '../core/index.ts';
import type { BitDepth } from '../core/wav.ts';
import { OfflineRenderer } from './offline.ts';
import { ScratchEngine } from './scratch.ts';
import type { ScratchTelemetry } from './worklet-protocol.ts';

export interface RealtimeState {
  running: boolean;
  velocity: number;
  position: number;
  /** Context output latency in seconds (device + block), 0 until a context exists. */
  latencySec: number;
  /** True once a record is cloned into the worklet. */
  loaded: boolean;
}

export interface RealtimeHooks {
  onTelemetry?: (telemetry: ScratchTelemetry) => void;
  onState?: (state: RealtimeState) => void;
  onError?: (error: Error) => void;
}

export interface CapturedGesture {
  /** Keyframes in output time, one per velocity change. */
  envelope: VelocityEnvelope;
  durationS: number;
  startPosition: number;
}

/** A gesture shorter than this is a click, not a scratch; exporting it is noise. */
const MIN_GESTURE_SEC = 0.05;

/**
 * Realtime scratch transport: the AudioWorklet voice plus gesture capture.
 *
 * Kept separate from `AudioSession`'s offline transport so the two schedulers
 * never fight: the offline path renders a whole pass, the realtime path owns
 * the worklet. Both share the one calibration gain.
 */
export class RealtimeSession {
  private readonly engine = new ScratchEngine();
  private readonly offline = new OfflineRenderer();
  private record: Record | null = null;
  private gain = 1;
  private velocity = 0;
  private position = 0;
  private running = false;
  private capture: { startPosition: number; startMs: number; times: number[]; values: number[] } | null = null;
  private hooks: RealtimeHooks = {};

  constructor() {
    this.engine.setHooks({
      onTelemetry: (telemetry) => {
        this.position = telemetry.p;
        this.velocity = telemetry.v;
        this.hooks.onTelemetry?.(telemetry);
        this.hooks.onState?.(this.state());
      },
      onError: (error) => this.hooks.onError?.(error),
    });
  }

  setHooks(hooks: RealtimeHooks): void {
    this.hooks = hooks;
  }

  get isLoaded(): boolean {
    return this.record !== null;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get currentPosition(): number {
    return this.position;
  }

  get currentVelocity(): number {
    return this.velocity;
  }

  get hasGesture(): boolean {
    const capture = this.capture;
    return capture !== null && capture.values.length > 1;
  }

  state(): RealtimeState {
    return {
      running: this.running,
      velocity: this.velocity,
      position: this.position,
      latencySec: this.latencySec,
      loaded: this.engine.isLoaded,
    };
  }

  /**
   * Device latency as the context reports it: render quantum plus the output
   * buffer the driver holds. Measured rather than assumed (spec §5.4, D4).
   */
  get latencySec(): number {
    const context = this.engine.audioContext;
    if (!context) {
      return 0;
    }
    const base = context.baseLatency ?? 0;
    const output = (context as AudioContext & { outputLatency?: number }).outputLatency ?? 0;
    return base + output;
  }

  /**
   * Registers the record and its calibration gain. The AudioContext is created
   * lazily in `start()`: creating one here would run outside a user gesture,
   * and a suspended context would leave `resume()` pending (AGENTS rule).
   */
  load(record: Record, gain: number): void {
    this.stop();
    this.record = record;
    this.gain = gain;
    this.position = 0;
    this.velocity = 0;
    this.capture = null;
    this.hooks.onState?.(this.state());
  }

  /**
   * Creates/resumes the context and clones the record into the worklet.
   * Must run inside a user gesture; arming early keeps the first scratch free
   * of module-load latency.
   */
  async prepare(): Promise<void> {
    if (!this.record) {
      throw new Error('no record loaded');
    }
    await this.engine.ensureRunning();
    if (!this.engine.isLoaded) {
      await this.engine.load(this.record, this.gain);
    }
  }

  /** Starts the transport from `position`. Must come from a user gesture. */
  async start(position: number, velocity = 0): Promise<void> {
    await this.prepare();
    // Arming from a click: snap the playhead, then fade in from silence.
    this.position = position;
    this.velocity = velocity;
    this.running = true;
    this.engine.seek(position);
    this.engine.setTargetVelocity(velocity);
    this.engine.setRunning(true);
    this.hooks.onState?.(this.state());
  }

  /** Scratch velocity target. Recorded into the gesture when capturing. */
  setVelocity(velocity: number): void {
    this.velocity = velocity;
    this.engine.setTargetVelocity(velocity);
    if (this.capture && this.running) {
      const now = performance.now();
      const times = this.capture.times;
      const values = this.capture.values;
      const t = (now - this.capture.startMs) / 1000;
      // Keyframes must be strictly increasing; coalesce same-millisecond moves.
      if (times.length === 0 || t > times[times.length - 1]) {
        times.push(t);
        values.push(velocity);
      } else {
        values[values.length - 1] = velocity;
      }
    }
    this.hooks.onState?.(this.state());
  }

  /** Jumps the playhead (nudge / freeze). */
  seek(position: number): void {
    const clamped = position < -0.05 ? -0.05 : position > 1.05 ? 1.05 : position;
    this.position = clamped;
    this.engine.seek(clamped);
    this.hooks.onState?.(this.state());
  }

  stop(): void {
    this.running = false;
    this.engine.setRunning(false);
    this.engine.setTargetVelocity(0);
    this.hooks.onState?.(this.state());
  }

  /** Clears the worklet voice, e.g. before a rescan. */
  unload(): void {
    this.stop();
    this.record = null;
    this.capture = null;
    this.position = 0;
    this.velocity = 0;
    this.hooks.onState?.(this.state());
  }

  // ── gesture capture (D5) ─────────────────────────────────

  beginCapture(): void {
    this.capture = { startPosition: this.position, startMs: performance.now(), times: [0], values: [this.velocity] };
  }

  endCapture(): void {
    if (!this.capture) {
      return;
    }
    const now = performance.now();
    const t = (now - this.capture.startMs) / 1000;
    this.capture.times.push(t);
    this.capture.values.push(0);
  }

  get capturedGesture(): CapturedGesture | null {
    const capture = this.capture;
    if (!capture || capture.values.length < 2) {
      return null;
    }
    const durationS = capture.times[capture.times.length - 1];
    if (!(durationS >= MIN_GESTURE_SEC)) {
      return null;
    }
    return {
      envelope: keyframeEnvelope(capture.times, capture.values),
      durationS,
      startPosition: capture.startPosition,
    };
  }

  /** Renders the captured gesture through the offline path — same kernel, same gain. */
  async renderCaptured(bitDepth: BitDepth): Promise<Uint8Array | null> {
    const record = this.record;
    const gesture = this.capturedGesture;
    if (!record || !gesture) {
      return null;
    }
    const sampleRate = this.engine.sampleRate ?? record.params.sampleRate;
    const nOut = Math.max(2, Math.ceil((gesture.durationS * sampleRate) / record.params.hop) + 1);
    return await this.offline.encodeWav(record, {
      sampleRate,
      envelope: gesture.envelope,
      nOut,
      startPosition: gesture.startPosition,
      gain: this.gain,
      bitDepth,
    });
  }

  dispose(): void {
    this.engine.dispose();
    this.offline.dispose();
  }
}
