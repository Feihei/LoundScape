import { describe, expect, it } from 'vitest';
import {
  constantVelocity,
  createRecord,
  makeParams,
  renderRecord,
  rowFrequency,
} from '../src/core/index.ts';
import { RealtimeVoice } from '../src/audio/voice.ts';
import { ScratchGesture, velocityFromDrag } from '../src/ui/scratch-gesture.ts';
import { dominantBin, expectedBinForRow, SR, testParams, toneRecord } from './helpers.ts';

const QUANTUM = 128;

/** Renders `blocks` quanta through the voice, returning the concatenated output. */
function render(voice: RealtimeVoice, blocks: number): Float32Array {
  const out = new Float32Array(blocks * QUANTUM);
  const block = new Float32Array(QUANTUM);
  for (let b = 0; b < blocks; b++) {
    voice.render(block);
    out.set(block, b * QUANTUM);
  }
  return out;
}

describe('RealtimeVoice', () => {
  it('a single active row sounds at that row frequency', () => {
    const row = Math.round(512 * 0.6);
    const record = toneRecord(row, testParams());
    const voice = new RealtimeVoice({ record, playbackSampleRate: SR });
    voice.seek(0.5);
    voice.setTargetVelocity(1);
    voice.setRunning(true);

    const blocks = Math.ceil((0.5 * SR) / QUANTUM);
    const samples = render(voice, blocks);

    // Skip the start fade, then measure over one grain in the steady state.
    const offset = Math.floor(samples.length / 2);
    const expected = Math.round(rowFrequency(record.params, row) / (SR / record.params.fftSize));
    expect(dominantBin(samples, offset, record.params.fftSize)).toBe(expected);
  });

  it('starts and stops with a raised-cosine fade, not a click', () => {
    const record = toneRecord(256, testParams());
    const voice = new RealtimeVoice({ record, playbackSampleRate: SR });
    voice.seek(0.5);
    voice.setTargetVelocity(1);
    voice.setRunning(true);

    const samples = render(voice, 4);
    // The fade is 10 ms ≈ 480 samples at 48 kHz, so the first quantum is a ramp.
    expect(Math.abs(samples[0])).toBeLessThan(1e-3);
    expect(Math.abs(samples[QUANTUM - 1])).toBeGreaterThan(Math.abs(samples[0]));

    voice.setRunning(false);
    const tail = render(voice, 64);
    expect(Math.abs(tail[0])).toBeGreaterThan(0);
    expect(Math.abs(tail[tail.length - 1])).toBeLessThan(1e-6);
  });

  it('is silent before a start and after a stop completes', () => {
    const record = toneRecord(256, testParams());
    const voice = new RealtimeVoice({ record, playbackSampleRate: SR });
    voice.seek(0.5);

    expect(render(voice, 2).every((s) => s === 0)).toBe(true);
    voice.setRunning(true);
    voice.setTargetVelocity(1);
    expect(render(voice, 8).some((s) => s !== 0)).toBe(true);

    voice.setRunning(false);
    render(voice, 64);
    expect(render(voice, 4).every((s) => s === 0)).toBe(true);
  });

  it('a restart after a stop does not replay stale accumulator samples', () => {
    const record = toneRecord(256, testParams());
    const voice = new RealtimeVoice({ record, playbackSampleRate: SR });
    voice.seek(0.5);
    voice.setTargetVelocity(1);
    voice.setRunning(true);
    render(voice, 20);
    voice.setRunning(false);
    render(voice, 128);
    const idle = render(voice, 8);
    expect(idle.every((s) => s === 0)).toBe(true);

    voice.setRunning(true);
    const again = render(voice, 4);
    expect(Math.abs(again[0])).toBeLessThan(1e-3);
  });

  it('applies the session calibration gain', () => {
    const record = toneRecord(256, testParams());
    const plain = new RealtimeVoice({ record, playbackSampleRate: SR });
    const quiet = new RealtimeVoice({ record, playbackSampleRate: SR, gain: 0.25 });
    for (const voice of [plain, quiet]) {
      voice.seek(0.5);
      voice.setTargetVelocity(1);
      voice.setRunning(true);
    }
    const a = render(plain, 32);
    const b = render(quiet, 32);
    let peakA = 0;
    let peakB = 0;
    for (let i = 0; i < a.length; i++) {
      peakA = Math.max(peakA, Math.abs(a[i]));
      peakB = Math.max(peakB, Math.abs(b[i]));
    }
    expect(peakA).toBeGreaterThan(0);
    expect(peakB / peakA).toBeCloseTo(0.25, 4);
  });

  it('is deterministic for the same control sequence', () => {
    const record = toneRecord(300, testParams());
    const run = () => {
      const voice = new RealtimeVoice({ record, playbackSampleRate: SR });
      voice.seek(0.2);
      voice.setRunning(true);
      const first = render(voice, 16);
      voice.setTargetVelocity(2.5);
      const second = render(voice, 16);
      return new Uint8Array(
        new Float32Array([...first, ...second]).buffer,
      );
    };
    expect(Array.from(run())).toEqual(Array.from(run()));
  });

  it('reverse moves the playhead backwards at the requested rate', () => {
    const record = toneRecord(256, testParams());
    const voice = new RealtimeVoice({ record, playbackSampleRate: SR });
    voice.seek(0.75);
    voice.setRunning(true);
    voice.setTargetVelocity(-1);
    render(voice, Math.ceil(SR / QUANTUM / 2));

    // Half a second of reverse at 1× over an 8 s record is 1/16 of the record.
    const expected = 0.75 - 0.5 / record.params.durationS;
    expect(voice.telemetry.p).toBeLessThan(0.75);
    expect(Math.abs(voice.telemetry.p - expected)).toBeLessThan(0.02);
    expect(voice.telemetry.v).toBeLessThan(0);
  });

  it('advances at hop / (rate · durationS) once the smoother settles', () => {
    // Same clock as the offline renderer: one hop per grain, scaled by velocity
    // and by 1 / (sampleRate · durationS), so a 1x pass lasts durationS.
    const params = makeParams({ sampleRate: SR, durationS: 4 });
    const record = createRecord(params);
    const voice = new RealtimeVoice({ record, playbackSampleRate: SR });
    voice.seek(0.1);
    voice.setRunning(true);
    voice.setTargetVelocity(2);

    const settledBlocks = Math.ceil((0.5 * SR) / QUANTUM);
    render(voice, settledBlocks);
    const before = voice.telemetry.p;
    const windowBlocks = Math.ceil((0.25 * SR) / QUANTUM);
    render(voice, windowBlocks);
    const after = voice.telemetry.p;

    const seconds = (windowBlocks * QUANTUM) / SR;
    const gainPerGrain = (params.hop / (SR * params.durationS)) * 2;
    const expected = gainPerGrain * (seconds / (params.hop / SR));
    // The playhead only moves at grain boundaries, so a block window lands
    // within one grain of the continuous walk.
    expect(Math.abs(after - before - expected)).toBeLessThan(gainPerGrain * 1.01);
    expect(after).toBeGreaterThan(before);
  });

  it('goes silent at the record edges instead of wrapping', () => {
    const record = toneRecord(256, testParams({ durationS: 1 }));
    const voice = new RealtimeVoice({ record, playbackSampleRate: SR });
    voice.seek(0.98);
    voice.setRunning(true);
    voice.setTargetVelocity(1);

    render(voice, Math.ceil((0.5 * SR) / QUANTUM));
    expect(voice.telemetry.p).toBeGreaterThan(1);
    expect(voice.telemetry.inRange).toBe(false);
    const tail = render(voice, 8);
    expect(tail.every((s) => s === 0)).toBe(true);
  });

  it('rejects a quantum larger than the grain', () => {
    const record = toneRecord(256, testParams());
    const voice = new RealtimeVoice({ record, playbackSampleRate: SR });
    expect(() => voice.render(new Float32Array(record.params.fftSize + 1))).toThrow(/quantum/);
  });

  it('realtime output level is comparable to the offline render', () => {
    const record = toneRecord(256, testParams({ durationS: 2 }));
    const voice = new RealtimeVoice({ record, playbackSampleRate: SR });
    voice.seek(0.2);
    voice.setRunning(true);
    voice.setTargetVelocity(1);
    const live = render(voice, Math.ceil((0.8 * SR) / QUANTUM));

    const offline = renderRecord(record, constantVelocity(1), {
      nOut: Math.ceil((0.8 * SR) / record.params.hop),
      startPosition: 0.2,
      peakNormalize: false,
    });

    const rms = (samples: Float32Array, from: number, to: number) => {
      let sum = 0;
      for (let i = from; i < to; i++) {
        sum += samples[i] * samples[i];
      }
      return Math.sqrt(sum / (to - from));
    };
    const a = rms(live, Math.floor(live.length * 0.3), Math.floor(live.length * 0.7));
    const b = rms(offline, Math.floor(offline.length * 0.3), Math.floor(offline.length * 0.7));
    expect(a).toBeGreaterThan(0);
    expect(a / b).toBeGreaterThan(0.7);
    expect(a / b).toBeLessThan(1.4);
  });
});

