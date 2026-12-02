import { deriveFrames, type Record, type VelocityEnvelope, type BitDepth } from '../core/index.ts';
import type { RenderRequest, RenderResponse } from './protocol.ts';

export interface RenderOptions {
  sampleRate: number;
  envelope: VelocityEnvelope;
  /** Output grains; defaults to one 1× traversal at `sampleRate`. */
  nOut?: number;
  startPosition?: number;
  /** Session calibration gain applied after the render. */
  gain?: number;
}

interface PendingEntry {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

/**
 * Offline render in a worker. Records are structured-cloned in, so the main
 * thread keeps its copy for the landscape and the panel readouts.
 */
export class OfflineRenderer {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingEntry>();

  private ensureWorker(): Worker {
    if (this.worker) {
      return this.worker;
    }
    const worker = new Worker(new URL('./render.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<RenderResponse>) => {
      const message = event.data;
      const entry = this.pending.get(message.id);
      if (!entry) {
        return;
      }
      this.pending.delete(message.id);
      if (message.type === 'error') {
        entry.reject(new Error(message.error));
      } else if (message.type === 'audio') {
        entry.resolve(message.samples);
      } else {
        entry.resolve(message.bytes);
      }
    };
    worker.onerror = (event) => {
      const error = new Error(event.message || 'render worker failed');
      for (const entry of this.pending.values()) {
        entry.reject(error);
      }
      this.pending.clear();
    };
    this.worker = worker;
    return worker;
  }

  private send(request: RenderRequest): Promise<unknown> {
    const worker = this.ensureWorker();
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject });
      worker.postMessage(request);
    });
  }

  private base(record: Record, options: RenderOptions) {
    return {
      record,
      envelope: options.envelope,
      sampleRate: options.sampleRate,
      nOut: options.nOut ?? deriveFrames(record.params, options.sampleRate),
      startPosition: options.startPosition ?? 0,
      gain: options.gain ?? 1,
    };
  }

  async renderAudio(record: Record, options: RenderOptions): Promise<Float32Array> {
    const request: RenderRequest = { ...this.base(record, options), id: this.nextId++, type: 'render' };
    return (await this.send(request)) as Float32Array;
  }

  async encodeWav(record: Record, options: RenderOptions & { bitDepth: BitDepth }): Promise<Uint8Array> {
    const request: RenderRequest = {
      ...this.base(record, options),
      id: this.nextId++,
      type: 'wav',
      bitDepth: options.bitDepth,
    };
    return (await this.send(request)) as Uint8Array;
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
    this.pending.clear();
  }
}
