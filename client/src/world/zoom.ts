// Zoom smoothing for the world camera (render.ts): wheel input sets a
// target scale, the game loop eases the actual scale toward it so zooming
// in/out is a smooth transition instead of discrete 1.1× steps.

/** Zoom range (render.ts wheel handler + camera). */
export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 3;
/** Approach speed: the scale covers (1 - e^-K) of the gap per second. */
const K = 12;
/** Snap threshold: within this of the target, land on it exactly. */
const EPS = 0.001;

/** Clamp a scale into the zoom range. */
export function clampZoom(z: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

/** One smoothing step toward `target` for `dtMs` milliseconds: exponential
 *  approach (frame-rate independent), snapping exactly onto the target once
 *  close enough so the loop can stop dirtying the scene. */
export function zoomStep(current: number, target: number, dtMs: number): number {
  const t = clampZoom(target);
  if (Math.abs(t - current) <= EPS) return t;
  const f = 1 - Math.exp((-K * Math.max(dtMs, 0)) / 1000);
  const next = current + (t - current) * f;
  return Math.abs(t - next) <= EPS ? t : next;
}
