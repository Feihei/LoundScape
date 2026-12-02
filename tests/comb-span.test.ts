import { describe, expect, it } from 'vitest';
import { Box3 } from 'three';
import { fullSpanLength } from '../src/viewer/comb.ts';

/**
 * The `Full span` button restores the comb length that `layout()` picked on
 * load. Shift+wheel can shrink the comb to 5% of the model and there was no way
 * back, so this rule is the whole of the button's behaviour — worth pinning
 * without a browser.
 */
describe('comb full span', () => {
  it('spans the Z extent, the axis a record column walks', () => {
    // A 3.5 x 4.2 km city: Z is the frequency axis, so that is the span.
    const bounds = new Box3().setFromCenterAndSize(
      { x: 0, y: 50, z: 0 } as never,
      { x: 3490, y: 165, z: 4149 } as never,
    );
    expect(fullSpanLength(bounds)).toBeCloseTo(4149, 6);
  });

  it('falls back to the larger horizontal extent when Z is degenerate', () => {
    // A perfectly flat plate with zero depth would otherwise give a zero-length
    // comb, which samples a single point and reads no spectrum at all.
    const bounds = new Box3(
      { x: -1200, y: 0, z: 5 } as never,
      { x: 1200, y: 200, z: 5 } as never,
    );
    expect(fullSpanLength(bounds)).toBeCloseTo(2400, 6);
  });

  it('is stable across the real example models', () => {
    // Combs are dragged and shrunk; the restored length must always land back
    // on the model's own Z span, whatever it was shrunk to before.
    const realModels: Array<[string, number, number]> = [
      ['manhattan', 3490, 4149],
      ['shanghai_lujiazui', 3111, 3232],
      ['paris_defense', 2376, 2352],
      ['alps', 77895, 77895],
      ['sichuan', 192490, 192490],
    ];
    for (const [name, x, z] of realModels) {
      const bounds = new Box3(
        { x: 0, y: 0, z: 0 } as never,
        { x, y: 100, z } as never,
      );
      expect(fullSpanLength(bounds), name).toBeCloseTo(z, 6);
    }
  });

  it('is unchanged by how far the comb was shrunk before the reset', () => {
    // The function only sees bounds, so a shrunken pose cannot leak into it —
    // this guards against reintroducing a stored-length fallback.
    const bounds = new Box3(
      { x: 0, y: 0, z: 0 } as never,
      { x: 2000, y: 80, z: 1600 } as never,
    );
    const first = fullSpanLength(bounds);
    const second = fullSpanLength(bounds);
    expect(first).toBe(second);
    expect(first).toBeCloseTo(1600, 6);
  });
});
