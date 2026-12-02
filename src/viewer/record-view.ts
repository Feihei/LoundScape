import {
  AdditiveBlending,
  BufferAttribute,
  Box3,
  BufferGeometry,
  LineSegments,
  Color,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
} from 'three';
import type { Record } from '../core/index.ts';
import { buildLandscape, columnProfile, lodCaps, pickLodTier, type Landscape } from './landscape.ts';
import { energyToRgb } from './colormap.ts';
import { contourLevels, fieldContours } from './contours.ts';

const ACCENT = new Color('#6fe3ff');

/**
 * Browser-only device signals for the LOD tier, read defensively: both fields
 * are optional and `deviceMemory` is Chrome-only. Missing signals resolve to
 * the `high` tier inside `pickLodTier`.
 */
function deviceProfile(): { cores?: number; memoryGb?: number } {
  if (typeof navigator === 'undefined') {
    return {};
  }
  const nav = navigator as { hardwareConcurrency?: number; deviceMemory?: number };
  return { cores: nav.hardwareConcurrency, memoryGb: nav.deviceMemory };
}

/**
 * The 3D record landscape: a heightfield where Y is energy (X = time,
 * Z = log-frequency). Owns the playhead plane, the current-column ribbon and
 * the bbox / scan-grid overlay. One surface material is reused across records
 * so re-scanning does not churn GPU programs.
 */
export class RecordView {
  readonly group = new Group();
  private readonly landscapeGroup = new Group();
  private readonly columnGroup = new Group();
  private readonly overlayGroup = new Group();

  private readonly surfaceMaterial: MeshBasicMaterial;
  private readonly playhead: Mesh;
  private readonly playheadGlow: Mesh;
  private readonly columnLine: Line;
  private readonly columnGeometry = new BufferGeometry();

  private surface: Mesh | null = null;
  private contourLines: LineSegments | null = null;
  /** Exposed read-only for the debug harness and the 2D inset. */
  landscape: Landscape | null = null;
  private record: Record | null = null;
  private columnPositions = new Float32Array(0);
  private columnColors = new Float32Array(0);
  private columnProfileBuf = new Float32Array(0);
  /** Fixed for the page's lifetime: device capability does not change mid-session. */
  private readonly lod = lodCaps(pickLodTier(deviceProfile()));

