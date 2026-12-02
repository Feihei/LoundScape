/**
 * Builds the record landscape as raw typed arrays: X = time, Z = log-frequency,
 * Y = energy. Pure data (no Three.js) so geometry math is testable in Node;
 * `viewer/record-view` wraps the arrays in BufferGeometry.
 *
 * Two deliberate choices:
 * - Display resolution is decoupled from record resolution, and blocks are
 *   max-pooled, so a narrow ridge survives a coarse mesh.
 * - The surface is extruded into a solid (skirt + base cap). A zero-thickness
 *   heightfield reads as a cut sheet of paper, and its near-black silent
 *   regions merge with the background into what looks like a separate mat.
 */
import type { Record } from '../core/index.ts';
import { energyFromMagnitude, energyToRgb, type Rgb } from './colormap.ts';

export interface LandscapeOptions {
  /** Cap on vertices along time. Default 256. */
  maxTimeSegments?: number;
  /** Cap on vertices along frequency. Default 192. */
  maxFreqSegments?: number;
  /** Extrusion depth below the lowest point, as a fraction of `height`. */
  baseFraction?: number;
}

export interface Landscape {
  /** Vertex grid: nx along time, nz along frequency. */
  nx: number;
  nz: number;
  /** Surface vertices, plus skirt + cap in the same buffers. */
  positions: Float32Array;
  /** Linear-space RGB per vertex. */
  colors: Float32Array;
  indices: Uint32Array;
  /** Normalized energy 0…1 per surface vertex, index = iz * nx + ix. */
  energies: Float32Array;
  width: number;
  depth: number;
  height: number;
  /** Y of the plinth floor (negative). */
  baseY: number;
  /** Record frame index each vertex column was sampled from. */
  columnOf: Float32Array;
}

/** Normalized energy at a record cell; silence is 0. */
export function cellEnergy(record: Record, row: number, frame: number): number {
  return energyFromMagnitude(record.matrix[row * record.frames + frame], record.params.dynRangeDb);
}

/**
 * Per-row energies of one record column, normalized 0…1. Pass `out` (length
 * >= rows) to reuse a buffer across playhead updates — the playhead refreshes
 * every frame, so per-call allocation is GC churn for no benefit.
 */
export function columnProfile(record: Record, frame: number, out?: Float32Array): Float32Array {
  const target = out !== undefined && out.length >= record.rows ? out : new Float32Array(record.rows);
  const f = frame < 0 ? 0 : frame >= record.frames ? record.frames - 1 : frame;
  for (let r = 0; r < record.rows; r++) {
    target[r] = energyFromMagnitude(record.matrix[r * record.frames + f], record.params.dynRangeDb);
  }
  return target;
}

/**
 * Index of the record frame under a normalized position `p` (0…1 across the
 * record). Mirrors the playhead convention used by the synth (frames − 1 span).
 */
export function frameAtPosition(record: Record, p: number): number {
  const clamped = p < 0 ? 0 : p > 1 ? 1 : p;
  return Math.round(clamped * (record.frames - 1));
}

export const LANDSCAPE_WIDTH = 10;
export const LANDSCAPE_DEPTH = 6;
export const LANDSCAPE_HEIGHT = 3.2;

export type LodTier = 'high' | 'medium' | 'low';

/** Display-grid caps per tier. `high` is the historical default. */
export function lodCaps(tier: LodTier): { maxTimeSegments: number; maxFreqSegments: number } {
  switch (tier) {
    case 'low':
      return { maxTimeSegments: 128, maxFreqSegments: 96 };
    case 'medium':
      return { maxTimeSegments: 192, maxFreqSegments: 128 };
    default:
      return { maxTimeSegments: 256, maxFreqSegments: 192 };
  }
}

/**
 * Picks a display tier from the device profile. Pure: the caller reads
 * `navigator.hardwareConcurrency` / `navigator.deviceMemory` (browser-only,
 * often undefined) and passes plain numbers, so Vitest pins the mapping.
 * Unknown or absent signals default to `high` — desktops are the main
 * audience and the caps already bound worst-case cost.
 */
export function pickLodTier(profile: { cores?: number; memoryGb?: number } = {}): LodTier {
  const { cores, memoryGb } = profile;
  if (memoryGb !== undefined && memoryGb <= 2) {
    return 'low';
  }
  if (cores !== undefined && cores <= 2) {
    return 'low';
  }
  if (memoryGb !== undefined && memoryGb <= 4) {
    return 'medium';
  }
  if (cores !== undefined && cores <= 4) {
    return 'medium';
  }
  return 'high';
}

