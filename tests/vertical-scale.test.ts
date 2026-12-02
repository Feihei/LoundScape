/**
 * The vertical exaggeration applied when building a model must not change what
 * the scanner hears.
 *
 * Why this is a test and not a comment: the claim is load-bearing. The example
 * models are drawn 3–9x taller than the data, and if the scanner's dB mapping
 * ever stopped normalising height across the bbox — or started reading world Y
 * instead of a normalised ratio — the exaggeration would silently retune every
 * model. The whole visual fix would become an audio regression.
 *
 * The mechanism under test is `heightToMagnitude(yNorm, dynRangeDb)`, fed by
 * `RayField.heightAt`, which returns `(y - minY) / extY`. Scaling the mesh by k
 * on Y scales both numerator and denominator, so yNorm is invariant.
 */
import { describe, expect, it } from 'vitest';
import { heightToMagnitude } from '../src/core/mapping.ts';
import { makeParams } from '../src/core/params.ts';
import { createRayField } from '../src/scan/scanner.ts';

/**
 * Two closed boxes side by side — a 154 m tower at x = -6, a 24 m block at
 * x = +6 — sharing one bbox. Scaling both by k keeps their ratio, which is what
 * a real model looks like; a single box would always sit at the bbox top and
 * read as 1.0 whatever its height.
 */
function twoBoxField(tallH: number, lowH: number) {
  const positions: number[] = [];
  const indices: number[] = [];

  const box = (cx: number, h: number) => {
    const half = 3;
    const base = positions.length / 3;
    positions.push(
      // roof (wound up)
      cx - half, h, -half,
      cx - half, h, half,
      cx + half, h, -half,
      cx + half, h, -half,
      cx - half, h, half,
      cx + half, h, half,
      // floor
      cx - half, 0, -half,
      cx + half, 0, -half,
      cx - half, 0, half,
      cx + half, 0, -half,
      cx + half, 0, half,
      cx - half, 0, half,
    );
    indices.push(
      base + 0, base + 1, base + 2, base + 3, base + 4, base + 5,
      base + 6, base + 7, base + 8, base + 9, base + 10, base + 11,
    );
  };

  box(-6, tallH);
  box(6, lowH);
  return createRayField(
    new Float32Array(positions),
    new Uint32Array(indices),
  );
}

function magnitudes(tallH: number, lowH: number, dynRangeDb = 80) {
  const field = twoBoxField(tallH, lowH);
  return {
    tall: heightToMagnitude(field.heightAt(-6, 0), dynRangeDb),
    low: heightToMagnitude(field.heightAt(6, 0), dynRangeDb),
  };
}

describe('vertical exaggeration preserves the scan', () => {
  it('reads the same magnitude at any uniform Y scale', () => {
    const base = magnitudes(154, 24);
    for (const k of [2, 3, 4, 8.9, 12]) {
      const scaled = magnitudes(154 * k, 24 * k);
      // Relative tolerance. Two effects stack here: the low block sits at
      // -80 + 12.5 dB so its magnitude is ~4e-4, and the dB round-trip
      // amplifies a relative error in yNorm by ln(10)/20 * dynRange ~ 9x.
      // 1e-6 in magnitude is ~1e-5 dB, orders below anything audible.
      expect(Math.abs(scaled.tall - base.tall) / base.tall).toBeLessThan(1e-6);
      expect(Math.abs(scaled.low - base.low) / base.low).toBeLessThan(1e-6);
    }
  });

  it('still resolves relative heights inside a stretched model', () => {
    const { tall, low } = magnitudes(154 * 3, 24 * 3);
    expect(tall).toBeGreaterThan(low);
    // The 24 m block sits 24/154 of the way up the bbox: -80 + 12.5 dB.
    expect(low).toBeCloseTo(heightToMagnitude(24 / 154, 80), 12);
  });

  it('matches the documented dB formula for the bbox top', () => {
    const { tall } = magnitudes(154, 24);
    expect(tall).toBeCloseTo(1, 10);
  });

  it('keeps the dynamic range independent of the stretch factor', () => {
    const dyn = 80;
    const params = makeParams({ sampleRate: 48000 });
    expect(params.dynRangeDb).toBe(dyn);
    const a = magnitudes(154, 24, dyn);
    const b = magnitudes(154 * 5, 24 * 5, dyn);
    expect(a.tall / a.low).toBeCloseTo(b.tall / b.low, 12);
  });
});