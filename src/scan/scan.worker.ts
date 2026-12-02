import type { Params } from '../core/index.ts';
import {
  createFieldScanSession,
  createRayField,
  nextBatchColumns,
  sampleCombColumn,
} from './scanner.ts';
import type { ScanWorkerIn, ScanWorkerOut } from './protocol.ts';

/**
 * Persistent scan worker (spec §6.1): one RayField installed by `setup`
 * serves full record cuts (`scan`) and live comb columns (`comb`). The worker
 * stays alive between requests so the memory-heavy BVH is built once per
 * model; `release` drops the field when the model goes away.
 *
 * Message handling is synchronous per message; a scan runs as a batched async
 * loop that yields to the event loop between batches, so `cancel` and `comb`
 * messages are still delivered mid-scan.
 */

interface WorkerScope {
  onmessage: ((event: MessageEvent<ScanWorkerIn>) => void) | null;
  postMessage(message: ScanWorkerOut, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;
// Starting guess; each scan restarts here and the scheduler converges on
// SCAN_TARGET_BATCH_MS. Restarting (instead of inheriting the previous
// scan's converged batch) keeps the first batches of a new scan interruptible.
const INITIAL_BATCH_COLUMNS = 16;
let batchColumns = INITIAL_BATCH_COLUMNS;
let field: ReturnType<typeof createRayField> | null = null;
let cancelRequested = false;
let scanning = false;

const yieldToEventLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function runScan(params: Params): Promise<void> {
  scanning = true;
  batchColumns = INITIAL_BATCH_COLUMNS;
  try {
    const session = createFieldScanSession(field!, params);
    while (!session.done()) {
      if (cancelRequested) {
        scope.postMessage({ type: 'cancelled' });
        return;
      }
      const started = performance.now();
      session.step(batchColumns);
      // Cheap geometry makes batches faster, so the batch grows; expensive
      // geometry shrinks it back toward the target time slice.
      batchColumns = nextBatchColumns(batchColumns, performance.now() - started);
      scope.postMessage({ type: 'progress', done: session.completed, total: session.frames });
      // Let queued messages (cancel, comb) through between batches.
      await yieldToEventLoop();
    }
    const record = session.result();
    scope.postMessage(
      {
        type: 'done',
        ok: true,
        rows: record.rows,
        frames: record.frames,
        matrix: record.matrix,
        params: record.params,
      },
      [record.matrix.buffer as ArrayBuffer],
    );
  } catch (error) {
    scope.postMessage({ type: 'done', ok: false, error: error instanceof Error ? error.message : String(error) });
  } finally {
    scanning = false;
  }
}

const reportError = (error: unknown): void => {
  scope.postMessage({ type: 'error', error: error instanceof Error ? error.message : String(error) });
};

scope.onmessage = (event) => {
  const message = event.data;
  switch (message.type) {
    case 'cancel': {
      cancelRequested = true;
      return;
    }
    case 'release': {
      field = null;
      return;
    }
    case 'setup': {
      try {
        field = createRayField(message.positions, message.indices);
        scope.postMessage({ type: 'bounds', box: field.bounds });
      } catch (error) {
        field = null;
        reportError(error);
      }
      return;
    }
    case 'comb': {
      if (!field) {
        reportError('comb: no geometry — send setup first');
        return;
      }
      try {
        const column = sampleCombColumn(field, message.pose, message.params);
        scope.postMessage(
          { type: 'combColumn', seq: message.seq, column },
          [column.buffer as ArrayBuffer],
        );
      } catch (error) {
        reportError(error);
      }
      return;
    }
    case 'scan': {
      // Legacy one-shot form: install the field inline (scanInWorker path).
      if ('positions' in message) {
        try {
          field = createRayField(message.positions, message.indices);
        } catch (error) {
          scope.postMessage({
            type: 'done',
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }
      }
      if (!field) {
        scope.postMessage({ type: 'done', ok: false, error: 'scan worker has no geometry — send setup first' });
        return;
      }
      if (scanning) {
        scope.postMessage({ type: 'done', ok: false, error: 'scan worker is busy' });
        return;
      }
      cancelRequested = false;
      void runScan(message.params);
      return;
    }
  }
};
