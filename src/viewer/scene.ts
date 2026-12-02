import {
  ACESFilmicToneMapping,
  LineBasicMaterial,
  Box3,
  DirectionalLight,
  GridHelper,
  Group,
  HemisphereLight,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  Sphere,
  Vector3,
  WebGLRenderer,
  type Object3D,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

export type ViewerMode = 'model' | 'record';

/**
 * Camera basis for a look direction.
 *
 * `right` must be cross(forward, up), not cross(up, forward): the latter is the
 * *negative* of the screen-right axis, which mirrors horizontal framing offsets
 * and pushes the subject off-centre.
 */
function cameraRight(direction: Vector3, up: Vector3): Vector3 {
  return new Vector3().crossVectors(direction, up).normalize();
}

function upVectorFor(direction: Vector3): Vector3 {
  const worldUp = Math.abs(direction.y) > 0.999 ? new Vector3(0, 0, 1) : new Vector3(0, 1, 0);
  const right = new Vector3().crossVectors(worldUp, direction).normalize();
  return new Vector3().crossVectors(direction, right).normalize();
}

/**
 * Offset along the camera's up axis that centres the *projected* bounds.
 *
 * A flat plate seen at an angle projects asymmetrically around its own centre,
 * so aiming at the centre leaves a large empty band on one side. Returns a
 * world-space offset to apply to the pivot.
 */
function projectedCenterOffset(
  box: Box3,
  pivot: Vector3,
  direction: Vector3,
  distance: number,
  fovDeg: number,
  aspect: number,
): { x: number; y: number } {
  const forward = direction.clone().normalize();
  const up = upVectorFor(forward);
  const right = cameraRight(forward, up);
  const tanV = Math.tan((fovDeg * Math.PI) / 360);
  const tanH = tanV * Math.max(0.2, aspect);
  const eye = pivot.clone().addScaledVector(forward, distance);

  let minY = Infinity;
  let maxY = -Infinity;
  let minX = Infinity;
  let maxX = -Infinity;
  const rel = new Vector3();
  for (let i = 0; i < 8; i++) {
    rel.set(
      (i & 1 ? box.max.x : box.min.x) - eye.x,
      (i & 2 ? box.max.y : box.min.y) - eye.y,
      (i & 4 ? box.max.z : box.min.z) - eye.z,
    );
    const depth = -rel.dot(forward);
    if (depth <= 1e-6) {
      continue;
    }
    const ndcY = rel.dot(up) / (depth * tanV);
    const ndcX = rel.dot(right) / (depth * tanH);
    if (ndcY < minY) minY = ndcY;
    if (ndcY > maxY) maxY = ndcY;
    if (ndcX < minX) minX = ndcX;
    if (ndcX > maxX) maxX = ndcX;
  }
  if (!Number.isFinite(minY) || !Number.isFinite(maxY)) {
    return { x: 0, y: 0 };
  }
  // Shifting the pivot by +up moves the subject *down* in frame; a subject
  // sitting low (negative midpoint) therefore needs a negative shift.
  return {
    x: ((minX + maxX) / 2) * tanH * distance,
    y: ((minY + maxY) / 2) * tanV * distance,
  };
}

/**
 * Near/far planes that contain a subject framed at `distance`.
 *
 * The clip planes have to move with the framing, not stay at their
 * construction-time values: models arrive in real metres — a 3 km city, a
 * 190 km basin — and a fixed `far = 500` puts every one of them outside the
 * frustum. The symptom is nasty because it is partial: the model group is also
 * the one that gets re-shown when the comb takes the canvas, so the model
 * vanishes exactly when comb mode is armed, while the record landscape (whose
 * own scale is ~10 units) still frames fine.
 *
 * `far` keeps 50% headroom past the subject so orbiting away from the fit does
 * not clip it, and `near` follows proportionally so depth precision stays
 * usable across five orders of magnitude.
 */
export function clipPlanesFor(distance: number, radius: number): { near: number; far: number } {
  const d = Number.isFinite(distance) && distance > 0 ? distance : 1;
  const r = Number.isFinite(radius) && radius > 0 ? radius : d * 0.1;
  return { near: d * 1e-4, far: d * 1.5 + r * 2 };
}

/**
 * Distance at which every bbox corner fits the viewport for a camera looking
 * at `center` from `direction`. Uses the corner extents rather than the
 * bounding sphere so a flat model is not left floating in empty space.
 */
export function fitDistance(
  box: Box3,
  center: Vector3,
  direction: Vector3,
  fovDeg: number,
  aspect: number,
  padding = 1.04,
): number {
  const vFov = (fovDeg * Math.PI) / 180;
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * Math.max(0.2, aspect));
  const tanV = Math.tan(vFov / 2);
  const tanH = Math.tan(hFov / 2);

  const forward = direction.clone().normalize();
  const up = upVectorFor(forward);
  const right = cameraRight(forward, up);

  const corner = new Vector3();
  let distance = 0;
  for (let i = 0; i < 8; i++) {
    corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
    corner.sub(center);
    const x = Math.abs(corner.dot(right));
    const y = Math.abs(corner.dot(up));
    // `z` > 0 means the corner sits on the camera side of the centre, so its
    // depth from the eye is (d - z): near corners are the binding constraint.
    const z = corner.dot(forward);
    distance = Math.max(distance, Math.abs(x) / tanH + z, Math.abs(y) / tanV + z);
  }
  return Math.max(distance, 1e-3) * padding;
}

