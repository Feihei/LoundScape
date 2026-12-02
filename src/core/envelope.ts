/**
 * Velocity envelope in 1× units. With `timesSec`, values are keyframes
 * interpolated linearly (numpy.interp semantics, clamped at both ends).
 * Without it, `values` are sampled per output frame (per grain); a single
 * value means constant velocity.
 */
export interface VelocityEnvelope {
  timesSec?: Float32Array;
  values: Float32Array;
}

export function constantVelocity(v: number): VelocityEnvelope {
  return { values: new Float32Array([v]) };
}

export function keyframeEnvelope(
  timesSec: number[] | Float32Array,
  values: number[] | Float32Array,
): VelocityEnvelope {
  const times = timesSec instanceof Float32Array ? timesSec : new Float32Array(timesSec);
  const vals = values instanceof Float32Array ? values : new Float32Array(values);
  if (times.length === 0 || times.length !== vals.length) {
    throw new Error('keyframeEnvelope needs equally sized, non-empty time/value arrays');
  }
  for (let i = 1; i < times.length; i++) {
    if (!(times[i] > times[i - 1])) {
      throw new Error('keyframe times must be strictly increasing');
    }
  }
  return { timesSec: times, values: vals };
}

function interpClamped(times: Float32Array, values: Float32Array, t: number): number {
  if (t <= times[0]) {
    return values[0];
  }
  const last = times.length - 1;
  if (t >= times[last]) {
    return values[last];
  }
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] <= t) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const span = times[hi] - times[lo];
  const frac = span > 0 ? (t - times[lo]) / span : 0;
  return values[lo] + (values[hi] - values[lo]) * frac;
}

export function sampleEnvelope(env: VelocityEnvelope, tSec: number, frameIndex: number): number {
  if (env.timesSec) {
    return interpClamped(env.timesSec, env.values, tSec);
  }
  if (env.values.length === 0) {
    return 0;
  }
  const i = frameIndex < 0 ? 0 : frameIndex >= env.values.length ? env.values.length - 1 : frameIndex;
  return env.values[i];
}