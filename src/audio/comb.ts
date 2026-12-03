import { type Params } from '../core/index.ts';
import { calibrateComb } from './calibrate.ts';
import workletUrl from './comb.worklet.ts?worker&url';
import { kickStart } from './unlock.ts';
import type { CombIn, CombOut } from './worklet-protocol.ts';

export const PROCESSOR_NAME = 'loundscape-comb';

export interface CombSessionHooks {
  onTelemetry?: (telemetry: { running: boolean; energy: number }) => void;
  onError?: (error: Error) => void;
  onState?: () => void;
}

/** Rate at which column snapshots cross into the worklet, independent of pointer rate. */
const COLUMN_SEND_INTERVAL_MS = 33;

/**
 * Main-thread side of comb mode (spec §6.1): owns the comb AudioWorkletNode,
 * forwards latest-wins column snapshots at ~30 Hz, and fixes one loudness
 * gain per load — from the record's calibration when one exists, otherwise
 * from a probe render of the first comb column.
 */
export class CombSession {
  private context: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private ready: Promise<AudioWorkletNode> | null = null;
  private params: Params | null = null;
  private gain = 1;
  private running = false;
  private latest: Float32Array | null = null;
  private lastSentMs = -Infinity;
  private hooks: CombSessionHooks = {};

  setHooks(hooks: CombSessionHooks): void {
    this.hooks = hooks;
  }

  get isPrepared(): boolean {
    return this.node !== null;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Exposed for latency readouts; null until a context exists. */
  get audioContext(): AudioContext | null {
    return this.context;
  }

  /**
   * Arms the session with synthesis params and the loudness gain. Must run
   * inside a user gesture (`prepare` creates/resumes the AudioContext).
   */
  async prepare(params: Params, gain: number): Promise<void> {
    this.params = params;
    this.gain = gain;
    await this.ensureNode();
  }

  /**
   * Chooses the session gain before arming: the record's calibration when a
   * calibrated record exists, otherwise a probe render from the comb's first
   * column. One gain per load, shared by everything that sounds (spec §6.1).
   */
  static gainFor(params: Params, firstColumn: Float32Array | null, recordGain: number | null, sampleRate: number): number {
    if (recordGain !== null && Number.isFinite(recordGain) && recordGain > 0) {
      return recordGain;
    }
    if (!firstColumn || !firstColumn.some((m) => m > 0)) {
      return 1;
    }
    return calibrateComb(params, firstColumn, sampleRate).gain;
  }

  /**
   * Pushes a comb column snapshot. The newest call always wins; sends are
   * rate-limited to `COLUMN_SEND_INTERVAL_MS`, and `flush` forces the latest
   * through (used on start, when the first column must not be delayed).
   */
  setColumn(column: Float32Array): void {
    if (!this.params || column.length !== this.params.yRows) {
      return;
    }
    this.latest = column;
    this.flush(false);
  }

  private flush(force: boolean): void {
    const node = this.node;
    const latest = this.latest;
    if (!node || !latest) {
      return;
    }
    const now = performance.now();
    if (!force && now - this.lastSentMs < COLUMN_SEND_INTERVAL_MS) {
      return;
    }
    this.lastSentMs = now;
    node.port.postMessage({ type: 'column', column: latest.slice() } satisfies CombIn);
  }

  async start(): Promise<void> {
    if (!this.params) {
      throw new Error('comb session is not prepared');
    }
    await this.ensureNode();
    this.running = true;
    // The first column must reach the voice now, not on the next interval.
    this.flush(true);
    this.node?.port.postMessage({ type: 'control', running: true } satisfies CombIn);
    this.hooks.onState?.();
  }

  stop(): void {
    this.running = false;
    this.node?.port.postMessage({ type: 'control', running: false } satisfies CombIn);
    this.hooks.onState?.();
  }

  unload(): void {
    this.stop();
    if (this.node) {
      this.node.port.postMessage({ type: 'dispose' } satisfies CombIn);
    }
    this.params = null;
    this.latest = null;
    this.lastSentMs = -Infinity;
    this.hooks.onState?.();
  }

  /**
   * Creates/resumes the context and loads the worklet module. Must run inside
   * a user gesture (AGENTS: never autoplay); arming early keeps the first
   * comb note free of module-load latency.
   */
  private async ensureNode(): Promise<AudioWorkletNode> {
    if (!this.params) {
      throw new Error('comb session is not prepared');
    }
    if (!this.context) {
      this.context = new AudioContext({ latencyHint: 'interactive' });
    }
    if (this.context.state === 'suspended') {
      await this.context.resume();
      // iOS only opens the output pipeline after a buffer source has started;
      // see unlock.ts.
      kickStart(this.context);
    }
    const context = this.context;
    if (!this.node) {
      if (!this.ready) {
        this.ready = (async () => {
          if (!context.audioWorklet) {
            throw new Error('AudioWorklet is unavailable (needs a secure context)');
          }
          await context.audioWorklet.addModule(workletUrl);
          const node = new AudioWorkletNode(context, PROCESSOR_NAME, {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [1],
          });
          node.port.onmessage = (event: MessageEvent<CombOut>) => {
            const message = event.data;
            if (message.type === 'telemetry') {
              this.hooks.onTelemetry?.(message);
            } else if (message.type === 'error') {
              this.hooks.onError?.(new Error(message.error));
            }
          };
          node.connect(context.destination);
          // Worklet-only graphs stay silent on iOS until a buffer source has
          // run once; see unlock.ts.
          kickStart(context);
          return node;
        })();
      }
      try {
        this.node = await this.ready;
      } catch (error) {
        // A failed module load must not poison later attempts.
        this.ready = null;
        throw error;
      }
      this.node.port.postMessage({
        type: 'params',
        params: this.params,
        sampleRate: context.sampleRate,
        gain: this.gain,
      } satisfies CombIn);
    }
    return this.node;
  }

  dispose(): void {
    this.node?.port.postMessage({ type: 'dispose' } satisfies CombIn);
    this.node?.disconnect();
    this.node = null;
    this.ready = null;
    void this.context?.close();
    this.context = null;
    this.params = null;
    this.latest = null;
  }
}
