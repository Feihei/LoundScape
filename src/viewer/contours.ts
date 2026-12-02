/**
 * Marching-squares iso-lines over a rectangular field.
 *
 * Used on the record landscape: lines of constant energy make the terrain
 * legible (structure, plateaus, ridges) and stop a broad smooth surface from
 * rendering as an undifferentiated plastic slab.
 *
 * Pure array math — no Three.js — so it is unit-testable in Node.
 */
export interface FieldContourOptions {
  width: number;
  depth: number;
  /** Vertices along X (time). */
  nx: number;
  /** Vertices along Z (frequency). */
  nz: number;
  /** World-space height at a grid vertex, index = iz * nx + ix. */
  heightAt: (ix: number, iz: number) => number;
}

/** Evenly spaced levels strictly inside (min, max). */
export function contourLevels(min: number, max: number, count: number): number[] {
  const span = max - min;
  if (!(span > 1e-9) || count < 1) {
    return [];
  }
  const levels: number[] = [];
  for (let i = 1; i <= count; i++) {
    levels.push(min + (span * i) / (count + 1));
  }
  return levels;
}

/**
 * Line segments where the field crosses each level, as flat xyz triples in
 * world space. Returned as start/end pairs for a `LineSegments` buffer.
 */
export function fieldContours(options: FieldContourOptions, levels: number[]): Float32Array {
  const { width, depth, nx, nz, heightAt } = options;
  if (nx < 2 || nz < 2 || levels.length === 0) {
    return new Float32Array(0);
  }
  const out: number[] = [];
  const xAt = (ix: number) => (ix / (nx - 1) - 0.5) * width;
  const zAt = (iz: number) => (0.5 - iz / (nz - 1)) * depth;

  for (const level of levels) {
    for (let iz = 0; iz < nz - 1; iz++) {
      for (let ix = 0; ix < nx - 1; ix++) {
        // Corner order: a(ix,iz) b(ix+1,iz) c(ix+1,iz+1) d(ix,iz+1).
        const ha = heightAt(ix, iz);
        const hb = heightAt(ix + 1, iz);
        const hc = heightAt(ix + 1, iz + 1);
        const hd = heightAt(ix, iz + 1);

        const mask =
          (ha > level ? 1 : 0) | (hb > level ? 2 : 0) | (hc > level ? 4 : 0) | (hd > level ? 8 : 0);
        if (mask === 0 || mask === 15) {
          continue;
        }

        const xa = xAt(ix);
        const xb = xAt(ix + 1);
        const za = zAt(iz);
        const zb = zAt(iz + 1);

        const ex: number[] = [];
        const ez: number[] = [];
        // Edge a→b (along +x at za)
        if ((mask & 1) !== ((mask >> 1) & 1)) {
          ex.push(lerp(xa, xb, ha, hb, level));
          ez.push(za);
        }
        // Edge b→c (along +z at xb)
        if (((mask >> 1) & 1) !== ((mask >> 2) & 1)) {
          ex.push(xb);
          ez.push(lerp(za, zb, hb, hc, level));
        }
        // Edge c→d (along -x at zb)
        if (((mask >> 2) & 1) !== ((mask >> 3) & 1)) {
          ex.push(lerp(xb, xa, hc, hd, level));
          ez.push(zb);
        }
        // Edge d→a (along -z at xa)
        if (((mask >> 3) & 1) !== (mask & 1)) {
          ex.push(xa);
          ez.push(lerp(zb, za, hd, ha, level));
        }

        if (ex.length === 2) {
          out.push(ex[0], level, ez[0], ex[1], level, ez[1]);
        } else if (ex.length === 4) {
          // Saddle: two crossings, pair them in traversal order.
          out.push(ex[0], level, ez[0], ex[1], level, ez[1]);
          out.push(ex[2], level, ez[2], ex[3], level, ez[3]);
        }
      }
    }
  }
  return new Float32Array(out);
}

function lerp(a: number, b: number, ha: number, hb: number, level: number): number {
  const d = hb - ha;
  return Math.abs(d) < 1e-12 ? a : a + ((level - ha) / d) * (b - a);
}
