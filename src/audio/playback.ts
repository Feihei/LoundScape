import { constantVelocity, playheadPositions, type Record, type VelocityEnvelope } from '../core/index.ts';
import { positionAtTime } from './timeline.ts';
import { kickStart } from './unlock.ts';

export interface PlaybackHandle {
  stop(): void;
  readonly ended: Promise<void>;
}

export interface PlaybackRequest {
  record: Record;
  /** Calibrated mono samples (peak ≤ ceiling). */
  samples: Float32Array;
  sampleRate: number;
  velocity: number;
  startPosition: number;
  /** Called at ~30 Hz with the playhead position (0…1, may leave the range). */
  onPosition?: (p: number) => void;
  onEnd?: () => void;
}

const FADE_SEC = 0.012;

/**
 * Offline-playback transport: one rendered pass through an AudioBufferSource.
 * The AudioContext is created/resumed only from a user gesture (AGENTS rule).
 */
export class PlaybackEngine {
  private context: AudioContext | null = null;
  private current: { source: AudioBufferSourceNode; gain: GainNode } | null = null;
  private raf = 0;

  get sampleRate(): number {
    return this.context?.sampleRate ?? 48000;
  }

  /**
   * Creates the context without resuming it. Reading `sampleRate` needs a real
   * device rate, and creating (not starting) a context produces no sound, so
   * scanning can be cut at the true rate before the user ever presses Play.
   */
  ensureContext(): AudioContext {
    if (!this.context) {
      this.context = new AudioContext({ latencyHint: 'interactive' });
    }
    return this.context;
  }

  /** Call from a click/keypress handler. Creates or resumes the context. */
  async ensureRunning(): Promise<AudioContext> {
    const context = this.ensureContext();
    if (context.state === 'suspended') {
      await context.resume();
      // iOS opens the output pipeline lazily; the first buffer source here is
      // the real playback, but the kick makes the session reliable after a
      // resume on WKWebView too. See unlock.ts.
      kickStart(context);
    }
    return context;
  }

  get running(): boolean {
    return this.current !== null;
  }

  play(request: PlaybackRequest): PlaybackHandle {
    const context = this.context;
    if (!context) {
      throw new Error('PlaybackEngine.play requires a running AudioContext');
    }
    this.stop();

    const buffer = context.createBuffer(1, Math.max(1, request.samples.length), request.sampleRate);
    buffer.getChannelData(0).set(request.samples);

    const source = context.createBufferSource();
    source.buffer = buffer;
    const gain = context.createGain();
    source.connect(gain).connect(context.destination);

    const now = context.currentTime;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(1, now + FADE_SEC);
    const fadeOutAt = Math.max(now + FADE_SEC, now + buffer.duration - FADE_SEC);
    gain.gain.setValueAtTime(1, fadeOutAt);
    gain.gain.linearRampToValueAtTime(0, now + buffer.duration);

    // Playhead telemetry follows the same envelope used for the render.
    const envelope: VelocityEnvelope = constantVelocity(request.velocity);
    const hopSeconds = request.record.params.hop / request.sampleRate;
    const nOut = Math.max(1, Math.ceil(buffer.duration / hopSeconds));
    const positions = playheadPositions(
      request.record.params,
      envelope,
      nOut + 2,
      request.sampleRate,
      request.startPosition,
    );

    let endedResolve: () => void = () => {};
    const ended = new Promise<void>((resolve) => {
      endedResolve = resolve;
    });

    const tick = () => {
      const t = Math.max(0, context.currentTime - now);
      const p = positionAtTime(positions, hopSeconds, t);
      request.onPosition?.(p);
      if (this.current?.source === source) {
        this.raf = requestAnimationFrame(tick);
      }
    };

    source.onended = () => {
      if (this.current?.source !== source) {
        return;
      }
      cancelAnimationFrame(this.raf);
      this.current = null;
      request.onPosition?.(positionAtTime(positions, hopSeconds, buffer.duration));
      request.onEnd?.();
      endedResolve();
    };

    source.start(now);
    this.current = { source, gain };
    this.raf = requestAnimationFrame(tick);

    return {
      ended,
      stop: () => this.stopSource(source),
    };
  }

  private stopSource(source: AudioBufferSourceNode): void {
    if (this.current?.source !== source) {
      return;
    }
    const context = this.context!;
    const gain = this.current.gain;
    const now = context.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(gain.gain.value, now);
    gain.gain.linearRampToValueAtTime(0, now + FADE_SEC);
    try {
      source.stop(now + FADE_SEC + 0.002);
    } catch {
      /* already stopped */
    }
    this.current = null;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  stop(): void {
    if (this.current) {
      this.stopSource(this.current.source);
    }
  }

  dispose(): void {
    this.stop();
    void this.context?.close();
    this.context = null;
  }
}
