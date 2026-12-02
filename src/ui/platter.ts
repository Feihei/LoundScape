import { ScratchGesture } from './scratch-gesture.ts';

export interface PlatterHooks {
  /** Pointer went down on the stage; the transport should arm from `position`. */
  onGrab: () => void;
  /** Smoothed velocity target, 1× units. */
  onVelocity: (velocity: number) => void;
  /** Pointer released; `keep` leaves the last velocity running. */
  onRelease: (keep: boolean) => void;
}

export interface PlatterOptions {
  canvas: HTMLCanvasElement;
  /** Gets `data-scratch` while perform mode is armed, for the cursor affordance. */
  stage: HTMLElement;
  /** Record length at 1×, for the drag→velocity mapping. */
  durationS: () => number;
  /** Whether a release should keep the platter spinning. */
  keepRunning: () => boolean;
  hooks: PlatterHooks;
}

/**
 * Perform-mode pointer input over the 3D stage.
 *
 * Horizontal drag is the platter: one stage width per traversal, so a full
 * sweep in `durationS` seconds is 1×. Orbit rotation is disabled while armed,
 * because a single left-drag cannot mean both "look around" and "scratch"
 * without one of them feeling broken.
 *
 * No readout here: the record landscape already draws the playhead plane and
 * the current-column ribbon, and the Transport panel prints p/v. A second
 * needle over the stage would only duplicate them — and, at the bottom right,
 * collide with the spectrogram inset.
 */
export class Platter {
  private readonly options: PlatterOptions;
  private gesture: ScratchGesture | null = null;
  private armed = false;
  private dragging = false;
  private pointerId: number | null = null;
  private velocity = 0;

  constructor(options: PlatterOptions) {
    this.options = options;
    const canvas = options.canvas;

    canvas.addEventListener('pointerdown', (event) => {
      if (!this.armed || event.button !== 0) {
        return;
      }
      event.preventDefault();
      this.pointerId = event.pointerId;
      // Capture keeps the scratch alive when the pointer leaves the canvas.
      // It throws for a pointer the browser no longer considers active (a
      // synthetic event, or a pointer already released); the drag still works
      // off the canvas's own move events, so a failure must not abort arming.
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch {
        /* pointer not capturable — fall back to plain move events */
      }
      this.dragging = true;

      this.gesture = new ScratchGesture({ durationS: Math.max(0.1, options.durationS()) });
      this.gesture.down(this.normX(event), event.timeStamp);
      this.velocity = 0;
      options.hooks.onGrab();
    });

    canvas.addEventListener('pointermove', (event) => {
      if (!this.dragging || !this.gesture || event.pointerId !== this.pointerId) {
        return;
      }
      this.velocity = this.gesture.move(this.normX(event), event.timeStamp);
      options.hooks.onVelocity(this.velocity);
    });

    const release = (event: PointerEvent) => {
      if (!this.dragging || event.pointerId !== this.pointerId) {
        return;
      }
      this.dragging = false;
      this.pointerId = null;
      try {
        if (canvas.hasPointerCapture(event.pointerId)) {
          canvas.releasePointerCapture(event.pointerId);
        }
      } catch {
        /* capture already gone */
      }
      const keep = options.keepRunning();
      this.velocity = this.gesture?.up(keep) ?? 0;
      this.gesture = null;
      options.hooks.onRelease(keep);
    };
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
  }

  get isDragging(): boolean {
    return this.dragging;
  }

  get currentVelocity(): number {
    return this.velocity;
  }

  setArmed(armed: boolean): void {
    this.armed = armed;
    if (armed) {
      this.options.stage.dataset.scratch = 'true';
    } else {
      delete this.options.stage.dataset.scratch;
      this.velocity = 0;
    }
  }

  private normX(event: PointerEvent): number {
    const rect = this.options.canvas.getBoundingClientRect();
    return rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0;
  }
}