  constructor() {
    // Unlit on purpose. This surface is a *readout*: colour must mean energy and
    // nothing else. Any lighting term re-maps the colour (a bright key washes
    // low energies to mid-teal, a rim light invents a fake glow), which is why
    // a lit landscape reads as moulded plastic. Form comes from the baked slope
    // shading in `buildLandscape`.
    this.surfaceMaterial = new MeshBasicMaterial({
      vertexColors: true,
      side: DoubleSide,
    });

    // Playhead as a cursor, not a curtain: a full-height translucent plane
    // reads as a pane of glass standing on the terrain. A narrow strip of the
    // full height reads as "where the needle is".
    this.playhead = new Mesh(
      new PlaneGeometry(1, 1),
      new MeshBasicMaterial({
        color: ACCENT,
        transparent: true,
        opacity: 0.85,
        side: DoubleSide,
        depthWrite: false,
        blending: AdditiveBlending,
      }),
    );
    this.playhead.rotation.y = Math.PI / 2;

    this.playheadGlow = new Mesh(
      new PlaneGeometry(1, 1),
      new MeshBasicMaterial({
        color: ACCENT,
        transparent: true,
        opacity: 0.95,
        side: DoubleSide,
        depthWrite: false,
        blending: AdditiveBlending,
      }),
    );
    this.playheadGlow.rotation.y = Math.PI / 2;

    this.columnGeometry.setAttribute('position', new Float32BufferAttribute([], 3));
    this.columnGeometry.setAttribute('color', new Float32BufferAttribute([], 3));
    this.columnLine = new Line(
      this.columnGeometry,
      new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 1 }),
    );


    this.columnGroup.add(this.playhead, this.playheadGlow, this.columnLine);

    this.group.add(this.landscapeGroup, this.columnGroup, this.overlayGroup);
    this.group.visible = false;
  }

  get isLoaded(): boolean {
    return this.record !== null;
  }

  get bounds(): Box3 {
    return this.landscape ? new Box3().setFromObject(this.landscapeGroup) : new Box3();
  }

  /** Rebuilds the landscape mesh for a new record. */
  setRecord(record: Record): void {
    this.record = record;
    this.clearSurface();

    // Display resolution comes from the device tier, not from the record —
    // big records pool into the same mesh budget so weak machines stay fluid.
    const landscape = buildLandscape(record, this.lod);
    this.landscape = landscape;

    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(landscape.positions, 3));
    geometry.setAttribute('color', new Float32BufferAttribute(landscape.colors, 3));
    // Uint32 index attribute: a coarse grid can exceed 65k vertices.
    geometry.setIndex(new BufferAttribute(Uint32Array.from(landscape.indices), 1));
    // No normals: the material is unlit (MeshBasicMaterial), so computing them
    // is a per-rebuild CPU/memory tax that nothing reads.
    geometry.computeBoundingSphere();

    const surface = new Mesh(geometry, this.surfaceMaterial);
    surface.name = 'record-landscape';
    this.surface = surface;
    this.landscapeGroup.add(surface);

    // Iso-energy lines: a broad smooth surface needs internal structure or it
    // reads as a moulded slab rather than as terrain.
    this.addContours(landscape);

    const { depth, height, nz } = landscape;

    // Curtain spans the frequency axis and the energy height, and the glow strip
    // sits at the base so the read column is unmistakable without a glass wall.
    this.playhead.geometry.dispose();
    this.playhead.geometry = new PlaneGeometry(0.035, height - landscape.baseY);
    this.playheadGlow.geometry.dispose();
    // Readout bar across the frequency axis at the base: shows the position
    // along time even when the cursor itself is hidden behind a ridge.
    this.playheadGlow.geometry = new PlaneGeometry(depth, 0.05);

    this.columnPositions = new Float32Array(nz * 3);
    this.columnColors = new Float32Array(nz * 3);
    this.columnGeometry.setAttribute('position', new Float32BufferAttribute(this.columnPositions, 3));
    this.columnGeometry.setAttribute('color', new Float32BufferAttribute(this.columnColors, 3));

    this.setPosition(0);
    this.group.visible = true;
  }

  private addContours(landscape: Landscape): void {
    // Levels are world heights, so the search range is the terrain's own rise.
    // Feeding normalized 0…1 here bunches every ring at the foot of the relief.
    const levels = contourLevels(0, landscape.height, 7).filter((level) => level > landscape.height * 0.04);
    const segments = fieldContours(
      {
        width: landscape.width,
        depth: landscape.depth,
        nx: landscape.nx,
        nz: landscape.nz,
        heightAt: (ix, iz) => landscape.energies[iz * landscape.nx + ix] * landscape.height,
      },
      levels,
    );
    if (segments.length === 0) {
      return;
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(Array.from(segments), 3));
    const lines = new LineSegments(
      geometry,
      new LineBasicMaterial({
        color: 0xa9f0ff,
        transparent: true,
        opacity: 0.18,
        depthWrite: false,
      }),
    );
    lines.name = 'record-contours';
    this.contourLines = lines;
    this.landscapeGroup.add(lines);
  }

  /** Playhead at a normalized record position (0…1); outside fades out. */
  setPosition(p: number): void {
    const landscape = this.landscape;
    if (!landscape) {
      return;
    }
    const clamped = p < 0 ? 0 : p > 1 ? 1 : p;
    const x = (clamped - 0.5) * landscape.width;
    const outside = p < 0 || p > 1;

    this.playhead.position.set(x, landscape.baseY + (landscape.height - landscape.baseY) * 0.5, 0);
    this.playheadGlow.position.set(x, landscape.baseY + 0.004, 0);
    this.playhead.visible = !outside;
    this.playheadGlow.visible = !outside;

    this.updateColumn(clamped);
  }

  /** Current-column ribbon: the profile the playhead is reading right now. */
  private updateColumn(p: number): void {
    const record = this.record;
    const landscape = this.landscape;
    if (!record || !landscape) {
      return;
    }
    const frame = Math.round(p * (record.frames - 1));
    if (this.columnProfileBuf.length < record.rows) {
      this.columnProfileBuf = new Float32Array(record.rows);
    }
    // Reused buffer: this runs every playhead telemetry frame (~30 Hz).
    const profile = columnProfile(record, frame, this.columnProfileBuf);
    const { width, depth, height, nz } = landscape;
    const x = (p - 0.5) * width;
    const positions = this.columnPositions;
    const colors = this.columnColors;
    const rgb: [number, number, number] = [0, 0, 0];

    for (let iz = 0; iz < nz; iz++) {
      const u = nz === 1 ? 0 : iz / (nz - 1);
      const row = Math.round(u * (record.rows - 1));
      const e = profile[row];
      positions[iz * 3] = x;
      positions[iz * 3 + 1] = e * height + 0.004;
      positions[iz * 3 + 2] = (0.5 - u) * depth;
      energyToRgb(Math.max(e, 0.16), rgb);
      colors[iz * 3] = rgb[0];
      colors[iz * 3 + 1] = rgb[1];
      colors[iz * 3 + 2] = rgb[2];
    }

    const positionAttr = this.columnGeometry.getAttribute('position') as Float32BufferAttribute;
    positionAttr.array = positions;
    positionAttr.needsUpdate = true;
    const colorAttr = this.columnGeometry.getAttribute('color') as Float32BufferAttribute;
    colorAttr.array = colors;
    colorAttr.needsUpdate = true;
    this.columnGeometry.setDrawRange(0, nz);
  }

  private clearSurface(): void {
    if (this.contourLines) {
      this.landscapeGroup.remove(this.contourLines);
      this.contourLines.geometry.dispose();
      (this.contourLines.material as LineBasicMaterial).dispose();
      this.contourLines = null;
    }
    if (this.surface) {
      this.landscapeGroup.remove(this.surface);
      this.surface.geometry.dispose();
      this.surface = null;
    }
    this.landscape = null;
  }

  dispose(): void {
    this.clearSurface();
    this.columnGeometry.dispose();
    this.surfaceMaterial.dispose();
  }
}