export function buildLandscape(record: Record, options: LandscapeOptions = {}): Landscape {
  const { rows, frames, params } = record;
  const maxTime = Math.max(2, options.maxTimeSegments ?? 256);
  const maxFreq = Math.max(2, options.maxFreqSegments ?? 192);
  const nx = Math.min(frames, maxTime);
  const nz = Math.min(rows, maxFreq);

  const width = LANDSCAPE_WIDTH;
  const depth = LANDSCAPE_DEPTH;
  const height = LANDSCAPE_HEIGHT;
  // A shallow plinth: enough thickness to read as an object, thin enough that
  // it does not steal vertical space from the energy axis.
  const baseY = -height * (options.baseFraction ?? 0.07);

  const surfaceCount = nx * nz;
  // Skirt: one quad per perimeter cell (2 triangles, 4 verts each) + a base cap
  // of 2 triangles. Vertices are duplicated so the plinth can keep hard edges.
  const perimeterCells = 2 * (nx - 1) + 2 * (nz - 1);
  const skirtVerts = perimeterCells * 4;
  const capVerts = 4;
  const totalVerts = surfaceCount + skirtVerts + capVerts;

  const positions = new Float32Array(totalVerts * 3);
  const colors = new Float32Array(totalVerts * 3);
  const energies = new Float32Array(surfaceCount);
  const columnOf = new Float32Array(nx);

  const surfaceIndices = new Uint32Array((nx - 1) * (nz - 1) * 6);
  const skirtIndices = new Uint32Array((perimeterCells * 2 + 2) * 3);
  const rgb: Rgb = [0, 0, 0];

  const xAt = (ix: number) => (ix / (nx - 1) - 0.5) * width;
  const zAt = (iz: number) => (0.5 - iz / (nz - 1)) * depth;

  for (let ix = 0; ix < nx; ix++) {
    // Inclusive sampling of the record's frame axis (np.linspace semantics).
    const f0 = nx === 1 ? 0 : (ix * (frames - 1)) / (nx - 1);
    const f1 = nx === 1 ? frames - 1 : ((ix + 1) * (frames - 1)) / (nx - 1);
    const fa = Math.floor(f0);
    const fb = Math.max(fa, Math.min(frames - 1, Math.ceil(f1)));
    columnOf[ix] = f0;

    for (let iz = 0; iz < nz; iz++) {
      const r0 = nz === 1 ? 0 : (iz * (rows - 1)) / (nz - 1);
      const r1 = nz === 1 ? rows - 1 : ((iz + 1) * (rows - 1)) / (nz - 1);
      const ra = Math.floor(r0);
      const rb = Math.max(ra, Math.min(rows - 1, Math.ceil(r1)));

      // Block max keeps thin ridges visible when the mesh is coarser than data.
      let e = 0;
      for (let r = ra; r <= rb; r++) {
        for (let f = fa; f <= fb; f++) {
          const v = record.matrix[r * frames + f];
          if (v > 0) {
            const de = energyFromMagnitude(v, params.dynRangeDb);
            if (de > e) {
              e = de;
            }
          }
        }
      }

      const v = iz * nx + ix;
      energies[v] = e;
      positions[v * 3] = xAt(ix);
      positions[v * 3 + 1] = e * height;
      positions[v * 3 + 2] = zAt(iz);
      energyToRgb(e, rgb);
      colors[v * 3] = rgb[0];
      colors[v * 3 + 1] = rgb[1];
      colors[v * 3 + 2] = rgb[2];
    }
  }

  // Baked slope shading. The surface is unlit so colour stays an honest readout
  // of energy; without this, adjacent facets of equal energy are visually flat
  // and the terrain loses all form.
  applySlopeShading(colors, energies, nx, nz);

  let o = 0;
  for (let iz = 0; iz < nz - 1; iz++) {
    for (let ix = 0; ix < nx - 1; ix++) {
      const a = iz * nx + ix;
      const b = a + 1;
      const c = a + nx;
      const d = c + 1;
      // Wound counter-clockwise when viewed from +Y.
      surfaceIndices[o++] = a;
      surfaceIndices[o++] = c;
      surfaceIndices[o++] = b;
      surfaceIndices[o++] = b;
      surfaceIndices[o++] = c;
      surfaceIndices[o++] = d;
    }
  }

  // ── plinth ────────────────────────────────────────────────────────────
  let vCursor = surfaceCount;
  let sCursor = 0;
  // Dark neutral walls: the plinth is structure, not data, so it must not use
  // the energy palette (otherwise the base reads as loud low frequencies).
  // Kept very dark: this is the plinth, not data. Anything brighter turns into
  // a pale grey slab that reads as a separate plastic slab under the terrain.
  // Linear-space values this low render as near-black after tone mapping; a
  // mid-grey plinth reads as a separate plastic slab under the terrain.
  const wallTop = [0.009, 0.012, 0.016];
  const wallBottom = [0.0035, 0.0045, 0.006];

  const addWallQuad = (
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    flip: boolean,
  ) => {
    // Quad corners: (x0,y0,z0) top, (x1,y1,z1) top, then the same pair at baseY.
    const idx = vCursor;
    const push = (x: number, y: number, z: number, top: boolean) => {
      positions[vCursor * 3] = x;
      positions[vCursor * 3 + 1] = y;
      positions[vCursor * 3 + 2] = z;
      const c = top ? wallTop : wallBottom;
      colors[vCursor * 3] = c[0];
      colors[vCursor * 3 + 1] = c[1];
      colors[vCursor * 3 + 2] = c[2];
      vCursor++;
    };
    push(x0, y0, z0, true);
    push(x1, y1, z1, true);
    push(x0, baseY, z0, false);
    push(x1, baseY, z1, false);

    const tris = flip ? [0, 2, 1, 1, 2, 3] : [0, 1, 2, 1, 3, 2];
    for (const t of tris) {
      skirtIndices[sCursor++] = idx + t;
    }
  };

  const surfaceY = (ix: number, iz: number) => energies[iz * nx + ix] * height;

  // -Z edge (iz = nz-1 is the near edge in world space, but winding is what
  // matters: pick the flip per edge so the outward face is front-facing).
  for (let ix = 0; ix < nx - 1; ix++) {
    addWallQuad(
      xAt(ix), surfaceY(ix, nz - 1), zAt(nz - 1),
      xAt(ix + 1), surfaceY(ix + 1, nz - 1), zAt(nz - 1),
      true,
    );
  }
  // +Z edge
  for (let ix = 0; ix < nx - 1; ix++) {
    addWallQuad(
      xAt(ix), surfaceY(ix, 0), zAt(0),
      xAt(ix + 1), surfaceY(ix + 1, 0), zAt(0),
      false,
    );
  }
  // -X edge
  for (let iz = 0; iz < nz - 1; iz++) {
    addWallQuad(
      xAt(0), surfaceY(0, iz), zAt(iz),
      xAt(0), surfaceY(0, iz + 1), zAt(iz + 1),
      false,
    );
  }
  // +X edge
  for (let iz = 0; iz < nz - 1; iz++) {
    addWallQuad(
      xAt(nx - 1), surfaceY(nx - 1, iz), zAt(iz),
      xAt(nx - 1), surfaceY(nx - 1, iz + 1), zAt(iz + 1),
      true,
    );
  }

  // Base cap, facing down.
  const capIdx = vCursor;
  const capCorners = [
    [-width / 2, baseY, -depth / 2],
    [-width / 2, baseY, depth / 2],
    [width / 2, baseY, -depth / 2],
    [width / 2, baseY, depth / 2],
  ];
  for (const [cx, cy, cz] of capCorners) {
    positions[vCursor * 3] = cx;
    positions[vCursor * 3 + 1] = cy;
    positions[vCursor * 3 + 2] = cz;
    colors[vCursor * 3] = wallBottom[0];
    colors[vCursor * 3 + 1] = wallBottom[1];
    colors[vCursor * 3 + 2] = wallBottom[2];
    vCursor++;
  }
  for (const t of [0, 2, 1, 1, 2, 3]) {
    skirtIndices[sCursor++] = capIdx + t;
  }

  const indices = new Uint32Array(surfaceIndices.length + sCursor);
  indices.set(surfaceIndices, 0);
  indices.set(skirtIndices.subarray(0, sCursor), surfaceIndices.length);

  return {
    nx,
    nz,
    positions: positions.subarray(0, vCursor * 3),
    colors: colors.subarray(0, vCursor * 3),
    indices,
    energies,
    width,
    depth,
    height,
    baseY,
    columnOf,
  };
}

