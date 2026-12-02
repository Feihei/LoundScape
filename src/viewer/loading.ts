import { Group, type Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { Mesh, MeshStandardMaterial } from 'three';

export const SUPPORTED_EXTENSIONS = ['glb', 'gltf', 'obj', 'stl'] as const;

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}

export function isSupportedModel(name: string): boolean {
  return (SUPPORTED_EXTENSIONS as readonly string[]).includes(extensionOf(name));
}

/** Resolves companion files (.gltf → .bin, textures) from the same drop/pick. */
class BlobResolver {
  readonly urls = new Map<string, string>();

  constructor(files: File[]) {
    for (const file of files) {
      this.urls.set(file.name.toLowerCase(), URL.createObjectURL(file));
      // Some exporters reference textures with a folder prefix; match basenames.
      this.urls.set(file.name.split('/').pop()!.toLowerCase(), URL.createObjectURL(file));
    }
  }

  resolve(url: string): string | null {
    const name = url.split('?')[0].split('/').pop()?.toLowerCase() ?? '';
    return this.urls.get(name) ?? null;
  }

  dispose(): void {
    for (const url of new Set(this.urls.values())) {
      URL.revokeObjectURL(url);
    }
    this.urls.clear();
  }
}

function normalizeMaterial(object: Object3D): void {
  object.traverse((child) => {
    const mesh = child as Mesh;
    if (!mesh.isMesh) {
      return;
    }
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    const material = mesh.material;
    const list = Array.isArray(material) ? material : [material];
    for (const entry of list) {
      const std = entry as MeshStandardMaterial;
      if (!std) {
        continue;
      }
      // Imported models often arrive unlit, fully metallic or double-sided by
      // accident; the viewer lighting is calibrated for rough dielectric clay.
      std.metalness = Math.min(std.metalness ?? 0, 0.25);
      std.roughness = Math.max(std.roughness ?? 1, 0.35);
    }
  });
}

export interface LoadedModel {
  object: Object3D;
  /** File name or preset label, for the panel readout. */
  name: string;
  triangles: number;
  meshes: number;
  /**
   * Vertical exaggeration baked into the mesh at build time (1 = true scale).
   * Display-only: the scanner normalises height across the bbox, so the audio
   * is identical whether a mountain is 4 km or 40 km tall.
   */
  verticalScale?: number;
  /** True relief in metres, before exaggeration. */
  heightM?: number;
  /** Plan footprint in metres (long axis). */
  footprintM?: number;
}

/** Reads the display metadata our own builder writes onto the scene node. */
function readVerticalMeta(
  gltf: { scene: Object3D },
): Pick<LoadedModel, 'verticalScale' | 'heightM' | 'footprintM'> {
  // GLTFLoader copies `scenes[i].extras` onto the scene's userData, so the
  // builder's numbers arrive here without any custom parsing.
  const extras = gltf.scene.userData as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  return {
    verticalScale: num(extras.verticalScale),
    heightM: num(extras.heightM),
    footprintM: num(extras.footprintM),
  };
}

export function countGeometry(root: Object3D): { triangles: number; meshes: number } {
  let triangles = 0;
  let meshes = 0;
  root.traverse((object) => {
    const mesh = object as Mesh;
    if (!mesh.isMesh || !mesh.visible) {
      return;
    }
    meshes++;
    const geometry = mesh.geometry;
    const index = geometry.getIndex();
    const position = geometry.getAttribute('position');
    triangles += index ? index.count / 3 : position ? position.count / 3 : 0;
  });
  return { triangles: Math.round(triangles), meshes };
}

/**
 * Loads a model file (plus its sibling files) into a fresh group. Meshes are
 * wrapped so the caller can swap content without touching the lighting rig.
 */
export async function loadModelFile(files: File[]): Promise<LoadedModel> {
  const primary =
    files.find((file) => isSupportedModel(file.name) && extensionOf(file.name) !== 'bin') ?? files[0];
  if (!primary || !isSupportedModel(primary.name)) {
    throw new Error('unsupported model format (use .glb, .gltf, .obj or .stl)');
  }
  const resolver = new BlobResolver(files);
  const buffer = await primary.arrayBuffer();
  const group = new Group();
  group.name = primary.name;
  let vertical: Pick<LoadedModel, 'verticalScale' | 'heightM' | 'footprintM'> = {};

  try {
    const ext = extensionOf(primary.name);
    if (ext === 'glb' || ext === 'gltf') {
      const loader = new GLTFLoader();
      const base = resolver.resolve(primary.name) ?? '';
      if (base && ext === 'gltf') {
        loader.setResourcePath(base.slice(0, base.lastIndexOf('/') + 1));
      }
      loader.manager.setURLModifier((url) => resolver.resolve(url) ?? url);
      const gltf = await loader.parseAsync(buffer, base.slice(0, base.lastIndexOf('/') + 1));
      vertical = readVerticalMeta(gltf);
      group.add(gltf.scene);
    } else if (ext === 'obj') {
      const loader = new OBJLoader();
      loader.manager.setURLModifier((url) => resolver.resolve(url) ?? url);
      const text = new TextDecoder().decode(buffer);
      const object = loader.parse(text);
      object.traverse((child) => {
        const mesh = child as Mesh;
        if (mesh.isMesh && (!mesh.material || Array.isArray(mesh.material))) {
          mesh.material = new MeshStandardMaterial({ color: '#c8d6e4', roughness: 0.5 });
        }
      });
      group.add(object);
    } else {
      const loader = new STLLoader();
      const geometry = loader.parse(buffer);
      group.add(new Mesh(geometry, new MeshStandardMaterial({ color: '#c8d6e4', roughness: 0.45 })));
    }
  } catch (error) {
    resolver.dispose();
    throw error instanceof Error ? error : new Error(String(error));
  }

  normalizeMaterial(group);
  const { triangles, meshes } = countGeometry(group);
  if (triangles === 0) {
    resolver.dispose();
    throw new Error(`${primary.name} contains no visible mesh geometry`);
  }
  return { object: group, name: primary.name, triangles, meshes, ...vertical };
}
