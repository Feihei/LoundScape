import {
  BoxGeometry,
  BufferGeometry,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshLambertMaterial,
  Object3D,
  TorusGeometry,
  TorusKnotGeometry,
  type Material,
} from 'three';

/**
 * Procedural demo models. Deterministic (no Math.random) so the zero-asset
 * demo scans identically on every reload and matches the Node fixtures.
 *
 * Heightfields are returned as *solids* (surface + skirt + floor). A bare
 * surface reads as a floating sheet, and on screen a sheet's flat corners
 * dominate the silhouette instead of the sculpture.
 */
export interface Preset {
  id: string;
  label: string;
  /** Human hint about the sound it produces. */
  hint: string;
  build(): Object3D;
}

// Diffuse-only (Lambert) on purpose: with any specular term, the large flat
// apron seen at a grazing angle picks up a Fresnel sheet and renders as a pale
// plate far brighter than its albedo. Lambert keeps "dark base = silence" true.
const SURFACE_MATERIAL = new MeshLambertMaterial({
  color: '#ffffff',
  vertexColors: true,
});

/**
 * Height-based tint for the *model* view: a near-neutral clay ramp from slate
 * to pale ivory. Deliberately not the record ramp — a strongly coloured model
 * fights the landscape view for the same visual language, and a cyan base plate
 * reads as a light source rather than as silence.
 */
function modelTint(energy: number): [number, number, number] {
  const t = Math.pow(Math.min(1, Math.max(0, energy)), 0.85);
  // Kept well under 1: a near-white albedo plus key/fill/rim clips to flat
  // white under ACES, which erases every slope in the sculpt.
  // Charcoal base → warm stone crest. Kept mid-toned (not near-white): a white
  // albedo clips under the key light and the sculpture loses its shading,
  // which is exactly the information the scan is supposed to come from.
  const low: [number, number, number] = [0.012, 0.014, 0.018];
  const high: [number, number, number] = [0.5, 0.475, 0.43];
  return [
    low[0] + (high[0] - low[0]) * t,
    low[1] + (high[1] - low[1]) * t,
    low[2] + (high[2] - low[2]) * t,
  ];
}

