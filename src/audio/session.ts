import {
  constantVelocity,
  deriveFrames,
  playheadPositions,
  type Record,
  type BitDepth,
  type VelocityEnvelope,
} from '../core/index.ts';
import { computeCalibration, measurePeak, type Calibration } from './calibrate.ts';
import { OfflineRenderer } from './offline.ts';
import { PlaybackEngine, type PlaybackHandle } from './playback.ts';
import { positionAtTime } from './timeline.ts';

export interface TransportState {
  playing: boolean;
  calibrated: boolean;
  peak: number;
  gain: number;
  /** Wall-clock length of one pass at the current rate. */
  passSeconds: number;
  velocity: number;
}

export interface SessionHooks {
  onPosition?: (p: number) => void;
  onState?: (state: TransportState) => void;
  onEnd?: () => void;
}

/**
 * Owns the audio side of a loaded record: calibration, transport, export.
 * The UI layer never touches Web Audio directly.
 *
 * Calibration (spec §5.4): one unnormalized 1× probe render gives the record's
 * peak; every later render (any velocity, preview, export) is scaled by that
 * one gain, so what you hear equals what you export.
 */
export class AudioSession {
  private readonly engine = new PlaybackEngine();
  private readonly offline = new OfflineRenderer();
  private record: Record | null = null;
  private calibration: Calibration = { peak: 0, gain: 1, ceiling: 0.9 };
  private probe: Float32Array | null = null;
  private handle: PlaybackHandle | null = null;
  private positions: Float64Array | null = null;
  private hopSeconds = 0;
  private lastPosition = 0;
  private hooks: SessionHooks = {};
  private velocity = 1;
  private cachedPass: { velocity: number; startPosition: number; samples: Float32Array } | null = null;

  setHooks(hooks: SessionHooks): void {
    this.hooks = hooks;
  }

  /** Device rate; creating a suspended context is silent, so this is safe. */
  get sampleRate(): number {
    return this.engine.ensureContext().sampleRate;
  }

  get isLoaded(): boolean {
    return this.record !== null;
  }

  get isPlaying(): boolean {
    return this.handle !== null;
  }

  get currentPosition(): number {
    return this.lastPosition;
  }

  get currentVelocity(): number {
    return this.velocity;
  }

  get calibrationState(): Calibration {
    return this.calibration;
  }

  /** Loads a record and measures its loudness with one 1× pass. */
  async load(record: Record, sampleRate: number): Promise<TransportState> {
    this.stop();
    this.unload();
    this.record = record;
    this.hopSeconds = record.params.hop / sampleRate;
    this.velocity = 1;
    this.lastPosition = 0;

    const raw = await this.offline.renderAudio(record, {
      sampleRate,
      envelope: constantVelocity(1),
      nOut: deriveFrames(record.params, sampleRate),
      gain: 1,
    });
    this.calibration = computeCalibration(measurePeak(raw), record.params.peakCeiling);
    this.probe = raw;
    this.hooks.onState?.(this.state());
    return this.state();
  }

  unload(): void {
    this.stop();
    this.record = null;
    this.probe = null;
    this.cachedPass = null;
    this.positions = null;
    this.lastPosition = 0;
    this.calibration = { peak: 0, gain: 1, ceiling: 0.9 };
  }

  state(): TransportState {
    return {
      playing: this.handle !== null,
      calibrated: this.probe !== null,
      peak: this.calibration.peak,
      gain: this.calibration.gain,
      passSeconds: this.record ? this.record.params.durationS / Math.max(1e-6, Math.abs(this.velocity)) : 0,
      velocity: this.velocity,
    };
  }

  /**
   * Renders (or reuses) the pass for a velocity and starts it. Must be called
   * from a user gesture so the AudioContext can be created/resumed.
   */
  async play(velocity: number, startPosition: number): Promise<void> {
    const record = this.record;
    if (!record) {
      throw new Error('no record loaded');
    }
    const v = Math.min(4, Math.max(0.25, Math.abs(velocity))) * (velocity < 0 ? -1 : 1);
    this.velocity = v;
    await this.engine.ensureRunning();
    this.stop();

    const samples = await this.passFor(v, startPosition);
    this.positions = playheadPositions(
      record.params,
      constantVelocity(v),
      Math.max(2, Math.ceil(samples.length / record.params.hop) + 2),
      this.sampleRate,
      startPosition,
    );

    this.handle = this.engine.play({
      record,
      samples,
      sampleRate: this.sampleRate,
      velocity: v,
      startPosition,
      onPosition: (p) => {
        this.lastPosition = p;
        this.hooks.onPosition?.(p);
      },
      onEnd: () => {
        this.handle = null;
        this.hooks.onState?.(this.state());
        this.hooks.onEnd?.();
      },
    });
    this.hooks.onState?.(this.state());
  }

  /** Calibrated samples for one pass at `velocity`, rendered once and cached. */
  private async passFor(velocity: number, startPosition: number): Promise<Float32Array> {
    const record = this.record!;
    if (
      this.cachedPass &&
      Math.abs(this.cachedPass.velocity - velocity) < 1e-6 &&
      Math.abs(this.cachedPass.startPosition - startPosition) < 1e-6
    ) {
      return this.cachedPass.samples;
    }
    if (Math.abs(velocity - 1) < 1e-6 && startPosition === 0 && this.probe) {
      const scaled = new Float32Array(this.probe.length);
      const gain = this.calibration.gain;
      for (let i = 0; i < scaled.length; i++) {
        scaled[i] = this.probe[i] * gain;
      }
      this.cachedPass = { velocity, startPosition, samples: scaled };
      return scaled;
    }
    const speed = Math.max(1e-6, Math.abs(velocity));
    const nOut = Math.max(
      2,
      Math.ceil((record.params.durationS * this.sampleRate) / (record.params.hop * speed)) + 1,
    );
    const envelope: VelocityEnvelope = constantVelocity(velocity);
    const samples = await this.offline.renderAudio(record, {
      sampleRate: this.sampleRate,
      envelope,
      nOut,
      startPosition,
      gain: this.calibration.gain,
    });
    this.cachedPass = { velocity, startPosition, samples };
    return samples;
  }

  stop(): void {
    if (this.handle) {
      this.handle.stop();
      this.handle = null;
    }
    this.engine.stop();
  }

  /** Drops cached audio so the next play re-renders (e.g. after a rescan). */
  invalidate(): void {
    this.cachedPass = null;
  }

  async exportWav(bitDepth: BitDepth): Promise<Uint8Array> {
    const record = this.record;
    if (!record) {
      throw new Error('no record loaded');
    }
    return await this.offline.encodeWav(record, {
      sampleRate: this.sampleRate,
      envelope: constantVelocity(this.velocity),
      nOut: deriveFrames(record.params, this.sampleRate),
      gain: this.calibration.gain,
      bitDepth,
    });
  }

  positionAt(tSec: number): number {
    if (!this.positions) {
      return 0;
    }
    return positionAtTime(this.positions, this.hopSeconds, tSec);
  }

  dispose(): void {
    this.stop();
    this.engine.dispose();
    this.offline.dispose();
  }
}
