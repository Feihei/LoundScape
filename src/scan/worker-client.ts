import type { Params, Record } from '../core/index.ts';
import type { CombPose, RayFieldBounds } from './scanner.ts';
import type { ScanWorkerIn, ScanWorkerOut } from './protocol.ts';

export interface ScanWorkerOptions {
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

/**
 * Runs a scan in a module worker. `positions`/`indices` buffers are
 * transferred (detached on the caller side). Resolves null when aborted.
 *
 * Kept as the one-shot path (fresh worker per scan, terminated after); the
 * app uses `ScanClient`, which keeps one worker — and one BVH — alive for
 * both scanning and comb mode.
 */
export function scanInWorker(
  positions: Float32Array,
  indices: Uint32Array,
  params: Params,
  options: ScanWorkerOptions = {},
): Promise<Record | null> {
  const worker = new Worker(new URL('./scan.worker.ts', import.meta.url), { type: 'module' });
  return new Promise<Record | null>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      worker.postMessage({ type: 'cancel' } as ScanWorkerIn);
    };
    const settle = (action: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      options.signal?.removeEventListener('abort', onAbort);
      worker.terminate();
      action();
    };

    worker.onmessage = (event: MessageEvent<ScanWorkerOut>) => {
      const message = event.data;
      switch (message.type) {
        case 'progress':
          options.onProgress?.(message.done, message.total);
          break;
        case 'cancelled':
          settle(() => resolve(null));
          break;
        case 'done':
          if (message.ok) {
            settle(() =>
              resolve({
                rows: message.rows,
                frames: message.frames,
                matrix: message.matrix,
                params: message.params,
              }),
            );
          } else {
            settle(() => reject(new Error(message.error)));
          }
          break;
      }
    };
    worker.onerror = (event) => {
      settle(() => reject(new Error(event.message)));
    };

    if (options.signal?.aborted) {
      settle(() => resolve(null));
      return;
    }
    options.signal?.addEventListener('abort', onAbort);

    const request: ScanWorkerIn = { type: 'scan', positions, indices, params };
    worker.postMessage(request, [positions.buffer as ArrayBuffer, indices.buffer as ArrayBuffer]);
  });
}

export interface ScanClientScanOptions {
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

export interface CombSample {
  seq: number;
  column: Float32Array;
}

/**
 * Main-thread handle on the persistent scan worker. Owns setup → scan → comb
 * message correlation. Comb replies resolve in order; when poses are issued
 * faster than they are sampled the caller drops stale columns (latest wins).
 */
export class ScanClient {
  private worker: Worker | null = null;
  private seq = 0;
  private setupPending: { resolve: (box: RayFieldBounds) => void; reject: (e: Error) => void } | null = null;
  private scanPending: {
    resolve: (record: Record | null) => void;
    reject: (e: Error) => void;
    options: ScanClientScanOptions;
    onAbort: () => void;
  } | null = null;
  private combPending = new Map<number, { resolve: (s: CombSample) => void; reject: (e: Error) => void }>();

  private ensureWorker(): Worker {
    if (this.worker) {
      return this.worker;
    }
    const worker = new Worker(new URL('./scan.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<ScanWorkerOut>) => this.handle(event.data);
    worker.onerror = (event) => this.fail(new Error(event.message));
    this.worker = worker;
    return worker;
  }

  /**
   * Installs geometry as the worker's shared field. Buffers are transferred
   * (detached on the caller side). Replaces any previously installed field.
   */
  setup(positions: Float32Array, indices: Uint32Array): Promise<RayFieldBounds> {
    const worker = this.ensureWorker();
    return new Promise<RayFieldBounds>((resolve, reject) => {
      this.setupPending = { resolve, reject };
      worker.postMessage(
        { type: 'setup', positions, indices } satisfies ScanWorkerIn,
        [positions.buffer as ArrayBuffer, indices.buffer as ArrayBuffer],
      );
    });
  }

  /** Full record cut over the installed field. Resolves null when aborted. */
  scan(params: Params, options: ScanClientScanOptions = {}): Promise<Record | null> {
    const worker = this.ensureWorker();
    return new Promise<Record | null>((resolve, reject) => {
      if (options.signal?.aborted) {
        resolve(null);
        return;
      }
      const onAbort = () => worker.postMessage({ type: 'cancel' } satisfies ScanWorkerIn);
      options.signal?.addEventListener('abort', onAbort);
      this.scanPending = { resolve, reject, options, onAbort };
      worker.postMessage({ type: 'scan', params } satisfies ScanWorkerIn);
    });
  }

  /** One live comb column. Errors reject every outstanding comb request. */
  sampleComb(pose: CombPose, params: Params): Promise<CombSample> {
    const worker = this.ensureWorker();
    const seq = ++this.seq;
    return new Promise<CombSample>((resolve, reject) => {
      this.combPending.set(seq, { resolve, reject });
      worker.postMessage({ type: 'comb', seq, pose, params } satisfies ScanWorkerIn);
    });
  }

  /** Frees the worker's field (e.g. model unloaded); the worker stays usable. */
  release(): void {
    this.worker?.postMessage({ type: 'release' } satisfies ScanWorkerIn);
  }

  dispose(): void {
    const worker = this.worker;
    this.worker = null;
    worker?.terminate();
    this.fail(new Error('scan client disposed'));
  }

  private fail(error: Error): void {
    if (this.setupPending) {
      const pending = this.setupPending;
      this.setupPending = null;
      pending.reject(error);
    }
    if (this.scanPending) {
      const pending = this.scanPending;
      this.scanPending = null;
      pending.options.signal?.removeEventListener('abort', pending.onAbort);
      pending.reject(error);
    }
    for (const pending of this.combPending.values()) {
      pending.reject(error);
    }
    this.combPending.clear();
  }

  private handle(message: ScanWorkerOut): void {
    switch (message.type) {
      case 'bounds': {
        const pending = this.setupPending;
        this.setupPending = null;
        pending?.resolve(message.box);
        break;
      }
      case 'progress': {
        this.scanPending?.options.onProgress?.(message.done, message.total);
        break;
      }
      case 'cancelled': {
        const pending = this.scanPending;
        this.scanPending = null;
        pending?.options.signal?.removeEventListener('abort', pending.onAbort);
        pending?.resolve(null);
        break;
      }
      case 'done': {
        const pending = this.scanPending;
        this.scanPending = null;
        pending?.options.signal?.removeEventListener('abort', pending.onAbort);
        if (!pending) {
          break;
        }
        if (message.ok) {
          pending.resolve({
            rows: message.rows,
            frames: message.frames,
            matrix: message.matrix,
            params: message.params,
          });
        } else {
          pending.reject(new Error(message.error));
        }
        break;
      }
      case 'combColumn': {
        const pending = this.combPending.get(message.seq);
        this.combPending.delete(message.seq);
        pending?.resolve({ seq: message.seq, column: message.column });
        break;
      }
      case 'error': {
        // Setup and comb failures arrive here; a scan failure is `done`.
        if (this.setupPending) {
          const pending = this.setupPending;
          this.setupPending = null;
          pending.reject(new Error(message.error));
        }
        for (const pending of this.combPending.values()) {
          pending.reject(new Error(message.error));
        }
        this.combPending.clear();
        break;
      }
    }
  }
}
