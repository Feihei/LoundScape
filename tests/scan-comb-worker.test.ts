import { beforeAll, describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh } from 'three';
import { extractWorldGeometry } from '../src/scan/geometry.ts';
import type { ScanWorkerIn, ScanWorkerOut } from '../src/scan/protocol.ts';
import { scanParams } from './scan-helpers.ts';

type Handler = (event: MessageEvent<ScanWorkerIn>) => void;

interface SimulatedScope {
  messages: ScanWorkerOut[];
  send(message: ScanWorkerIn): void;
}

/**
 * Loads the worker module against a simulated `self`. The module binds its
 * scope at import time, so one file shares one scope — the persistent field
 * survives between tests, which is exactly the behaviour under test.
 */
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

describe('persistent scan worker (comb protocol)', () => {
  // The worker module binds `self` at import time, so the whole file shares
  // one simulated scope — and one persistent field, which is the behaviour
  // under test. Each test re-installs its own geometry via `setup`.
  let worker: SimulatedScope;
  beforeAll(async () => {
    worker = await loadWorker();
  });

  it('installs a field, answers comb columns with matching seq, and honours release', async () => {
    const params = scanParams(8, 16);
    const { positions, indices } = extractWorldGeometry(new Mesh(new BoxGeometry(2, 1, 2)));

    worker.send({ type: 'setup', positions, indices });
    await waitFor(() => worker.messages.some((m) => m.type === 'bounds'));
    const bounds = worker.messages.find((m) => m.type === 'bounds');
    if (!bounds || bounds.type !== 'bounds') {
      throw new Error('no bounds reply');
    }
    expect(bounds.box.maxX - bounds.box.minX).toBeCloseTo(2, 5);

    const before = worker.messages.length;
    worker.send({
      type: 'comb',
      seq: 7,
      pose: { cx: 0, cz: 0, angle: 0, length: 1.5 },
      params,
    });
    await waitFor(() => worker.messages.slice(before).some((m) => m.type === 'combColumn'));
    const reply = worker.messages.slice(before).find((m) => m.type === 'combColumn');
    if (!reply || reply.type !== 'combColumn') {
      throw new Error('no combColumn reply');
    }
    expect(reply.seq).toBe(7);
    expect(reply.column.length).toBe(params.yRows);
    // The comb lies along X across the box: every row hits the top face.
    for (const m of reply.column) {
      expect(m).toBeGreaterThan(0);
    }

    // A pose off the model is silent.
    const before2 = worker.messages.length;
    worker.send({
      type: 'comb',
      seq: 8,
      pose: { cx: 100, cz: 100, angle: 0, length: 1 },
      params,
    });
    await waitFor(() => worker.messages.slice(before2).some((m) => m.type === 'combColumn'));
    const empty = worker.messages.slice(before2).find((m) => m.type === 'combColumn');
    if (!empty || empty.type !== 'combColumn') {
      throw new Error('no second combColumn reply');
    }
    expect(empty.seq).toBe(8);
    expect(empty.column.every((m) => m === 0)).toBe(true);

    // After release the field is gone: comb requests fail loudly…
    worker.send({ type: 'release' });
    const before3 = worker.messages.length;
    worker.send({ type: 'comb', seq: 9, pose: { cx: 0, cz: 0, angle: 0, length: 1 }, params });
    await waitFor(() => worker.messages.slice(before3).some((m) => m.type === 'error'));
    const error = worker.messages.slice(before3).find((m) => m.type === 'error');
    expect(error?.type).toBe('error');

    // …and a scan without geometry (and without inline positions) reports it.
    worker.send({ type: 'scan', params });
    await waitFor(() =>
      worker.messages
        .slice(before3)
        .some((m) => m.type === 'done' && !m.ok),
    );
  });

  it('runs a full scan over the installed field without re-sending geometry', async () => {
    const params = scanParams(16, 8);
    const { positions, indices } = extractWorldGeometry(new Mesh(new BoxGeometry(2, 1, 2)));

    worker.send({ type: 'setup', positions, indices });
    await waitFor(() => worker.messages.some((m) => m.type === 'bounds'));

    const before = worker.messages.length;
    worker.send({ type: 'scan', params });
    await waitFor(() => worker.messages.slice(before).some((m) => m.type === 'done'));
    const done = worker.messages.slice(before).find((m) => m.type === 'done');
    if (!done || done.type !== 'done' || !done.ok) {
      throw new Error('field scan did not finish successfully');
    }
    expect(done.rows).toBe(8);
    expect(done.frames).toBe(16);
    expect(done.matrix.length).toBe(8 * 16);
    expect(done.matrix[0]).toBeCloseTo(1, 5);
  });
});
