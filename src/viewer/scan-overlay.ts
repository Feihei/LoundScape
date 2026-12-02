import {
  Box3,
  BoxGeometry,
  BufferGeometry,
  DoubleSide,
  EdgesGeometry,
  Float32BufferAttribute,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Points,
  PointsMaterial,
  Vector3,
} from 'three';
import type { Params } from '../core/index.ts';

/**
 * Scan preview: the bbox, a scan bed on the floor, and a curtain that sweeps
 * across while the worker reports progress.
 *
 * The bed is deliberately wider than the footprint: rays fired straight down at
 * the object are hidden by the object itself, so the grid only reads if it also
 * extends past the silhouette. Purely visual — it never computes the record.
 */
export class ScanOverlay {
  readonly group = new Group();
  private readonly bbox = new LineSegments(
    new EdgesGeometry(new BoxGeometry(1, 1, 1)),
    new LineBasicMaterial({ color: 0x3a5f72, transparent: true, opacity: 0.22, depthWrite: false }),
  );
  private readonly bed = new LineSegments(
    new BufferGeometry(),
    new LineBasicMaterial({ color: 0x2f6274, transparent: true, opacity: 0.3, depthWrite: false }),
  );
  private readonly stations = new Points(
    new BufferGeometry(),
    new PointsMaterial({
      color: 0x7fd8ef,
      size: 0.014,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.5,
      depthWrite: false,
    }),
  );
  private readonly curtain: Mesh;
  private box: Box3 | null = null;

  constructor() {
    this.curtain = new Mesh(
      new PlaneGeometry(1, 1),
      new MeshBasicMaterial({
        color: 0x6fe3ff,
        transparent: true,
        opacity: 0.09,
        side: DoubleSide,
        depthWrite: false,
      }),
    );
    this.curtain.visible = false;
    this.group.add(this.bed, this.stations, this.bbox, this.curtain);
    this.group.visible = false;
  }

  /** Lays out the box, bed and ray stations for a new scan. */
  layout(box: Box3, params: Params, frames: number): void {
    const size = new Vector3();
    box.getSize(size);
    const center = new Vector3();
    box.getCenter(center);

    this.bbox.scale.set(Math.max(size.x, 1e-3), Math.max(size.y, 1e-3), Math.max(size.z, 1e-3));
    this.bbox.position.copy(center);

    const floor = box.min.y - Math.max(1e-4, size.y * 0.002);
    const spread = 1.18;

    // Scan bed: the sampling domain, extended so it frames rather than hides.
    const halfX = (size.x / 2) * spread;
    const halfZ = (size.z / 2) * spread;
    const bedPoints: number[] = [];
    const divisions = 12;
    for (let i = 0; i <= divisions; i++) {
      const t = i / divisions;
      const x = center.x - halfX + 2 * halfX * t;
      bedPoints.push(x, floor, center.z - halfZ, x, floor, center.z + halfZ);
      const z = center.z - halfZ + 2 * halfZ * t;
      bedPoints.push(center.x - halfX, floor, z, center.x + halfX, floor, z);
    }
    setPositions(this.bed, bedPoints);

    // Ray stations along the real footprint, thinned to stay legible.
    const cols = Math.min(72, Math.max(8, frames));
    const rows = Math.min(40, Math.max(4, params.yRows));
    const stationPoints: number[] = [];
    for (let c = 0; c < cols; c++) {
      for (let r = 0; r < rows; r++) {
        const x = box.min.x + (size.x * c) / Math.max(1, cols - 1);
        const z = box.min.z + (size.z * r) / Math.max(1, rows - 1);
        stationPoints.push(x, floor, z);
      }
    }
    setPositions(this.stations, stationPoints);
    this.stations.material.size = Math.max(size.x, size.z) * 0.006;

    this.curtain.geometry.dispose();
    this.curtain.geometry = new PlaneGeometry(size.z * spread, size.y * 1.04);
    this.curtain.rotation.y = Math.PI / 2;
    this.curtain.position.set(box.min.x, center.y, center.z);
    this.curtain.visible = false;

    this.box = box.clone();
    this.group.visible = true;
  }

  /** Progress 0…1 moves the sweep curtain across X. */
  setProgress(progress: number): void {
    if (!this.box) {
      return;
    }
    this.curtain.visible = true;
    const x = this.box.min.x + (this.box.max.x - this.box.min.x) * Math.min(1, Math.max(0, progress));
    this.curtain.position.x = x;
  }

  /** `active` = mid-scan (brighter, curtain moving); otherwise a quiet preview. */
  setActive(active: boolean): void {
    if (!active) {
      this.curtain.visible = false;
    }
    (this.bbox.material as LineBasicMaterial).opacity = active ? 0.34 : 0.18;
    (this.bed.material as LineBasicMaterial).opacity = active ? 0.4 : 0.24;
    this.stations.material.opacity = active ? 0.7 : 0.4;
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible && this.box !== null;
  }

  clear(): void {
    this.group.visible = false;
    this.curtain.visible = false;
  }

  dispose(): void {
    this.bbox.geometry.dispose();
    this.bed.geometry.dispose();
    this.stations.geometry.dispose();
    this.curtain.geometry.dispose();
  }
}

function setPositions(target: LineSegments | Points, coords: number[]): void {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(coords, 3));
  target.geometry.dispose();
  target.geometry = geometry;
}