export interface FitOptions {
  /** Direction the camera looks from, in world space. Defaults to a 3/4 view. */
  direction?: Vector3;
  /** Extra breathing room around the bounds. */
  padding?: number;
  /** Smoothly glide instead of snapping. */
  animate?: boolean;
}

const VIEW_DIR = new Vector3(0.42, 0.5, 0.76).normalize();
const RECORD_DIR = new Vector3(-0.26, 0.62, 0.78).normalize();

/**
 * Single renderer, single camera, two mutually exclusive content groups.
 * Keeping one scene means lighting/tonemapping stay identical between the
 * model view and the record landscape.
 */
export class Viewer {
  readonly renderer: WebGLRenderer;
  readonly scene = new Scene();
  readonly camera: PerspectiveCamera;
  readonly controls: OrbitControls;
  readonly modelGroup = new Group();
  readonly recordGroup = new Group();
  private readonly grid: GridHelper;
  private readonly container: HTMLElement;
  private readonly resizeObserver: ResizeObserver;
  private animation = 0;
  private targetCamera = { position: new Vector3(), target: new Vector3() };
  private animating = false;
  private mode: ViewerMode = 'model';
  private onFrame: Array<(dt: number) => void> = [];
  private lastTime = 0;

  constructor(canvas: HTMLCanvasElement, container: HTMLElement) {
    this.container = container;
    this.renderer = new WebGLRenderer({
      canvas,
      antialias: true,
      // Transparent clear: the stage's CSS gradient shows through as the
      // backdrop, so the viewport has depth instead of flat black.
      alpha: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.setClearAlpha(0);
    this.scene.add(this.modelGroup, this.recordGroup);

    this.camera = new PerspectiveCamera(42, 1, 0.01, 500);
    this.camera.position.set(5, 4, 6);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.rotateSpeed = 0.72;
    this.controls.zoomSpeed = 0.85;
    this.controls.panSpeed = 0.6;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.minDistance = 0.2;
    this.controls.maxDistance = 120;

    const hemi = new HemisphereLight(0xbdd6ea, 0x090e14, 0.7);
    this.scene.add(hemi);
    const key = new DirectionalLight(0xfffaf2, 1.35);
    key.position.set(5, 8, 6);
    this.scene.add(key);
    // Front fill, aligned with the default camera azimuth: without it the face
    // turned toward the viewer falls into near-black against the dark stage.
    const fill = new DirectionalLight(0xa8c4da, 0.35);
    fill.position.set(3.2, 1.9, 5.6);
    this.scene.add(fill);
    const bounce = new DirectionalLight(0x7fa2bd, 0.18);
    bounce.position.set(-4.5, 0.8, 2);
    this.scene.add(bounce);
    // Gentle cyan rim for edge separation. Saturated and strong, it turns the
    // large flat plinth into a glowing surface that competes with the subject.
    const rim = new DirectionalLight(0x63c8e6, 0.9);
    rim.position.set(-5.5, 4.5, -7);
    this.scene.add(rim);

    // Image-based lighting keeps imported PBR materials from looking flat.
    const pmrem = new PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.1;
    pmrem.dispose();

    const grid = new GridHelper(1, 40, 0x1c313c, 0x121c25);
    (grid.material as LineBasicMaterial).transparent = true;
    // Very low opacity: at this size the grid covers the whole viewport and any
    // stronger line reads as wallpaper texture over the subject.
    (grid.material as LineBasicMaterial).opacity = 0.1;
    this.grid = grid;
    this.grid.visible = false;
    this.scene.add(this.grid);

    this.recordGroup.visible = false;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();

    this.lastTime = performance.now();
    const loop = (now: number) => {
      const dt = Math.min(0.1, (now - this.lastTime) / 1000);
      this.lastTime = now;
      this.animation = requestAnimationFrame(loop);
      this.controls.update();
      if (this.animating) {
        this.stepCameraAnimation(dt);
      }
      for (const cb of this.onFrame) {
        cb(dt);
      }
      this.renderer.render(this.scene, this.camera);
    };
    this.animation = requestAnimationFrame(loop);
  }

  onBeforeFrame(cb: (dt: number) => void): void {
    this.onFrame.push(cb);
  }

  get currentMode(): ViewerMode {
    return this.mode;
  }

  setMode(mode: ViewerMode): void {
    this.mode = mode;
    this.modelGroup.visible = mode === 'model';
    this.recordGroup.visible = mode === 'record';
    this.grid.visible = mode === 'model';
  }


  private resize(): void {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (width === 0 || height === 0) {
      return;
    }
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  /** Frames `object` (or explicit bounds) with the given view direction. */
  fit(object: Object3D | Box3, options: FitOptions = {}): void {
    const box = object instanceof Box3 ? object.clone() : new Box3().setFromObject(object);
    if (box.isEmpty()) {
      return;
    }
    const sphere = box.getBoundingSphere(new Sphere());
    const radius = Math.max(sphere.radius, 1e-3);
    const direction = (options.direction ?? (this.mode === 'record' ? RECORD_DIR : VIEW_DIR)).clone().normalize();
    const padding = options.padding ?? 1.06;
    const distance = fitDistance(box, sphere.center, direction, this.camera.fov, this.camera.aspect, padding);

    // Two passes: shifting the pivot moves the eye, which changes the very
    // projection the offset was derived from. One pass leaves a visible drift.
    const pivot = sphere.center.clone();
    const up = upVectorFor(direction);
    const right = cameraRight(direction, up);
    for (let pass = 0; pass < 2; pass++) {
      const shift = projectedCenterOffset(
        box, pivot, direction, distance, this.camera.fov, this.camera.aspect,
      );
      pivot.addScaledVector(up, shift.y);
      pivot.addScaledVector(right, shift.x);
    }

    this.targetCamera.target.copy(pivot);
    this.targetCamera.position.copy(pivot).addScaledVector(direction, distance);

    // The clip planes must follow the subject. Without this a model in real
    // metres (a 3 km city, a 190 km basin) sits entirely beyond the fixed
    // far plane and renders as an empty stage.
    const planes = clipPlanesFor(distance, radius);
    this.camera.near = planes.near;
    this.camera.far = planes.far;
    this.camera.updateProjectionMatrix();

    this.controls.minDistance = radius * 0.35;
    this.controls.maxDistance = distance * 6;

    // Studio floor: just larger than the footprint. A grid sized to the
    // bounding sphere reaches past the frame and its edge reads as a stray
    // diagonal horizon across the viewport.
    // The grid must extend past the frame at this camera distance, otherwise
    // its own edge cuts a stray diagonal across the viewport.
    const footprint = Math.max(
      Math.max(box.max.x - box.min.x, box.max.z - box.min.z) * 4,
      distance * 8,
    );
    this.grid.scale.setScalar(footprint);
    this.grid.position.y = box.min.y - radius * 0.004;

    if (options.animate === false) {
      this.camera.position.copy(this.targetCamera.position);
      this.controls.target.copy(this.targetCamera.target);
      this.controls.update();
      this.animating = false;
    } else {
      this.animating = true;
    }
  }

  private stepCameraAnimation(dt: number): void {
    const k = 1 - Math.exp(-dt * 9);
    this.camera.position.lerp(this.targetCamera.position, k);
    this.controls.target.lerp(this.targetCamera.target, k);
    if (
      this.camera.position.distanceTo(this.targetCamera.position) < 1e-3 &&
      this.controls.target.distanceTo(this.targetCamera.target) < 1e-3
    ) {
      this.camera.position.copy(this.targetCamera.position);
      this.controls.target.copy(this.targetCamera.target);
      this.animating = false;
    }
  }

  dispose(): void {
    cancelAnimationFrame(this.animation);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    this.renderer.dispose();
  }
}
