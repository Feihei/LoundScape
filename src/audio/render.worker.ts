import { encodeWavMonoPcm, renderRecord } from '../core/index.ts';
import { scaleSamples, type RenderRequest, type RenderResponse } from './protocol.ts';

interface WorkerScope {
  onmessage: ((event: MessageEvent<RenderRequest>) => void) | null;
  postMessage(message: RenderResponse, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  const request = event.data;
  try {
    // Render unnormalized, then apply the session gain: one calibration for
    // every path (spec §5.4), so exports match what the user just heard.
    const samples = renderRecord(request.record, request.envelope, {
      sampleRate: request.sampleRate,
      nOut: request.nOut,
      startPosition: request.startPosition,
      peakNormalize: false,
    });
    scaleSamples(samples, request.gain);

    if (request.type === 'wav') {
      const bytes = encodeWavMonoPcm(samples, request.sampleRate, request.bitDepth);
      scope.postMessage({ type: 'wav', id: request.id, bytes }, [bytes.buffer as ArrayBuffer]);
      return;
    }
    scope.postMessage({ type: 'audio', id: request.id, samples }, [samples.buffer as ArrayBuffer]);
  } catch (error) {
    scope.postMessage({
      type: 'error',
      id: request.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
