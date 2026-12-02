import { describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh } from 'three';
import { extractWorldGeometry } from '../src/scan/geometry.ts';
import type { ScanWorkerIn, ScanWorkerOut } from '../src/scan/protocol.ts';
import { scanParams } from './scan-helpers.ts';

type Handler = (event: MessageEvent<ScanWorkerIn>) => void;

interface SimulatedScope {
  messages: ScanWorkerOut[];
  send(message: ScanWorkerIn): void;
}

async function loadWorker(): Promise<SimulatedScope> {
  const messages: ScanWorkerOut[] = [];
  let handler: Handler | null = null;
  const scope = {
    postMessage: (message: ScanWorkerOut) => {
      messages.push(message);
    },
    get onmessage() {
      return handler;
    },
    set onmessage(value: Handler | null) {
      handler = value;
    },
  };
  (globalThis as unknown as { self: unknown }).self = scope;
  await import('../src/scan/scan.worker.ts');
  if (!handler) {
    throw new Error('worker did not register onmessage');
  }
  const current = handler as Handler;
  return {
    messages,
    send: (message) => current({ data: message } as MessageEvent<ScanWorkerIn>),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('timeout waiting for worker message');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('scan worker protocol', () => {
  it('streams progress, returns a matrix, and honours cancel between batches', async () => {
    const worker = await loadWorker();
    const params = scanParams(32, 8);
    const { positions, indices } = extractWorldGeometry(new Mesh(new BoxGeometry(2, 1, 2)));

    worker.send({ type: 'scan', positions, indices, params });
    await waitFor(() => worker.messages.some((m) => m.type === 'done'));
    const progress = worker.messages.filter((m) => m.type === 'progress');
    // Batches are adaptive (time-slice targeted), so the exact progress values
    // are not pinned; assert a monotonic stream that lands on the total.
    const doneAt = progress.map((m) => (m.type === 'progress' ? m.done : -1));
    expect(doneAt.length).toBeGreaterThan(0);
    expect(doneAt[doneAt.length - 1]).toBe(32);
    for (let i = 1; i < doneAt.length; i++) {
      expect(doneAt[i]).toBeGreaterThan(doneAt[i - 1]);
    }
    const done = worker.messages.find((m) => m.type === 'done');
    expect(done?.type).toBe('done');
    if (done?.type === 'done' && done.ok) {
      expect(done.rows).toBe(8);
      expect(done.frames).toBe(32);
      expect(done.matrix.length).toBe(8 * 32);
      expect(done.matrix[0]).toBeCloseTo(1, 5);
    } else {
      throw new Error('scan did not finish successfully');
    }

    const before = worker.messages.length;
    worker.send({ type: 'scan', positions, indices, params });
    await waitFor(() => worker.messages.slice(before).some((m) => m.type === 'progress'));
    worker.send({ type: 'cancel' });
    await waitFor(() => worker.messages.slice(before).some((m) => m.type === 'cancelled'));
    expect(worker.messages.slice(before).some((m) => m.type === 'done')).toBe(false);
  });
});