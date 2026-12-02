import { CombVoice } from './comb-voice.ts';
import { COMB_TELEMETRY_HZ, type CombIn, type CombOut } from './worklet-protocol.ts';

/**
 * AudioWorklet shell for the comb voice (spec §6.1). All DSP lives in
 * `CombVoice` (pure TS, tested in Node); this file only bridges the message
 * port and the render callback — same split as `scratch.worklet.ts`.
 *
 * Vite bundles it as a standalone module, so it must have no runtime imports.
 * Worklet-scope rules that fail silently are spelled out there.
 */

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: {
    onmessage: ((event: MessageEvent<CombIn>) => void) | null;
    postMessage(message: CombOut): void;
  };
  constructor(options?: unknown);
}
declare function registerProcessor(
  name: string,
  ctor: new (options?: unknown) => { process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean },
): void;

class CombProcessor extends AudioWorkletProcessor {
  private voice: CombVoice | null = null;
  private readonly telemetryEvery: number;
  private blockCount = 0;

  constructor() {
    super();
    this.telemetryEvery = Math.max(1, Math.round(sampleRate / COMB_TELEMETRY_HZ / 128));
    this.port.onmessage = (event) => this.handle(event.data);
  }

  private handle(message: CombIn): void {
    try {
      switch (message.type) {
        case 'params': {
          this.voice = new CombVoice({
            params: message.params,
            playbackSampleRate: sampleRate,
            gain: message.gain,
          });
          this.port.postMessage({ type: 'ready', rows: message.params.yRows });
          break;
        }
        case 'column': {
          this.voice?.setColumn(message.column);
          break;
        }
        case 'control': {
          if (message.running !== undefined) {
            this.voice?.setRunning(message.running);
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
      voice.render(channel);
      for (let c = 1; c < channels.length; c++) {
        channels[c].set(channel);
      }
      if (this.blockCount++ % this.telemetryEvery === 0) {
        const telemetry = voice.telemetry;
        this.port.postMessage({ type: 'telemetry', running: telemetry.running, energy: telemetry.energy });
      }
    } else if (channel) {
      channel.fill(0);
    }
    // Keep the processor alive across idle gaps: it *is* the transport.
    return true;
  }
}

registerProcessor('loundscape-comb', CombProcessor);
