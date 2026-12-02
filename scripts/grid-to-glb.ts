#!/usr/bin/env node
/**
 * Turns a prepared height grid (from scripts/prep-dem.py) into a solid GLB the
 * viewer can load directly.
 *
 * Shape choices are driven by how the scanner reads a model:
 *   - one downward ray per (time, frequency) cell takes the *topmost* hit, so
 *     the surface must be wound consistently and face up; a back-facing
 *     triangle would read as a hole.
 *   - "no hit" means silence, so the model has to be closed: a skirt down to a
 *     floor and a base cap keep every cell inside the footprint.
 *   - the bbox top becomes 0 dBFS. A single outlier spike would therefore flatten
 *     everything else, which is why terrain keeps the true peak (a mountain is
 *     the point) while city models clip at p95 (a tower is not).
 *
 * Usage:
 *   node --experimental-strip-types scripts/grid-to-glb.ts \
 *     --grid out/alps.grid.json --out examples/models/alps.glb
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, basename } from 'node:path';
import { writeGlb, type GlbMesh } from './glb-writer.ts';

interface GridMeta {
  name: string;
  rows: number;
  cols: number;
  cellSizeM: number;
  /** Per-axis ground size; falls back to cellSizeM when absent. */
  cellSizeXM?: number;
  cellSizeZM?: number;
  source?: string;
  tiles?: string[];
  minElevM: number;
  maxElevM: number;
  centreLat?: number;
}

/**
 * How much the model may exaggerate height over its true proportions.
 *
 * A real landscape is enormously wider than it is tall: the Sichuan basin is
 * 192 km across and 4.9 km deep (39:1), Manhattan is 3.5 km across and 165 m
 * tall (25:1). Rendered honestly they read as a sheet of paper and the
 * scanner's relief is invisible.
 *
 * The stretch is a uniform scale on Y *before* the mesh is built, so the
 * scanner — which normalises height into 0…1 across the bbox — sees exactly the
 * same relative geometry and therefore renders exactly the same audio. Only
 * the picture changes. That is why this is a display-only knob.
 */
const DEFAULT_VERTICAL_SCALE = 1;

/** Height → vertex colour, matching the viewer's own height ramp. */
function tint(t: number): [number, number, number] {
  const stops: Array<[number, [number, number, number]]> = [
    [0.0, [0.16, 0.22, 0.30]],
    [0.35, [0.28, 0.44, 0.55]],
    [0.60, [0.53, 0.68, 0.62]],
    [0.80, [0.80, 0.76, 0.60]],
    [1.0, [0.95, 0.92, 0.88]],
  ];
  for (let i = 1; i < stops.length; i++) {
    const [t1, c1] = stops[i];
    const [t0, c0] = stops[i - 1];
    if (t <= t1) {
      const u = (t - t0) / (t1 - t0);
      return [
        c0[0] + (c1[0] - c0[0]) * u,
        c0[1] + (c1[1] - c0[1]) * u,
        c0[2] + (c1[2] - c0[2]) * u,
      ];
    }
  }
  return stops[stops.length - 1][1];
}

