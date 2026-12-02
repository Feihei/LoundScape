import {
  Matrix4,
  type BufferAttribute,
  type InstancedMesh,
  type InterleavedBufferAttribute,
  type Mesh,
  type Object3D,
} from 'three';

/** Merged world-space triangles, positions + indices only. */
export interface WorldGeometry {
  positions: Float32Array;
  indices: Uint32Array;
}

/** Caps that keep a scan from consuming the tab; raise them knowingly. */
export interface ExtractOptions {
  /** Max summed vertices across all (expanded) meshes. Default 16M. */
  maxVertices?: number;
  /** Max summed triangles; the BVH built on top is the real memory sink. Default 4M. */
  maxTriangles?: number;
}

export const DEFAULT_MAX_VERTICES = 16_000_000;
export const DEFAULT_MAX_TRIANGLES = 4_000_000;

/**
 * One merged mesh plus its instance repetition. Only metadata is kept between
 * the counting pass and the fill pass — geometry is transformed straight into
 * the final arrays, so peak memory is one copy instead of chunks + copy.
 */
interface MeshEntry {
  mesh: Mesh;
  instanced: boolean;
  /** Vertices per instance. */
  vertices: number;
  /** Indices per instance (sequential when the geometry is non-indexed). */
  indices: number;
}

function collectEntries(root: Object3D): MeshEntry[] {
  const entries: MeshEntry[] = [];
  const visit = (object: Object3D) => {
    if (!object.visible || object.userData?.scanIgnore === true) {
      return;
    }
    if ((object as Mesh).isMesh) {
      const mesh = object as Mesh;
      const position = mesh.geometry.getAttribute('position');
      if (position && position.count > 0) {
        if (position.itemSize !== 3) {
          throw new Error('scan geometry: position attribute must have itemSize 3');
        }
        const index = mesh.geometry.getIndex();
        entries.push({
          mesh,
          instanced: (object as InstancedMesh).isInstancedMesh === true,
          vertices: position.count,
          indices: index ? index.count : position.count,
        });
      }
    }
    for (const child of object.children) {
      visit(child);
    }
  };
  visit(root);
  return entries;
}

function repetitions(entry: MeshEntry): number {
  return entry.instanced ? (entry.mesh as InstancedMesh).count : 1;
}

/**
 * Bakes every visible Mesh in `root` into one world-space indexed geometry.
 * InstancedMesh instances are expanded; skinned meshes are taken in bind pose
 * (no skeleton deformation); morph targets are ignored — v1 limitations.
 *
 * Meshes flagged `userData.scanIgnore = true` are skipped. That exists for
 * decoration that must not enter the domain: a display plinth under a relief
 * would otherwise stretch the bbox downward, so "no hit" (silence) would no
 * longer sit at the bottom of the energy range and the record would lose
 * dynamic range to empty geometry.
 */
export function extractWorldGeometry(root: Object3D, options: ExtractOptions = {}): WorldGeometry {
  root.updateMatrixWorld(true);

  const entries = collectEntries(root);
  if (entries.length === 0) {
    throw new Error('scan geometry: no visible mesh geometry');
  }

  const maxVertices = options.maxVertices ?? DEFAULT_MAX_VERTICES;
  const maxTriangles = options.maxTriangles ?? DEFAULT_MAX_TRIANGLES;
  let positionCount = 0;
  let indexCount = 0;
  for (const entry of entries) {
    const reps = repetitions(entry);
    positionCount += entry.vertices * reps;
    indexCount += entry.indices * reps;
  }
  if (positionCount > maxVertices) {
    throw new Error(
      `scan geometry: too many vertices (${positionCount.toLocaleString('en-US')} > ${maxVertices.toLocaleString('en-US')} cap) — simplify the model`,
    );
  }
  if (indexCount / 3 > maxTriangles) {
    throw new Error(
      `scan geometry: too many triangles (${Math.floor(indexCount / 3).toLocaleString('en-US')} > ${maxTriangles.toLocaleString('en-US')} cap) — simplify the model`,
    );
  }

  const positions = new Float32Array(positionCount * 3);
  const indices = new Uint32Array(indexCount);
  const instanceMatrix = new Matrix4();
  const worldMatrix = new Matrix4();

  let positionOffset = 0;
  let indexOffset = 0;
  let vertexBase = 0;

  for (const entry of entries) {
    const attribute = entry.mesh.geometry.getAttribute('position') as
      | BufferAttribute
      | InterleavedBufferAttribute;
    const index = entry.mesh.geometry.getIndex();
    const reps = repetitions(entry);
    for (let rep = 0; rep < reps; rep++) {
      if (entry.instanced) {
        const instanced = entry.mesh as InstancedMesh;
        instanced.getMatrixAt(rep, instanceMatrix);
        worldMatrix.multiplyMatrices(instanced.matrixWorld, instanceMatrix);
      } else {
        worldMatrix.copy(entry.mesh.matrixWorld);
      }

      // Fill pass: bake world transforms directly into the merged arrays.
      const e = worldMatrix.elements;
      for (let i = 0; i < entry.vertices; i++) {
        const x = attribute.getX(i);
        const y = attribute.getY(i);
        const z = attribute.getZ(i);
        positions[positionOffset + i * 3] = e[0] * x + e[4] * y + e[8] * z + e[12];
        positions[positionOffset + i * 3 + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
        positions[positionOffset + i * 3 + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
      }

      if (index) {
        for (let i = 0; i < entry.indices; i++) {
          indices[indexOffset + i] = index.getX(i) + vertexBase;
        }
      } else {
        for (let i = 0; i < entry.indices; i++) {
          indices[indexOffset + i] = i + vertexBase;
        }
      }

      positionOffset += entry.vertices * 3;
      indexOffset += entry.indices;
      vertexBase += entry.vertices;
    }
  }

  return { positions, indices };
}