/**
 * Slope-aware shading for an unlit surface.
 *
 * Flat ground keeps the pure ramp colour, so a plateau's hue still means its
 * energy exactly. Steep faces are desaturated toward stone and darkened: a
 * near-vertical cliff spans the whole colour ramp row by row, and left at full
 * saturation it reads as a soft-serve swirl rather than as carved terrain.
 */
export function applySlopeShading(
  colors: Float32Array,
  energies: Float32Array,
  nx: number,
  nz: number,
): void {
  // Stone grey the cliffs converge on (linear space).
  const stoneR = 0.16;
  const stoneG = 0.165;
  const stoneB = 0.17;

  for (let iz = 0; iz < nz; iz++) {
    for (let ix = 0; ix < nx; ix++) {
      const v = iz * nx + ix;
      const l = ix > 0 ? energies[v - 1] : energies[v];
      const r = ix < nx - 1 ? energies[v + 1] : energies[v];
      const d = iz > 0 ? energies[v - nx] : energies[v];
      const u = iz < nz - 1 ? energies[v + nx] : energies[v];
      // Gradient of the normalized height field; a full-range transition across
      // one cell is a vertical wall.
      const slope = Math.min(1, Math.hypot((r - l) * 2, (u - d) * 2));
      if (slope <= 0.001) {
        continue;
      }
      const carve = Math.min(1, slope * 1.6);
      const shade = 1 - 0.34 * carve;
      const cr = colors[v * 3] * shade;
      const cg = colors[v * 3 + 1] * shade;
      const cb = colors[v * 3 + 2] * shade;
      colors[v * 3] = cr + (stoneR * shade - cr) * carve * 0.8;
      colors[v * 3 + 1] = cg + (stoneG * shade - cg) * carve * 0.8;
      colors[v * 3 + 2] = cb + (stoneB * shade - cb) * carve * 0.8;
    }
  }
}
