import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  CircleGeometry,
  Color,
  Group,
  Line,
  LineBasicMaterial,
  LineLoop,
  LineSegments,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Plane,
  Raycaster,
  Vector2,
  Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { CombPose } from '../scan/scanner.ts';

/**
 * The comb gizmo (spec §6.1): a free-pose line segment in the horizontal
 * plane, drawn just above the model. Its body is the frequency axis — tail =
 * `freqMin`, head = `freqMax` — and its teeth are a live spectrum: tooth
 * height follows the current column with the same normalized-dB mapping as
 * the landscape, so the gizmo literally shows what is sounding.
 *
 * The camera stays live while armed (orbit/zoom on empty space). The gizmo is
 * grab-based: pointerdown is intercepted in the window's capture phase —
 * before OrbitControls sees it — and a screen-space hit test decides whether
 * the gesture takes the comb or falls through to orbit.
 *
 * Gestures: body drag translates; dragging an endpoint stretches the comb
 * from the opposite endpoint (hollow ring = low-frequency tail, filled dot =
 * high-frequency head); Shift/right-drag on the body swings it around its
 * centre; Shift+wheel resizes; plain wheel stays zoom. Auto-drive moves the
 * comb on its own — uniform translation across the model, or uniform
 * rotation around the model's centre — until stopped or grabbed.
 */

const SPINE_COLOR = 0x8fd8f2;
const TAIL_COLOR = 0x8fd8f2;
const HEAD_COLOR = 0xe8b04a;
const TOOTH_LOW = new Color(0x3f9ad8);
const TOOTH_HIGH = new Color(0xe8b04a);
const TOOTH_COUNT = 64;

/** Screen-space grab radii, pixels. Endpoints win over the body. */
const ENDPOINT_RADIUS = 18;
const BODY_RADIUS = 18;
const TOOTH_RADIUS = 12;
/** Tooth tips sampled for the body hit test (teeth rise above the spine on screen). */
const HIT_SAMPLES = 16;

/** Auto-drive speeds: one traversal / revolution per this many seconds. */
const AUTO_TRAVERSE_SECONDS = 8;
const AUTO_REVOLUTION_SECONDS = 8;

export type CombAutoKind = 'off' | 'translate' | 'rotate';

/**
 * The comb length that spans this model's frequency axis.
 *
 * Pure and exported so the `Full span` button can be tested without a DOM: the
 * controller's constructor needs a canvas, but this rule does not.
 *
 * The Z extent is the axis the record walks, so a comb along it reads one
 * record column exactly. A degenerate footprint (zero Z) falls back to the
 * larger horizontal extent so the comb is never zero-length.
 */
export function fullSpanLength(bounds: Box3): number {
  const extentX = bounds.max.x - bounds.min.x;
  const extentZ = bounds.max.z - bounds.min.z;
  return extentZ > 0 ? extentZ : Math.max(extentX, extentZ);
}

export interface CombHooks {
  /** Pose changed by a gesture or auto-drive; the owner re-samples the column. */
  onPoseChange: (pose: CombPose) => void;
}

export interface CombControllerOptions {
  canvas: HTMLCanvasElement;
  camera: PerspectiveCamera;
  /** OrbitControls are paused while a comb grab is active, resumed after. */
  controls: OrbitControls;
  hooks: CombHooks;
}

type DragKind = 'none' | 'move' | 'rotate' | 'tail' | 'head';

export class CombController {
  readonly group = new Group();
  private readonly options: CombControllerOptions;
  private readonly spine: Line;
  private readonly teeth: LineSegments;
  /** Hollow ring marking the low-frequency tail endpoint. */
  private readonly tailRing: LineLoop;
  /** Filled disc marking the high-frequency head endpoint. */
  private readonly headDot: Mesh;
  private readonly plane = new Plane(new Vector3(0, 1, 0), 0);
  private readonly raycaster = new Raycaster();
  private readonly hit = new Vector3();
  private readonly grabOffset = new Vector3();
  private readonly scratch = new Vector3();

  private pose: CombPose = { cx: 0, cz: 0, angle: Math.PI / 2, length: 1 };
  private bounds: Box3 | null = null;
  /** Comb hover height: just above the bbox top. */
  private heightY = 0;
  /** Column magnitudes in normalized dB (0…1), one per tooth. */
  private toothLevels = new Float32Array(TOOTH_COUNT);
  private armed = false;
  private drag: DragKind = 'none';
  private pointerId: number | null = null;
  /** Pointer angle minus comb angle at rotate-grab, so the swing is relative. */
  private grabAngle = 0;
  /** Fixed endpoint of an endpoint drag, world space. */
  private anchor = new Vector3();
  private auto: CombAutoKind = 'off';
  private autoDistance = 0;

