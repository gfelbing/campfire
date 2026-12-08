// Zoom smoothing for the world camera (render.ts): wheel input sets a
// target scale, the game loop eases the actual scale toward it so zooming
// in/out is a smooth transition instead of discrete 1.1× steps.

/** Zoom range (render.ts wheel handler + camera). */
export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 3;
/** Approach speed: the scale covers (1 - e^-K) of the gap per second.
 *  9 (issues #2): the old 12 converged too fast to feel smooth next to
 *  workadventu.re — slower easing leaves room to see intermediate scales. */
const K = 9;
/** Snap threshold: within this of the target, land on it exactly. */
const EPS = 0.001;
/** Wheel sensitivity (issues #2): one classic notch (~100 px of scroll
 *  delta) maps to ≈ the old fixed 1.1× step. */
const WHEEL_ZOOM_PER_PX = Math.log(1.1) / 100;

/** Clamp a scale into the zoom range. */
export function clampZoom(z: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

/** Apply a wheel scroll delta (pixels, down = positive) to a target
 *  scale (issues #2): the multiplier follows the delta, so trackpad
 *  micro-scrolls zoom in fine increments and fast flicks travel the
 *  range instead of jumping 1.1× per event — intermediate scales
 *  become reachable. */
export function zoomFromDelta(current: number, deltaYPx: number): number {
  return clampZoom(current * Math.exp(-deltaYPx * WHEEL_ZOOM_PER_PX));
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
