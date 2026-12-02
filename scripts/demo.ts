import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  constantVelocity,
  createRecord,
  encodeWavMonoPcm,
  fft,
  hannWindow,
  keyframeEnvelope,
  makeParams,
  renderRecord,
  rowFrequency,
} from '../src/core/index.ts';

const SAMPLE_RATE = 48000;
const params = makeParams({ sampleRate: SAMPLE_RATE });
const record = createRecord(params);

// A Gaussian ridge that walks from low to high on the log-frequency axis.
for (let f = 0; f < record.frames; f++) {
  const u = record.frames > 1 ? f / (record.frames - 1) : 0;
  const center = (0.15 + 0.7 * u) * (record.rows - 1);
  const width = record.rows * 0.035;
  for (let r = 0; r < record.rows; r++) {
    const d = (r - center) / width;
    record.matrix[r * record.frames + f] = Math.exp(-0.5 * d * d);
  }
}

const sweep = renderRecord(record, constantVelocity(1));

// A two-second scratch: oscillating velocity with decay, starting mid-record.
const scratchSeconds = 2;
const nOut = Math.ceil((scratchSeconds * SAMPLE_RATE) / params.hop);
const times = new Float32Array(nOut);
const values = new Float32Array(nOut);
for (let i = 0; i < nOut; i++) {
  const t = (i * params.hop) / SAMPLE_RATE;
  times[i] = t;
  values[i] = 2.5 * Math.cos(2 * Math.PI * 1.1 * t) * Math.exp(-t / 1.5);
}
const scratch = renderRecord(record, keyframeEnvelope(times, values), {
  nOut,
  startPosition: 0.55,
});

function spectrumCheck(samples: Float32Array, checkTimeS: number): { dominantHz: number; ridgeHz: number } {
  const offset = Math.round(checkTimeS * SAMPLE_RATE);
  const window = hannWindow(params.fftSize);
  const re = new Float64Array(params.fftSize);
  const im = new Float64Array(params.fftSize);
  for (let i = 0; i < params.fftSize; i++) {
    re[i] = samples[offset + i] * window[i];
  }
  fft(re, im, false);
  let bestBin = 0;
  let bestPower = -1;
  for (let k = 1; k < params.fftSize / 2; k++) {
    const power = re[k] * re[k] + im[k] * im[k];
    if (power > bestPower) {
      bestPower = power;
      bestBin = k;
    }
  }
  const frame = Math.round((checkTimeS / params.durationS) * (record.frames - 1));
  const ridgeRow = (0.15 + 0.7 * (frame / (record.frames - 1))) * (record.rows - 1);
  return {
    dominantHz: (bestBin * SAMPLE_RATE) / params.fftSize,
    ridgeHz: rowFrequency(params, ridgeRow),
  };
}

function peakAndRms(samples: Float32Array): { peak: number; rms: number } {
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    peak = Math.max(peak, Math.abs(s));
    sum += s * s;
  }
  return { peak, rms: Math.sqrt(sum / samples.length) };
}

const check = spectrumCheck(sweep, 3.9);
const relError = Math.abs(check.dominantHz - check.ridgeHz) / check.ridgeHz;
if (!Number.isFinite(relError) || relError > 0.35) {
  throw new Error(
    `spectral sanity check failed: dominant ${check.dominantHz.toFixed(1)} Hz vs ridge ${check.ridgeHz.toFixed(1)} Hz`,
  );
}

const outDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'examples');
mkdirSync(outDir, { recursive: true });
const sweepPath = join(outDir, 'demo_sweep.wav');
const scratchPath = join(outDir, 'demo_scratch.wav');
writeFileSync(sweepPath, encodeWavMonoPcm(sweep, SAMPLE_RATE, 16));
writeFileSync(scratchPath, encodeWavMonoPcm(scratch, SAMPLE_RATE, 16));

const sweepStats = peakAndRms(sweep);
const scratchStats = peakAndRms(scratch);
console.log(
  `demo_sweep.wav    ${sweep.length} samples  peak ${sweepStats.peak.toFixed(3)}  rms ${sweepStats.rms.toFixed(3)}  dominant ${check.dominantHz.toFixed(0)} Hz vs ridge ${check.ridgeHz.toFixed(0)} Hz`,
);
console.log(
  `demo_scratch.wav  ${scratch.length} samples  peak ${scratchStats.peak.toFixed(3)}  rms ${scratchStats.rms.toFixed(3)}`,
);
console.log(`written to ${outDir}`);