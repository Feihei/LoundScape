/**
 * Minimal binary glTF (GLB) writer.
 *
 * The viewer only needs positions, normals, indices and vertex colours, so this
 * stays a hand-rolled writer instead of pulling in three's GLTFExporter — that
 * exporter needs FileReader/Blob and does not run under plain Node.
 *
 * Output is a single self-contained .glb: JSON chunk + BIN chunk, one mesh,
 * one primitive, one material. No textures, no external buffers.
 */

export interface GlbMesh {
  /** XYZ triples, world space, Y up. */
  positions: Float32Array;
  /** XYZ triples, matching `positions`. */
  normals: Float32Array;
  /** RGB triples, 0…1, matching `positions`. */
  colors: Float32Array;
  /** Unsigned 32-bit triangle indices. */
  indices: Uint32Array;
}

const GLB_MAGIC = 0x46546c67; // 'glTF'
const CHUNK_JSON = 0x4e4f534a; // 'JSON'
const CHUNK_BIN = 0x004e4942; // 'BIN\0'

const COMPONENT_FLOAT = 5126;
const COMPONENT_UINT = 5125;
const TARGET_ARRAY_BUFFER = 34962;
const TARGET_ELEMENT_ARRAY_BUFFER = 34963;

function padTo4(length: number): number {
  return (4 - (length % 4)) % 4;
}

/** Pads a byte array to a 4-byte boundary, using `fill` as the pad byte. */
function pad(bytes: Uint8Array, fill: number): Uint8Array {
  const extra = padTo4(bytes.length);
  if (extra === 0) {
    return bytes;
  }
  const out = new Uint8Array(bytes.length + extra);
  out.set(bytes);
  out.fill(fill, bytes.length);
  return out;
}

function alignBuffer(offset: number): number {
  return offset + padTo4(offset);
}

/**
 * Writes one mesh as a GLB byte buffer.
 *
 * `name` lands in the mesh/node name so the viewer's readout shows something
 * meaningful instead of "Object_0". `extras` is copied verbatim onto the scene
 * node, which is how a model declares display-only facts (e.g. the vertical
 * exaggeration applied at build time).
 */
export function writeGlb(
  mesh: GlbMesh,
  name: string,
  extras?: Record<string, unknown>,
): Uint8Array {
  const vertexCount = mesh.positions.length / 3;
  if (mesh.normals.length !== mesh.positions.length) {
    throw new Error('glb: normals must match positions');
  }
  if (mesh.colors.length !== mesh.positions.length) {
    throw new Error('glb: colors must match positions');
  }
  if (mesh.indices.length === 0 || mesh.indices.length % 3 !== 0) {
    throw new Error('glb: indices must be a non-empty multiple of 3');
  }
  for (const index of mesh.indices) {
    if (index >= vertexCount) {
      throw new Error(`glb: index ${index} out of range for ${vertexCount} vertices`);
    }
  }

  const posBytesSource = new Uint8Array(mesh.positions.buffer, mesh.positions.byteOffset, mesh.positions.byteLength);
  const nrmBytesSource = new Uint8Array(mesh.normals.buffer, mesh.normals.byteOffset, mesh.normals.byteLength);
  const colBytesSource = new Uint8Array(mesh.colors.buffer, mesh.colors.byteOffset, mesh.colors.byteLength);
  const idxBytesSource = new Uint8Array(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength);

  const posBytes = pad(posBytesSource, 0);
  const nrmBytes = pad(nrmBytesSource, 0);
  const colBytes = pad(colBytesSource, 0);
  const idxBytes = pad(idxBytesSource, 0);

  const posOffset = 0;
  const nrmOffset = posOffset + posBytes.length;
  const colOffset = nrmOffset + nrmBytes.length;
  const idxOffset = colOffset + colBytes.length;
  const binLength = idxOffset + idxBytes.length;

  const bin = new Uint8Array(binLength);
  bin.set(posBytes, posOffset);
  bin.set(nrmBytes, nrmOffset);
  bin.set(colBytes, colOffset);
  bin.set(idxBytes, idxOffset);

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.positions.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      const v = mesh.positions[i + a];
      if (v < min[a]) min[a] = v;
      if (v > max[a]) max[a] = v;
    }
  }

  const json = {
    asset: { version: '2.0', generator: 'LoundScape glb-writer' },
    scene: 0,
    scenes: [{ name, nodes: [0], ...(extras ? { extras } : {}) }],
    nodes: [{ name, mesh: 0 }],
    meshes: [
      {
        name,
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 },
            indices: 3,
            material: 0,
            mode: 4,
          },
        ],
      },
    ],
    materials: [
      {
        name: 'sculpture',
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1],
          metallicFactor: 0,
          roughnessFactor: 0.55,
        },
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: COMPONENT_FLOAT,
        count: vertexCount,
        type: 'VEC3',
        min,
        max,
      },
      { bufferView: 1, componentType: COMPONENT_FLOAT, count: vertexCount, type: 'VEC3' },
      { bufferView: 2, componentType: COMPONENT_FLOAT, count: vertexCount, type: 'VEC3' },
      {
        bufferView: 3,
        componentType: COMPONENT_UINT,
        count: mesh.indices.length,
        type: 'SCALAR',
      },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: posOffset, byteLength: posBytes.length, target: TARGET_ARRAY_BUFFER },
      { buffer: 0, byteOffset: nrmOffset, byteLength: nrmBytes.length, target: TARGET_ARRAY_BUFFER },
      { buffer: 0, byteOffset: colOffset, byteLength: colBytes.length, target: TARGET_ARRAY_BUFFER },
      {
        buffer: 0,
        byteOffset: idxOffset,
        byteLength: idxBytes.length,
        target: TARGET_ELEMENT_ARRAY_BUFFER,
      },
    ],
    buffers: [{ byteLength: binLength }],
  };

  const jsonBytes = pad(new TextEncoder().encode(JSON.stringify(json)), 0x20);
  const totalLength = 12 + 8 + jsonBytes.length + 8 + bin.length;
  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);

  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLength, true);

  view.setUint32(12, jsonBytes.length, true);
  view.setUint32(16, CHUNK_JSON, true);
  out.set(jsonBytes, 20);

  const binHeader = 20 + jsonBytes.length;
  view.setUint32(binHeader, bin.length, true);
  view.setUint32(binHeader + 4, CHUNK_BIN, true);
  out.set(bin, binHeader + 8);

  // `alignBuffer` is exported for callers that need the same rounding rule.
  void alignBuffer;
  return out;
}