describe('scratch gesture', () => {
  it('maps a full-width drag in durationS seconds to 1×', () => {
    const v = velocityFromDrag({ dxNorm: 1 / 8, dtSec: 1 / 8 }, { durationS: 8 });
    expect(v).toBeCloseTo(8, 6);
    const slower = velocityFromDrag({ dxNorm: 0.1, dtSec: 1 }, { durationS: 8 });
    expect(slower).toBeCloseTo(0.8, 6);
  });

  it('clamps silly spikes from tiny timestamp deltas', () => {
    const v = velocityFromDrag({ dxNorm: 0.5, dtSec: 0 }, { durationS: 8 });
    expect(Number.isFinite(v)).toBe(true);
    expect(Math.abs(v)).toBeLessThanOrEqual(8);
  });

  it('signals reverse when dragging backwards', () => {
    const gesture = new ScratchGesture({ durationS: 8, smoothingSec: 0.001 });
    gesture.down(0.8, 0);
    const v = gesture.move(0.6, 16);
    expect(v).toBeLessThan(0);
  });

  it('smooths toward the drag velocity rather than jumping', () => {
    const gesture = new ScratchGesture({ durationS: 1, smoothingSec: 0.1, maxVelocity: 8 });
    gesture.down(0.5, 0);
    const first = gesture.move(0.6, 16);
    const second = gesture.move(0.7, 32);
    expect(Math.abs(first)).toBeLessThan(Math.abs(second));
  });

  it('freezes inside the dead zone and releases to zero', () => {
    const gesture = new ScratchGesture({ durationS: 8, deadZone: 0.5 });
    gesture.down(0.5, 0);
    expect(gesture.move(0.5, 16)).toBe(0);
    gesture.down(0.5, 0);
    gesture.move(0.7, 16);
    expect(gesture.up()).toBe(0);
  });

  it('keeps the last velocity when "keep running" is on', () => {
    const gesture = new ScratchGesture({ durationS: 8, smoothingSec: 0.001, deadZone: 0 });
    gesture.down(0.2, 0);
    const v = gesture.move(0.4, 16);
    expect(v).toBeGreaterThan(0);
    expect(gesture.up(true)).toBeCloseTo(v, 10);
  });
});