  constructor(options: CombControllerOptions) {
    this.options = options;
    const canvas = options.canvas;

    this.spine = new Line(
      new BufferGeometry(),
      new LineBasicMaterial({ color: SPINE_COLOR, transparent: true, opacity: 0.95 }),
    );
    this.spine.frustumCulled = false;
    this.teeth = new LineSegments(
      new BufferGeometry(),
      new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9 }),
    );
    this.teeth.frustumCulled = false;
    // Unit-size handles, scaled to the model extent in layout(): the ring is a
    // 32-segment circle in the XZ plane, the dot a filled disc facing up.
    const ringPoints: number[] = [];
    for (let i = 0; i < 32; i++) {
      const a = (i / 32) * Math.PI * 2;
      ringPoints.push(Math.cos(a), 0, Math.sin(a));
    }
    this.tailRing = new LineLoop(
      new BufferGeometry().setAttribute('position', new BufferAttribute(new Float32Array(ringPoints), 3)),
      new LineBasicMaterial({ color: TAIL_COLOR, transparent: true, opacity: 0.95 }),
    );
    this.tailRing.frustumCulled = false;
    const disc = new CircleGeometry(1, 24);
    disc.rotateX(-Math.PI / 2);
    this.headDot = new Mesh(
      disc,
      new MeshBasicMaterial({ color: HEAD_COLOR, transparent: true, opacity: 0.95 }),
    );
    this.headDot.frustumCulled = false;
    this.group.add(this.spine, this.teeth, this.tailRing, this.headDot);
    this.group.visible = false;

    // Capture phase on the window: these must run before OrbitControls' own
    // canvas listeners so a comb grab can pause the controls for the event.
    window.addEventListener('pointerdown', (event) => this.onDown(event), true);
    window.addEventListener('wheel', (event) => this.onWheel(event), { capture: true, passive: false });
    canvas.addEventListener('pointermove', (event) => this.onMove(event));
    canvas.addEventListener('pointerup', (event) => this.onUp(event));
    canvas.addEventListener('pointercancel', (event) => this.onUp(event));
    // Right-drag on the comb swings it, so the context menu must not pop while armed.
    canvas.addEventListener('contextmenu', (event) => {
      if (this.armed) {
        event.preventDefault();
      }
    });
  }

  get currentPose(): CombPose {
    return { ...this.pose };
  }

  /** Current comb length relative to the model's larger horizontal extent. */
  get lengthFactor(): number {
    if (!this.bounds) {
      return 1;
    }
    const extent = Math.max(this.bounds.max.x - this.bounds.min.x, this.bounds.max.z - this.bounds.min.z);
    return this.pose.length / extent;
  }

  get isArmed(): boolean {
    return this.armed;
  }

  get autoKind(): CombAutoKind {
    return this.auto;
  }

    /** Lays the comb out for a model: centred, along +Z (the record's frequency walk), full span. */
  layout(bounds: Box3): void {
    this.bounds = bounds.clone();
    const extentX = bounds.max.x - bounds.min.x;
    const extentZ = bounds.max.z - bounds.min.z;
    const maxExtent = Math.max(extentX, extentZ);
    this.heightY = bounds.max.y + maxExtent * 0.01;
    this.pose = {
      cx: (bounds.min.x + bounds.max.x) / 2,
      cz: (bounds.min.z + bounds.max.z) / 2,
      angle: Math.PI / 2,
      length: fullSpanLength(bounds),
    };
    this.plane.constant = -this.heightY;
    // Handles read at a constant fraction of the model, not of the comb
    // length, so they stay grabbable however short the comb gets.
    const handleR = maxExtent * 0.024;
    this.tailRing.scale.setScalar(handleR);
    this.headDot.scale.setScalar(handleR);
    this.sync();
  }

  setArmed(armed: boolean): void {
    this.armed = armed;
    this.group.visible = armed && this.bounds !== null;
    if (!armed) {
      this.drag = 'none';
      this.pointerId = null;
      this.auto = 'off';
      this.options.controls.enabled = true;
    }
  }

  /** Turns auto-drive on (translate / rotate) or off; grabbing the comb stops it. */
  setAuto(kind: CombAutoKind): void {
    this.auto = kind;
    this.autoDistance = 0;
  }

  /**
   * Restores the length `layout()` picked for this model: the true Z extent,
   * falling back to the larger horizontal extent.
   *
   * Shift+wheel can shrink the comb (down to 5% of the model) and there was no
   * way back — the arming length was only ever applied once, on load. A full
   * comb reads the whole frequency axis at once, which is the reference state a
   * scratch performance starts from, so returning to it needs to be one click.
   *
   * The centre and angle are left alone: this is a length control, not a reset.
   */
  resetLength(): void {
    if (!this.bounds) {
      return;
    }
    this.pose.length = fullSpanLength(this.bounds);
    this.emit();
  }

  /**
   * Advances auto-drive by dt seconds. Translation walks the comb
   * perpendicular to its body across one model extent, then stops (the bow
   * sustains); rotation spins it around the model's centre until stopped.
   */
  update(dt: number): void {
    if (this.auto === 'off' || !this.bounds) {
      return;
    }
    const extent = Math.max(
      this.bounds.max.x - this.bounds.min.x,
      this.bounds.max.z - this.bounds.min.z,
    );
    if (this.auto === 'translate') {
      // Perpendicular to the body: the sweep direction the body's rows read
      // across, matching how the record playhead walks columns.
      const px = -Math.sin(this.pose.angle);
      const pz = Math.cos(this.pose.angle);
      const step = (extent / AUTO_TRAVERSE_SECONDS) * dt;
      this.pose.cx += px * step;
      this.pose.cz += pz * step;
      this.autoDistance += step;
      if (this.autoDistance >= extent) {
        this.auto = 'off';
      } else {
        this.clampCenter();
      }
    } else {
      this.pose.angle += ((Math.PI * 2) / AUTO_REVOLUTION_SECONDS) * dt;
    }
    this.emit();
  }

  /** Updates tooth heights from a live column (linear magnitudes, 0 = silence). */
  setColumn(column: Float32Array, dynRangeDb: number): void {
    const rows = column.length;
    for (let i = 0; i < TOOTH_COUNT; i++) {
      const row = Math.min(rows - 1, Math.round((i / (TOOTH_COUNT - 1)) * (rows - 1)));
      const m = column[row];
      this.toothLevels[i] = m > 0 ? MathUtils.clamp((20 * Math.log10(m) + dynRangeDb) / dynRangeDb, 0, 1) : 0;
    }
    this.sync();
  }

  private emit(): void {
    this.sync();
    this.options.hooks.onPoseChange(this.currentPose);
  }

  private extent(): number {
    if (!this.bounds) {
      return 1;
    }
    return Math.max(
      this.bounds.max.x - this.bounds.min.x,
      this.bounds.max.z - this.bounds.min.z,
    );
  }

  private toothExtent(): number {
    return this.extent() * 0.14;
  }

  private lengthLimits(): { min: number; max: number } {
    const extent = this.extent();
    return { min: extent * 0.05, max: extent * 3 };
  }

  /** Rebuilds spine/teeth/handle buffers from the current pose and levels. */
  private sync(): void {
    const { cx, cz, angle, length } = this.pose;
    const dx = Math.cos(angle);
    const dz = Math.sin(angle);
    const half = length / 2;
    const y = this.heightY;
    const toothLen = this.toothExtent();

    const spinePos = new Float32Array([
      cx - dx * half, y, cz - dz * half,
      cx + dx * half, y, cz + dz * half,
    ]);
    this.spine.geometry.setAttribute('position', new BufferAttribute(spinePos, 3));

    // Teeth: one per tooth slot along the body, rising by the normalized-dB level.
    const teethPos = new Float32Array(TOOTH_COUNT * 2 * 3);
    const teethCol = new Float32Array(TOOTH_COUNT * 2 * 3);
    const tint = new Color();
    for (let i = 0; i < TOOTH_COUNT; i++) {
      const t = TOOTH_COUNT > 1 ? i / (TOOTH_COUNT - 1) : 0;
      const x = cx + dx * (t - 0.5) * length;
      const z = cz + dz * (t - 0.5) * length;
      const level = this.toothLevels[i];
      teethPos[i * 6] = x;
      teethPos[i * 6 + 1] = y;
      teethPos[i * 6 + 2] = z;
      teethPos[i * 6 + 3] = x;
      teethPos[i * 6 + 4] = y + level * toothLen;
      teethPos[i * 6 + 5] = z;
      tint.copy(TOOTH_LOW).lerp(TOOTH_HIGH, t);
      const bright = 0.3 + 0.7 * level;
      for (let v = 0; v < 2; v++) {
        teethCol[i * 6 + v * 3] = tint.r * bright;
        teethCol[i * 6 + v * 3 + 1] = tint.g * bright;
        teethCol[i * 6 + v * 3 + 2] = tint.b * bright;
      }
    }
    this.teeth.geometry.setAttribute('position', new BufferAttribute(teethPos, 3));
    this.teeth.geometry.setAttribute('color', new BufferAttribute(teethCol, 3));

    // Endpoint handles sit a hair above the spine so they read over it.
    const lift = this.extent() * 0.002;
    this.tailRing.position.set(cx - dx * half, y + lift, cz - dz * half);
    this.headDot.position.set(cx + dx * half, y + lift, cz + dz * half);
  }

  // ── gestures ─────────────────────────────────────────────

  private pointerToWorld(event: PointerEvent, out: Vector3): boolean {
    const rect = this.options.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      return false;
    }
    const ndcX = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(new Vector2(ndcX, ndcY), this.options.camera);
    return this.raycaster.ray.intersectPlane(this.plane, out) !== null;
  }

  private worldToScreen(v: Vector3, rect: DOMRect): { x: number; y: number } | null {
    this.scratch.copy(v).project(this.options.camera);
    // Behind the camera projects to a mirrored position; treat as a miss.
    if (this.scratch.z > 1) {
      return null;
    }
    return {
      x: (this.scratch.x * 0.5 + 0.5) * rect.width,
      y: (-this.scratch.y * 0.5 + 0.5) * rect.height,
    };
  }

  /**
   * Screen-space hit test: near an endpoint handle → stretch from that end,
   * near the body or a tooth → translate, otherwise the gesture belongs to
   * the camera.
   */
  private hitComb(event: PointerEvent): DragKind {
    if (!this.bounds) {
      return 'none';
    }
    const rect = this.options.canvas.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    const { cx, cz, angle, length } = this.pose;
    const dx = Math.cos(angle);
    const dz = Math.sin(angle);
    const half = length / 2;
    const y = this.heightY;

    const tail = this.worldToScreen(new Vector3(cx - dx * half, y, cz - dz * half), rect);
    const head = this.worldToScreen(new Vector3(cx + dx * half, y, cz + dz * half), rect);
    if (!tail || !head) {
      return 'none';
    }
    if (Math.hypot(px - tail.x, py - tail.y) < ENDPOINT_RADIUS) {
      return 'tail';
    }
    if (Math.hypot(px - head.x, py - head.y) < ENDPOINT_RADIUS) {
      return 'head';
    }
    if (distToSegment(px, py, tail.x, tail.y, head.x, head.y) < BODY_RADIUS) {
      return 'move';
    }
    // Teeth rise above the spine on screen from a 3/4 view; sample their tops.
    const toothLen = this.toothExtent();
    for (let i = 0; i < TOOTH_COUNT; i += TOOTH_COUNT / HIT_SAMPLES) {
      const t = i / (TOOTH_COUNT - 1);
      const level = this.toothLevels[i];
      const top = this.worldToScreen(
        new Vector3(cx + dx * (t - 0.5) * length, y + level * toothLen, cz + dz * (t - 0.5) * length),
        rect,
      );
      if (top && Math.hypot(px - top.x, py - top.y) < TOOTH_RADIUS) {
        return 'move';
      }
    }
    return 'none';
  }

  private onDown(event: PointerEvent): void {
    if (!this.armed || this.drag !== 'none') {
      return;
    }
    if (event.target !== this.options.canvas || (event.button !== 0 && event.button !== 2)) {
      return;
    }
    const hit = this.hitComb(event);
    // Shift+left anywhere on the stage swings the comb around its centre — a
    // fallback for quick reorientation. Otherwise a miss belongs to the camera.
    if (hit === 'none' && !(event.button === 0 && event.shiftKey)) {
      return;
    }
    event.preventDefault();
    // Any grab hands control back to the performer.
    this.auto = 'off';
    if (!this.pointerToWorld(event, this.hit)) {
      return;
    }
    // Pause the orbit controls for this gesture only.
    this.options.controls.enabled = false;
    try {
      this.options.canvas.setPointerCapture(event.pointerId);
    } catch {
      /* pointer not capturable — the drag still works off canvas moves */
    }
    this.pointerId = event.pointerId;
    if (hit === 'tail' || hit === 'head') {
      this.drag = hit;
      const { cx, cz, angle, length } = this.pose;
      const dx = Math.cos(angle);
      const dz = Math.sin(angle);
      const half = length / 2;
      // The opposite endpoint stays put while this one follows the pointer.
      this.anchor.set(
        hit === 'head' ? cx - dx * half : cx + dx * half,
        this.heightY,
        hit === 'head' ? cz - dz * half : cz + dz * half,
      );
      return;
    }
    this.drag = event.button === 2 || event.shiftKey ? 'rotate' : 'move';
    if (this.drag === 'rotate') {
      const a0 = Math.atan2(this.hit.z - this.pose.cz, this.hit.x - this.pose.cx);
      this.grabAngle = this.pose.angle - a0;
    } else {
      this.grabOffset.set(this.pose.cx - this.hit.x, 0, this.pose.cz - this.hit.z);
    }
  }

  private onMove(event: PointerEvent): void {
    if (this.drag === 'none' || event.pointerId !== this.pointerId) {
      return;
    }
    if (!this.pointerToWorld(event, this.hit)) {
      return;
    }
    if (this.drag === 'rotate') {
      // Swing: the comb angle follows the pointer's angle around the centre,
      // offset from the grab — view-independent and direct.
      const a = Math.atan2(this.hit.z - this.pose.cz, this.hit.x - this.pose.cx);
      this.pose.angle = a + this.grabAngle;
    } else if (this.drag === 'tail' || this.drag === 'head') {
      this.dragEndpoint(this.hit);
    } else {
      this.pose.cx = this.hit.x + this.grabOffset.x;
      this.pose.cz = this.hit.z + this.grabOffset.z;
      this.clampCenter();
    }
    this.emit();
  }

  /**
   * Endpoint drag: the grabbed endpoint follows the pointer, the anchored one
   * stays fixed — angle and length both come from the two endpoints, whose
   * midpoint is always the new centre.
   */
  private dragEndpoint(moved: Vector3): void {
    const limits = this.lengthLimits();
    this.clampPoint(moved);
    const vx = moved.x - this.anchor.x;
    const vz = moved.z - this.anchor.z;
    const dist = Math.hypot(vx, vz);
    if (dist < 1e-6) {
      return; // degenerate: endpoint on top of the anchor — keep the last pose
    }
    const len = MathUtils.clamp(dist, limits.min, limits.max);
    const ux = vx / dist;
    const uz = vz / dist;
    // The (length-clamped) endpoint sits at anchor + u·len; centre = midpoint.
    this.pose.cx = this.anchor.x + ux * len * 0.5;
    this.pose.cz = this.anchor.z + uz * len * 0.5;
    this.pose.length = len;
    // Body direction points tail→head: toward the moved end for head drags,
    // toward the anchor for tail drags.
    const s = this.drag === 'head' ? 1 : -1;
    this.pose.angle = Math.atan2(uz * s, ux * s);
  }

  private onUp(event: PointerEvent): void {
    if (event.pointerId !== this.pointerId) {
      return;
    }
    this.drag = 'none';
    this.pointerId = null;
    this.options.controls.enabled = true;
  }

  private onWheel(event: WheelEvent): void {
    // Shift+wheel resizes the comb; plain wheel stays with OrbitControls zoom.
    if (!this.armed || !event.shiftKey || event.target !== this.options.canvas || !this.bounds) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const limits = this.lengthLimits();
    const factor = Math.exp(-event.deltaY * 0.001);
    this.pose.length = MathUtils.clamp(this.pose.length * factor, limits.min, limits.max);
    this.emit();
  }

  /** Keeps the centre reachable: within the bbox padded by the comb's own length. */
  private clampCenter(): void {
    if (!this.bounds) {
      return;
    }
    const pad = this.pose.length;
    this.pose.cx = MathUtils.clamp(this.pose.cx, this.bounds.min.x - pad, this.bounds.max.x + pad);
    this.pose.cz = MathUtils.clamp(this.pose.cz, this.bounds.min.z - pad, this.bounds.max.z + pad);
  }

  /** Keeps a dragged endpoint within the bbox padded by one extent. */
  private clampPoint(p: Vector3): void {
    if (!this.bounds) {
      return;
    }
    const pad = this.extent();
    p.x = MathUtils.clamp(p.x, this.bounds.min.x - pad, this.bounds.max.x + pad);
    p.z = MathUtils.clamp(p.z, this.bounds.min.z - pad, this.bounds.max.z + pad);
  }
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const abx = bx - ax;
  const aby = by - ay;
  const len2 = abx * abx + aby * aby;
  const t = len2 > 0 ? MathUtils.clamp(((px - ax) * abx + (py - ay) * aby) / len2, 0, 1) : 0;
  return Math.hypot(px - (ax + abx * t), py - (ay + aby * t));
}