/** Square XZ heightfield surface, vertex-tinted by normalized height. */
export function heightfieldGeometry(
  size: number,
  segments: number,
  height: (x: number, z: number) => number,
): BufferGeometry {
  const count = segments + 1;
  const positions: number[] = [];
  const uvs: number[] = [];
  let minY = Infinity;
  let maxY = -Infinity;

  for (let iz = 0; iz < count; iz++) {
    for (let ix = 0; ix < count; ix++) {
      const x = -size / 2 + (size * ix) / segments;
      const z = -size / 2 + (size * iz) / segments;
      const y = height(x, z);
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      positions.push(x, y, z);
      uvs.push(ix / segments, iz / segments);
    }
  }

  const span = maxY - minY;
  const colors: number[] = [];
  for (let i = 1; i < positions.length; i += 3) {
    const e = span > 1e-6 ? (positions[i] - minY) / span : 0;
    const [r, g, b] = modelTint(e);
    colors.push(r, g, b);
  }

  const indices: number[] = [];
  for (let iz = 0; iz < segments; iz++) {
    for (let ix = 0; ix < segments; ix++) {
      const a = iz * count + ix;
      const b = a + 1;
      const c = a + count;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * Plinth walls under the heightfield perimeter.
 *
 * Deliberately open at the bottom: a floor cap is invisible from below but its
 * far edge shows from above, where it projects beyond the sculpture as a
 * floating dark mat.
 *
 * Normals are written explicitly rather than derived: the four walls are
 * coplanar strips, and `computeVertexNormals` on a non-indexed strip can end up
 * pointing inward, which lights the base from the wrong side and reads as
 * vertical striping.
 */
export function skirtGeometry(
  size: number,
  segments: number,
  height: (x: number, z: number) => number,
  floorY: number,
): BufferGeometry {
  const half = size / 2;
  const positions: number[] = [];
  const normals: number[] = [];

  const quad = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    dx: number, dy: number, dz: number,
    nx: number, ny: number, nz: number,
  ) => {
    positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    positions.push(ax, ay, az, cx, cy, cz, dx, dy, dz);
    for (let i = 0; i < 6; i++) {
      normals.push(nx, ny, nz);
    }
  };

  const gridX = (ix: number) => -half + (size * ix) / segments;

  for (let i = 0; i < segments; i++) {
    const x0 = gridX(i);
    const x1 = gridX(i + 1);
    const z0 = -half;
    const z1 = half;
    // -Z wall, outward normal (0, 0, -1)
    quad(
      x0, floorY, z0, x1, floorY, z0, x1, height(x1, z0), z0, x0, height(x0, z0), z0,
      0, 0, -1,
    );
    // +Z wall
    quad(
      x1, floorY, z1, x0, floorY, z1, x0, height(x0, z1), z1, x1, height(x1, z1), z1,
      0, 0, 1,
    );
    // -X wall
    quad(
      x0, floorY, z1, x0, floorY, z0, x0, height(x0, z0), z0, x0, height(x0, z1), z1,
      -1, 0, 0,
    );
    // +X wall
    quad(
      x1, floorY, z0, x1, floorY, z1, x1, height(x1, z1), z1, x1, height(x1, z0), z0,
      1, 0, 0,
    );
  }

  // Vertex colours matching the surface ramp: the plinth must read as the same
  // solid as the relief. A separate dark material turns the base into a black
  // tray that looks like a second object holding the sculpture.
  const colors: number[] = [];
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 1; i < positions.length; i += 3) {
    const y = positions[i];
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const span = Math.max(1e-6, maxY - minY);
  for (let i = 1; i < positions.length; i += 3) {
    // Bias low: the wall is below the relief, so it should sit in the dark end.
    const e = ((positions[i] - minY) / span) * 0.55;
    const [r, g, b] = modelTint(e);
    colors.push(r, g, b);
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new Float32BufferAttribute(normals, 3));
  geometry.setAttribute('color', new Float32BufferAttribute(colors, 3));
  geometry.computeBoundingSphere();
  return geometry;
}

function solidHeightfield(
  size: number,
  segments: number,
  height: (x: number, z: number) => number,
): Group {
  const group = new Group();
  group.name = 'heightfield';

  const surface = new Mesh(heightfieldGeometry(size, segments, height), SURFACE_MATERIAL);
  surface.name = 'heightfield-surface';
  group.add(surface);

  // Sample the floor a little lower than the terrain's own minimum so the
  // sculpture has visible thickness without eating the scan's dynamic range.
  let minY = Infinity;
  let maxY = -Infinity;
  for (let iz = 0; iz <= segments; iz++) {
    for (let ix = 0; ix <= segments; ix++) {
      const y = height(-size / 2 + (size * ix) / segments, -size / 2 + (size * iz) / segments);
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  // A thin plinth: thick enough to read as a solid object, thin enough that the
  // sculpture's own relief stays the subject.
  const floorY = minY - Math.max(1e-3, (maxY - minY) * 0.07);
  const skirt = new Mesh(skirtGeometry(size, segments, height, floorY), SURFACE_MATERIAL);
  skirt.name = 'heightfield-skirt';
  // The plinth is presentation, not sculpture: scanning it would stretch the
  // bbox below the relief and eat the record's dynamic range.
  skirt.userData.scanIgnore = true;
  group.add(skirt);
  return group;
}

const smoothstep = (edge0: number, edge1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

const latheMaterial = () =>
  new MeshLambertMaterial({
    color: '#5c6c7a',
    side: DoubleSide,
  });

export const PRESETS: Preset[] = [
  {
    id: 'plateau',
    label: 'Plateau',
    hint: 'flat mesa — a steady harmonic band',
    build: () =>
      solidHeightfield(2, 112, (x, z) => {
        // Rounded mesa: a flat top with soft shoulders, so a scanned column
        // holds one wide band instead of clicking at a cliff edge.
        // Two terraces, tight shoulders. Tight shoulders matter: a long smooth
        // ramp scans into a smear of mid energies instead of two clear bands.
        const r = Math.max(Math.abs(x), Math.abs(z));
        const lower = 1 - smoothstep(0.8, 0.9, r);
        const upper = 1 - smoothstep(0.42, 0.52, r);
        return 0.36 * lower + 0.38 * upper;
      }),
  },
  {
    id: 'ridge',
    label: 'Sweep ridge',
    hint: 'one band gliding upward — a rising tone',
    build: () =>
      solidHeightfield(2, 128, (x, z) => {
        const u = (x + 1) / 2;
        const center = -0.8 + 1.6 * u;
        return 0.86 * Math.exp(-(((z - center) / 0.1) ** 2)) + 0.02;
      }),
  },
  {
    id: 'terrain',
    label: 'Terrain',
    hint: 'layered hills — noise-like texture',
    build: () =>
      solidHeightfield(2, 128, (x, z) => {
        const a = 0.3 * Math.sin(x * 2.6 + 0.7) * Math.cos(z * 3.1 - 0.4);
        const b = 0.18 * Math.sin(x * 5.3 + z * 4.1 + 1.2);
        const c = 0.09 * Math.cos(x * 11.4 - z * 9.2);
        return 0.46 + a + b + c;
      }),
  },
  {
    id: 'steps',
    label: 'Stairs',
    hint: 'stacked steps — a chord climbing in octaves',
    build: () =>
      solidHeightfield(2, 128, (x) => {
        const u = (x + 1) / 2;
        // Softened step edges land as glides, not clicks.
        const quantized = Math.floor(u * 6) / 5;
        const blend = (u * 6) % 1;
        return 0.06 + 0.78 * (quantized + 0.2 * smoothstep(0.84, 1, blend));
      }),
  },
  {
    id: 'torus',
    label: 'Torus',
    hint: 'ring — hollow centre, buzzy edges',
    build: () => {
      const mesh = new Mesh(new TorusGeometry(0.72, 0.3, 48, 112), latheMaterial());
      mesh.rotation.x = Math.PI / 2;
      mesh.position.y = 0.55;
      mesh.name = 'torus';
      return mesh;
    },
  },
  {
    id: 'knot',
    label: 'Torus knot',
    hint: 'tangled ridge — dense inharmonic wash',
    build: () => {
      const mesh = new Mesh(new TorusKnotGeometry(0.58, 0.17, 240, 20), latheMaterial());
      mesh.rotation.x = Math.PI / 2;
      mesh.position.y = 0.55;
      mesh.name = 'knot';
      return mesh;
    },
  },
  {
    id: 'block',
    label: 'Slab',
    hint: 'solid box — a single flat band',
    build: () => {
      const mesh = new Mesh(new BoxGeometry(1.6, 0.7, 1.6), latheMaterial());
      mesh.position.y = 0.35;
      mesh.name = 'slab';
      return mesh;
    },
  },
];

export function presetById(id: string): Preset {
  const preset = PRESETS.find((entry) => entry.id === id);
  if (!preset) {
    throw new Error(`unknown preset: ${id}`);
  }
  return preset;
}

/** Releases geometries/materials of a discarded preset or model. */
export function disposeObject(root: Object3D): void {
  root.traverse((object) => {
    const mesh = object as Mesh;
    if (mesh.isMesh) {
      mesh.geometry?.dispose();
      const material = mesh.material as Material | Material[];
      if (Array.isArray(material)) {
        material.forEach((entry) => entry.dispose());
      } else if (material && material !== SURFACE_MATERIAL) {
        // Shared preset materials outlive individual models.
        material.dispose();
      }
    }
  });
}
