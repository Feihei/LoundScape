import type { Record } from '../core/index.ts';
import workletUrl from './scratch.worklet.ts?worker&url';
import { kickStart } from './unlock.ts';
import type { ScratchIn, ScratchTelemetry } from './worklet-protocol.ts';

export const PROCESSOR_NAME = 'loundscape-scratch';

export interface ScratchEngineHooks {
  onTelemetry?: (telemetry: ScratchTelemetry) => void;
  onError?: (error: Error) => void;
}

/**
 * Main-thread side of the realtime voice. Owns the AudioWorkletNode and the
 * message channel; the DSP lives in the worklet (`RealtimeVoice`).
 *
 * The module is loaded lazily on the first `load`, which must happen inside a
 * user gesture (AGENTS: never autoplay).
 */
export class ScratchEngine {
  private context: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private ready: Promise<AudioWorkletNode> | null = null;
  private hooks: ScratchEngineHooks = {};

  setHooks(hooks: ScratchEngineHooks): void {
    this.hooks = hooks;
  }

  get sampleRate(): number | null {
    return this.context?.sampleRate ?? null;
  }

  /** Exposed for latency readouts; null until a context exists. */
  get audioContext(): AudioContext | null {
    return this.context;
  }

  get isLoaded(): boolean {
    return this.node !== null;
  }

  /** Creates or resumes the context. Call from a click/keypress handler. */
  async ensureRunning(): Promise<AudioContext> {
    if (!this.context) {
      this.context = new AudioContext({ latencyHint: 'interactive' });
    }
    if (this.context.state === 'suspended') {
      await this.context.resume();
      // iOS only opens the output pipeline after a buffer source has started;
      // see unlock.ts.
      kickStart(this.context);
    }
    return this.context;
  }

  private async ensureNode(context: AudioContext): Promise<AudioWorkletNode> {
    if (this.node) {
      return this.node;
    }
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
        node.port.onmessage = (event: MessageEvent<ScratchTelemetry | { type: 'error'; error: string }>) => {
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
        this.node = node;
        return node;
      })();
    }
    try {
      return await this.ready;
    } catch (error) {
      // A failed module load must not poison later attempts.
      this.ready = null;
      throw error;
    }
  }

  /** Clones the record into the worklet with the session calibration gain. */
  async load(record: Record, gain: number): Promise<void> {
    const context = await this.ensureRunning();
    const node = await this.ensureNode(context);
    const message: ScratchIn = {
      type: 'record',
      record: { ...record, matrix: record.matrix.slice() },
      sampleRate: context.sampleRate,
      gain,
    };
    node.port.postMessage(message);
  }

  send(message: Omit<Extract<ScratchIn, { type: 'control' }>, 'type'>): void {
    this.node?.port.postMessage({ type: 'control', ...message } satisfies ScratchIn);
  }

  setTargetVelocity(velocity: number): void {
    this.send({ targetVelocity: velocity });
  }

  setRunning(running: boolean): void {
    this.send({ running });
  }

  seek(position: number): void {
    this.send({ seek: position });
  }

  dispose(): void {
    this.node?.port.postMessage({ type: 'dispose' } satisfies ScratchIn);
    this.node?.disconnect();
    this.node = null;
    this.ready = null;
    void this.context?.close();
    this.context = null;
  }
}
