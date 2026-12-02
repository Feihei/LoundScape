import { BufferGeometry, Float32BufferAttribute, Mesh, type Object3D } from 'three';
import { makeParams, type Params, type Record } from '../src/core/index.ts';
import { extractWorldGeometry } from '../src/scan/geometry.ts';
import { scanGeometry } from '../src/scan/scanner.ts';

/** Params whose derived frames equals the requested amount at 48 kHz. */
export function scanParams(
  frames: number,
  rows: number,
  extra: Partial<Omit<Params, 'sampleRate'>> = {},
): Params {
  return makeParams({
    sampleRate: 48000,
    yRows: rows,
    durationS: (frames * 512) / 48000,
    ...extra,
  });
}

/** Square XZ heightfield centered at the origin; optional quad omission for holes. */
export function heightfield(
  size: number,
  segments: number,
  height: (x: number, z: number) => number,
  omitQuad?: (ix: number, iz: number) => boolean,
): BufferGeometry {
  const count = segments + 1;
  const positions: number[] = [];
  for (let iz = 0; iz < count; iz++) {
    for (let ix = 0; ix < count; ix++) {
      const x = -size / 2 + (size * ix) / segments;
      const z = -size / 2 + (size * iz) / segments;
      positions.push(x, height(x, z), z);
    }
  }
  const indices: number[] = [];
  for (let iz = 0; iz < segments; iz++) {
    for (let ix = 0; ix < segments; ix++) {
      if (omitQuad?.(ix, iz)) {
        continue;
      }
      const a = iz * count + ix;
      const b = a + 1;
      const c = a + count;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  return geometry;
}

export function scanObject(root: Object3D, params: Params): Record {
  const { positions, indices } = extractWorldGeometry(root);
  const record = scanGeometry(positions, indices, params);
  if (!record) {
    throw new Error('scanObject: unexpected cancellation');
  }
  return record;
}

export function meshOf(geometry: BufferGeometry): Mesh {
  return new Mesh(geometry);
}

export function boundsOf(positions: Float32Array) {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    minX = Math.min(minX, positions[i]);
    minY = Math.min(minY, positions[i + 1]);
    minZ = Math.min(minZ, positions[i + 2]);
    maxX = Math.max(maxX, positions[i]);
    maxY = Math.max(maxY, positions[i + 1]);
    maxZ = Math.max(maxZ, positions[i + 2]);
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
}