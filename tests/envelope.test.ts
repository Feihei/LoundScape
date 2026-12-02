import { describe, expect, it } from 'vitest';
import {
  constantVelocity,
  keyframeEnvelope,
  sampleEnvelope,
} from '../src/core/index.ts';

describe('velocity envelope', () => {
  it('interpolates keyframes and clamps at both ends', () => {
    const env = keyframeEnvelope([0, 1, 2], [0, 1, 0]);
    expect(sampleEnvelope(env, -1, 0)).toBe(0);
    expect(sampleEnvelope(env, 0.5, 0)).toBeCloseTo(0.5, 12);
    expect(sampleEnvelope(env, 1.5, 0)).toBeCloseTo(0.5, 12);
    expect(sampleEnvelope(env, 3, 0)).toBe(0);
  });

  it('uses per-frame values when no times are given', () => {
    const env = { values: new Float32Array([1, 2, 3]) };
    expect(sampleEnvelope(env, 0, 0)).toBe(1);
    expect(sampleEnvelope(env, 0, 1)).toBe(2);
    expect(sampleEnvelope(env, 0, 5)).toBe(3);
    expect(sampleEnvelope(env, 0, -2)).toBe(1);
  });

  it('treats a single value as constant velocity', () => {
    const env = constantVelocity(2.5);
    expect(sampleEnvelope(env, 10, 0)).toBe(2.5);
    expect(sampleEnvelope(env, 10, 999)).toBe(2.5);
  });

  it('rejects malformed keyframes', () => {
    expect(() => keyframeEnvelope([0, 1], [1])).toThrow();
    expect(() => keyframeEnvelope([1, 1], [1, 2])).toThrow(/increasing/);
    expect(() => keyframeEnvelope([], [])).toThrow();
  });
});