/** Closes a heightfield: top surface, skirt walls, and a base cap. */
function heightfieldToMesh(
  heights: Float32Array,
  rows: number,
  cols: number,
  cellX: number,
  cellZ: number,
  floorY: number,
): GlbMesh {
  const perRow = cols;
  const topCount = rows * cols;
  const perimeter = perimeterIndices(rows, cols);
  const skirtCount = perimeter.length;
  const vertexCount = topCount + skirtCount;

  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const colors = new Float32Array(vertexCount * 3);
  const indices: number[] = [];

  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < topCount; i++) {
    const y = heights[i];
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const span = maxY - minY || 1;

  // Top surface: centred on the origin in XZ so the viewer's auto-fit is tidy.
  const halfX = ((cols - 1) * cellX) / 2;
  const halfZ = ((rows - 1) * cellZ) / 2;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * perRow + c;
      positions[i * 3] = c * cellX - halfX;
      positions[i * 3 + 1] = heights[i];
      positions[i * 3 + 2] = r * cellZ - halfZ;
      const [cr, cg, cb] = tint((heights[i] - minY) / span);
      colors[i * 3] = cr;
      colors[i * 3 + 1] = cg;
      colors[i * 3 + 2] = cb;
    }
  }

  // Surface normals from central differences; the analytic ramp is plenty at
  // this cell size and avoids a second pass over the triangles.
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * perRow + c;
      const hL = heights[r * perRow + Math.max(0, c - 1)];
      const hR = heights[r * perRow + Math.min(cols - 1, c + 1)];
      const hD = heights[Math.max(0, r - 1) * perRow + c];
      const hU = heights[Math.min(rows - 1, r + 1) * perRow + c];
      // Per-axis ground size: a degree of longitude is not as long as a degree
      // of latitude, so dY/dX and dY/dZ must not share one cell figure.
      let nx = (hL - hR) / (2 * cellX);
      let ny = 1;
      let nz = (hD - hU) / (2 * cellZ);
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len;
      ny /= len;
      nz /= len;
      normals[i * 3] = nx;
      normals[i * 3 + 1] = ny;
      normals[i * 3 + 2] = nz;
    }
  }

  // Two triangles per cell, wound counter-clockwise when seen from above so the
  // surface normal points +Y — the scanner's rays travel −Y.
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * perRow + c;
      const b = a + 1;
      const d = a + perRow;
      const e = d + 1;
      indices.push(a, b, d);
      indices.push(b, e, d);
    }
  }

  // Skirt: one wall quad per perimeter edge, dropping to the floor.
  for (let k = 0; k < skirtCount; k++) {
    const topIndex = perimeter[k];
    const skirtIndex = topCount + k;
    const x = positions[topIndex * 3];
    const z = positions[topIndex * 3 + 2];
    positions[skirtIndex * 3] = x;
    positions[skirtIndex * 3 + 1] = floorY;
    positions[skirtIndex * 3 + 2] = z;
    normals[skirtIndex * 3 + 1] = -1;
    const [cr, cg, cb] = tint(0);
    colors[skirtIndex * 3] = cr;
    colors[skirtIndex * 3 + 1] = cg;
    colors[skirtIndex * 3 + 2] = cb;
  }
  for (let k = 0; k < skirtCount; k++) {
    const next = (k + 1) % skirtCount;
    const t0 = perimeter[k];
    const t1 = perimeter[next];
    const s0 = topCount + k;
    const s1 = topCount + next;
    indices.push(t0, s0, t1);
    indices.push(t1, s0, s1);
  }

  return {
    positions,
    normals,
    colors,
    indices: new Uint32Array(indices),
  };
}

/** Perimeter of the grid in order, so the skirt has no cracks. */
function perimeterIndices(rows: number, cols: number): number[] {
  const out: number[] = [];
  for (let c = 0; c < cols; c++) out.push(c);
  for (let r = 1; r < rows; r++) out.push(r * cols + cols - 1);
  for (let c = cols - 2; c >= 0; c--) out.push((rows - 1) * cols + c);
  for (let r = rows - 2; r >= 1; r--) out.push(r * cols);
  return out;
}

/** Value at quantile `q` of the sample, ignoring the empty (0) cells. */
function percentile(values: Float32Array, q: number): number {
  const kept: number[] = [];
  for (const v of values) {
    if (v > 0) kept.push(v);
  }
  if (kept.length === 0) {
    return 0;
  }
  kept.sort((a, b) => a - b);
  const index = Math.min(kept.length - 1, Math.floor((kept.length - 1) * q));
  return kept[index];
}