describe('realtime latency (D4)', () => {
  /**
   * Spec §5.4: latency is one quantum plus the fade, *not* `fftSize − hop`.
   * An impulse scratch — the playhead jumps onto a loud column — must reach
   * the output inside the first couple of quanta.
   */
  it('an impulse scratch is audible within one quantum plus the fade', () => {
    const params = makeParams({ sampleRate: SR, durationS: 4 });
    const record = createRecord(params);
    // A single loud column at the seek point, everything else silent.
    const column = Math.round(record.frames * 0.5);
    for (let r = 0; r < record.rows; r++) {
      record.matrix[r * record.frames + column] = 1;
    }

    const voice = new RealtimeVoice({ record, playbackSampleRate: SR });
    voice.seek(column / (record.frames - 1));
    voice.setRunning(true);
    voice.setTargetVelocity(0);

    const first = new Float32Array(QUANTUM);
    voice.render(first);
    // The raised-cosine fade is 10 ms ≈ 2.3 quanta at 48 kHz; onset must be
    // non-zero immediately after the first block, well inside fftSize − hop.
    const second = new Float32Array(QUANTUM);
    voice.render(second);
    let onset = -1;
    for (let i = 0; i < QUANTUM && onset < 0; i++) {
      if (Math.abs(second[i]) > 1e-6) {
        onset = i;
      }
    }
    expect(onset).toBe(0);
    expect(Math.abs(second[QUANTUM - 1])).toBeGreaterThan(1e-4);
    // Well under the 1536-sample (fftSize − hop) figure the spec rejects.
    const fadeSamples = Math.ceil(0.01 * SR);
    expect(QUANTUM + fadeSamples).toBeLessThan(params.fftSize - params.hop);
  });

  it('a 1x pass lasts durationS at 44.1 kHz and 48 kHz alike', () => {
    for (const rate of [44100, 48000]) {
      const params = makeParams({ sampleRate: rate, durationS: 2 });
      const record = createRecord(params);
      const voice = new RealtimeVoice({ record, playbackSampleRate: rate });
      voice.seek(0);
      voice.setRunning(true);
      voice.setTargetVelocity(1);
      const blocks = Math.ceil((2 * rate) / QUANTUM);
      render(voice, blocks);
      // One grain of slack: the playhead only steps at grain boundaries.
      expect(Math.abs(voice.telemetry.p - 1)).toBeLessThan(0.05);
    }
  });

  it('keeps the record tone when played at a different device rate', () => {
    const record = toneRecord(300);
    const rate = 44100;
    const voice = new RealtimeVoice({ record, playbackSampleRate: rate });
    voice.seek(0.3);
    voice.setRunning(true);
    voice.setTargetVelocity(1);
    const samples = render(voice, Math.ceil((0.6 * rate) / QUANTUM));
    const offset = Math.floor(samples.length / 2);
    // Rows are Hz, so the grid re-spaces to the playback Nyquist: the same row
    // lands on a different bin at 44.1 kHz than at 48 kHz, as intended.
    const expected = expectedBinForRow(record.params, 300, rate);
    // The playhead is still moving, so the measured slice straddles a row
    // boundary: ±1 bin matches the mapping suite's own tolerance.
    expect(Math.abs(dominantBin(samples, offset, record.params.fftSize) - expected)).toBeLessThanOrEqual(1);
  });
});
