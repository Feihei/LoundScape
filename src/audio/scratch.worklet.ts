import { RealtimeVoice } from './voice.ts';
import { TELEMETRY_HZ, type ScratchIn, type ScratchOut } from './worklet-protocol.ts';

/**
 * AudioWorklet shell. All DSP lives in `RealtimeVoice` (pure TS, tested in
 * Node); this file only bridges the message port and the render callback.
 *
 * Vite bundles it as a standalone module (`?worker&url`), so it must have no
 * runtime imports: anything reachable here is inlined into the worklet file.
 *
 * Two worklet-scope rules that fail *silently* (the module simply never
 * registers itself, and `addModule` still resolves) — hence spelled out here:
 *   - There is no `self`; use `globalThis` if a global object is needed.
 *   - There is no global `port`; the port belongs to the processor instance.
 */

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: {
    onmessage: ((event: MessageEvent<ScratchIn>) => void) | null;
    postMessage(message: ScratchOut): void;
  };
  constructor(options?: unknown);
}
declare function registerProcessor(
  name: string,
  ctor: new (options?: unknown) => { process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean },
): void;

class ScratchProcessor extends AudioWorkletProcessor {
  private voice: RealtimeVoice | null = null;
  private readonly telemetryEvery: number;
  private blockCount = 0;

  constructor() {
    super();
    // ~30 Hz regardless of the device quantum (128 at 44.1/48 kHz).
    this.telemetryEvery = Math.max(1, Math.round(sampleRate / TELEMETRY_HZ / 128));
    this.port.onmessage = (event) => this.handle(event.data);
  }

  private handle(message: ScratchIn): void {
    try {
      switch (message.type) {
        case 'record': {
          this.voice = new RealtimeVoice({
            record: message.record,
            playbackSampleRate: sampleRate,
            gain: message.gain,
          });
          this.port.postMessage({
            type: 'ready',
            frames: message.record.frames,
            rows: message.record.rows,
          });
          break;
        }
        case 'control': {
          const voice = this.voice;
          if (!voice) {
            break;
          }
          if (message.seek !== undefined) {
            voice.seek(message.seek);
          }
          if (message.targetVelocity !== undefined) {
            voice.setTargetVelocity(message.targetVelocity);
          }
          if (message.running !== undefined) {
            voice.setRunning(message.running);
          }
          break;
        }
        case 'dispose': {
          this.voice = null;
          break;
        }
      }
    } catch (error) {
      this.port.postMessage({ type: 'error', error: error instanceof Error ? error.message : String(error) });
    }
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const channels = outputs[0];
    const channel = channels?.[0];
    const voice = this.voice;
    if (voice && channel) {
      // One mono voice, duplicated across channels: the record is mono, and
      // copying keeps the processor valid for any output channel count.
      voice.render(channel);
      for (let c = 1; c < channels.length; c++) {
        channels[c].set(channel);
      }
      if (this.blockCount++ % this.telemetryEvery === 0) {
        this.port.postMessage({ type: 'telemetry', ...voice.telemetry });
      }
    } else if (channel) {
      channel.fill(0);
    }
    // Keep the processor alive across idle gaps: it *is* the transport.
    return true;
  }
}

registerProcessor('loundscape-scratch', ScratchProcessor);