function main(argv: string[]): number {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key.startsWith('--')) throw new Error(`unexpected argument ${key}`);
    args.set(key.slice(2), argv[i + 1]);
  }
  const gridPath = args.get('grid');
  const outPath = args.get('out');
  if (!gridPath || !outPath) {
    throw new Error('usage: grid-to-glb.ts --grid <meta.json> --out <file.glb> [--clip-p95]');
  }

  const meta = JSON.parse(readFileSync(gridPath, 'utf8')) as GridMeta;
  const binPath = gridPath.replace(/\.json$/, '.bin');
  const raw = readFileSync(binPath);
  const expected = meta.rows * meta.cols * 4;
  if (raw.byteLength !== expected) {
    throw new Error(`grid size ${raw.byteLength} != ${meta.rows}x${meta.cols}x4`);
  }
  const heights = new Float32Array(raw.buffer, raw.byteOffset, meta.rows * meta.cols);

  // No smoothing pass. A 3x3 box filter was tried and removed: it is a
  // *coarse* blur, and city blocks only 1-3 cells wide lose their profile
  // entirely. Measured on the Lujiazui model, it flattened the skyline from a
  // dense cluster of towers into low rounded domes (side-facing normals fell
  // from ~40% to 5%, i.e. the vertical walls were gone). Terrain tolerates the
  // blur far better than buildings, so the honest fix is not to apply it at
  // all: the scanner's own row interpolation already smooths what it reads.
  // City models clip their peak by default. The scanner normalises so the bbox
  // top is 0 dBFS; one 443 m tower against 25 m brownstones would otherwise put
  // almost the whole model below -70 dB, i.e. inaudible. Terrain keeps its true
  // peak — a summit is the subject, not an outlier.
  const clip = args.get('clip');
  let top = meta.maxElevM;
  if (clip === 'p95') {
    top = percentile(heights, 0.95);
  } else if (clip) {
    throw new Error(`unknown --clip value ${clip} (use p95 or omit)`);
  }
  if (top < meta.maxElevM) {
    for (let i = 0; i < heights.length; i++) {
      if (heights[i] > top) heights[i] = top;
    }
  }

  // --vertical <n> picks a factor outright; --exaggerate <aspect> instead
  // solves for the factor that brings the plan:height ratio *down* to the
  // target. The second form is the reproducible one: it states the picture you
  // want ("show this as 12:1") rather than a magic constant that has to be
  // retuned whenever the grid size changes.
  const cellX0 = meta.cellSizeXM ?? meta.cellSizeM;
  const cellZ0 = meta.cellSizeZM ?? meta.cellSizeM;
  const planM = Math.max(meta.cols * cellX0, meta.rows * cellZ0);
  // Relief must be measured *after* clipping: a city clipped from a 632 m
  // spire down to 110 m is only 110 m of picture, and solving the aspect
  // against the pre-clip peak understretches it by that same factor.
  const reliefM = top - meta.minElevM;
  let vertical = Number(args.get('vertical') ?? DEFAULT_VERTICAL_SCALE);
  const targetAspect = args.get('exaggerate');
  if (targetAspect !== undefined) {
    const aspect = Number(targetAspect);
    if (!Number.isFinite(aspect) || aspect <= 0) {
      throw new Error(`--exaggerate must be a positive ratio, got ${targetAspect}`);
    }
    vertical = planM / (reliefM * aspect);
  }
  if (!Number.isFinite(vertical) || vertical <= 0) {
    throw new Error(`vertical scale must be positive, got ${vertical}`);
  }

  // Stretch around the floor so the base stays put and only relief grows.
  const floorY = meta.minElevM - Math.max(20, (top - meta.minElevM) * 0.02);
  if (vertical !== 1) {
    for (let i = 0; i < heights.length; i++) {
      heights[i] = floorY + (heights[i] - floorY) * vertical;
    }
    top = floorY + (top - floorY) * vertical;
  }

  const cellX = meta.cellSizeXM ?? meta.cellSizeM;
  const cellZ = meta.cellSizeZM ?? meta.cellSizeM;
  const mesh = heightfieldToMesh(heights, meta.rows, meta.cols, cellX, cellZ, floorY);

  const glb = writeGlb(mesh, meta.name, {
    verticalScale: vertical,
    heightM: top - floorY,
    footprintM: Math.max(meta.cols * cellX, meta.rows * cellZ),
  });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, glb);

  const triCount = mesh.indices.length / 3;
  console.log(`${basename(outPath)}`);
  console.log(`  ${meta.cols}x${meta.rows} cells @ ${cellX.toFixed(0)} m (E-W) x ${cellZ.toFixed(0)} m (N-S)`);
  console.log(`  span ${(meta.cols * cellX / 1000).toFixed(1)} x ${(meta.rows * cellZ / 1000).toFixed(1)} km`);
  const shownHeight = top - floorY;
  const footprint = Math.max(meta.cols * cellX, meta.rows * cellZ);
  console.log(
    `  relief ${shownHeight.toFixed(0)} m at ${vertical.toFixed(1)}x vertical ` +
    `(true ${(shownHeight / vertical).toFixed(0)} m, aspect ${(footprint / shownHeight).toFixed(1)}:1)`,
  );
  console.log(`  ${mesh.positions.length / 3} verts, ${triCount} tris`);
  console.log(`  ${(glb.byteLength / 1048576).toFixed(2)} MB`);
  return 0;
}

main(process.argv.slice(2));
