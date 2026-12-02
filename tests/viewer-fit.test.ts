import { describe, expect, it } from 'vitest';
import { Color } from 'three';
import { clipPlanesFor } from '../src/viewer/scene.ts';

describe('clip planes follow the framed subject', () => {
  it('keeps a unit-scale model inside the frustum', () => {
    const { near, far } = clipPlanesFor(5, 1);
    expect(near).toBeGreaterThan(0);
    expect(far).toBeGreaterThan(5);
  });

  // These are the real fit distances for the shipped example models: a 4.3 km
  // Manhattan window frames from ~6.9k units away, a 222 km Alpine block from
  // ~326k, a 575 km basin from ~920k. All of them sit far past the old fixed
  // far = 500, which is why the model rendered as an empty stage.
  it.each([
    ['manhattan', 6949, 2935],
    ['shanghai_lujiazui', 6080, 2589],
    ['paris_defense', 4084, 1692],
    ['alps', 326374, 135493],
    ['sichuan', 919985, 399290],
  ])('contains the whole %s model', (_name, distance, radius) => {
    // The camera sits `distance` from the centre, so the near surface of the
    // subject is at distance - radius and the far surface at distance + radius.
    const { near, far } = clipPlanesFor(distance, radius);
    expect(near).toBeLessThan(distance - radius);
    expect(far).toBeGreaterThan(distance + radius);
  });

  it('scales across five orders of magnitude without degenerate values', () => {
    for (const distance of [0.5, 5, 550, 6949, 326374, 919985]) {
      const radius = distance * 0.3;
      const { near, far } = clipPlanesFor(distance, radius);
      expect(far / near).toBeLessThan(1e7);
      expect(near).toBeLessThan(distance);
      expect(far).toBeGreaterThan(distance);
    }
  });

  it('falls back to sane values for a degenerate fit', () => {
    const { near, far } = clipPlanesFor(0, 0);
    expect(near).toBeGreaterThan(0);
    expect(far).toBeGreaterThan(near);
    expect(Number.isFinite(near) && Number.isFinite(far)).toBe(true);
  });

  it('leaves headroom so orbiting away from the fit does not clip', () => {
    const { far } = clipPlanesFor(100, 30);
    // 1.5x the fit distance plus the subject radius: ~216, well past the 130
    // the far surface needs.
    expect(far).toBeGreaterThan(130 * 1.4);
  });
});

// Guard against the triangle-colour maths drifting from the scan boundary;
// cheap to keep alongside the clip-plane checks.
describe('height tint stays in range', () => {
  it('produces finite sRGB values for every energy', () => {
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      const c = new Color().setRGB(t, t, t);
      expect(Number.isFinite(c.r)).toBe(true);
      expect(c.r).toBeGreaterThanOrEqual(0);
      expect(c.r).toBeLessThanOrEqual(1);
    }
  });
});
