/**
 * Offline render protocol between the main thread and the render worker.
 *
 * `gain` is applied after the render so playback, preview and export all use
 * the one loudness calibration measured from the 1× pass (spec §5.4): the same
 * envelope therefore sounds identical on the speakers and in the WAV.
 */
import type { VelocityEnvelope, Record, BitDepth } from '../core/index.ts';

export interface RenderRequestBase {
  id: number;
  record: Record;
  envelope: VelocityEnvelope;
  sampleRate: number;
  nOut: number;
  startPosition: number;
  /** Post-render linear gain; 1 leaves the samples untouched. */
  gain: number;
}

export interface RenderAudioRequest extends RenderRequestBase {
  type: 'render';
}

export interface RenderWavRequest extends RenderRequestBase {
  type: 'wav';
  bitDepth: BitDepth;
}

export type RenderRequest = RenderAudioRequest | RenderWavRequest;

export type RenderResponse =
  | { type: 'audio'; id: number; samples: Float32Array }
  | { type: 'wav'; id: number; bytes: Uint8Array }
  | { type: 'error'; id: number; error: string };

/** Scales in place; avoids a second Float32Array for multi-second renders. */
export function scaleSamples(samples: Float32Array, gain: number): Float32Array {
  if (gain === 1) {
    return samples;
  }
  for (let i = 0; i < samples.length; i++) {
    samples[i] *= gain;
  }
  return samples;
}
