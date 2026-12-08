import { describe, expect, it } from "vitest";

import { clampZoom, MAX_ZOOM, MIN_ZOOM, zoomFromDelta, zoomStep } from "./zoom";

describe("clampZoom", () => {
  it("keeps in-range values", () => {
    expect(clampZoom(1)).toBe(1);
    expect(clampZoom(2.5)).toBe(2.5);
  });

  it("clamps to the zoom range", () => {
    expect(clampZoom(0.1)).toBe(MIN_ZOOM);
    expect(clampZoom(5)).toBe(MAX_ZOOM);
  });
});

describe("zoomFromDelta", () => {
  it("maps one classic notch (~100 px) to ≈ the old 1.1× step", () => {
    expect(zoomFromDelta(1, 100)).toBeCloseTo(1 / 1.1, 5);
    expect(zoomFromDelta(1, -100)).toBeCloseTo(1.1, 5);
  });

  it("follows the delta: small trackpad deltas zoom finely", () => {
    // ~1 px of trackpad scroll is far less than one notch.
    const step = zoomFromDelta(1, 1);
    expect(step).toBeLessThan(1);
    expect(step).toBeGreaterThan(0.999);
  });

  it("zooms in for negative deltas (scroll up), out for positive (scroll down)", () => {
    expect(zoomFromDelta(1, -10)).toBeGreaterThan(1);
    expect(zoomFromDelta(1, 10)).toBeLessThan(1);
  });

  it("round-trips: equal deltas in both directions return to the start", () => {
    expect(zoomFromDelta(zoomFromDelta(1.5, 123), -123)).toBeCloseTo(1.5, 10);
  });

  it("clamps to the zoom range", () => {
    expect(zoomFromDelta(MAX_ZOOM, -10000)).toBe(MAX_ZOOM);
    expect(zoomFromDelta(MIN_ZOOM, 10000)).toBe(MIN_ZOOM);
  });
});

describe("zoomStep", () => {
  it("is a no-op at the target", () => {
    expect(zoomStep(1, 1, 16)).toBe(1);
    expect(zoomStep(1, 1.0001, 16)).toBe(1.0001);
  });

  it("moves toward the target, monotonically, without overshooting", () => {
    let cur = 0.5;
    for (let i = 0; i < 300; i++) {
      const next = zoomStep(cur, 2, 16);
      expect(next).toBeGreaterThanOrEqual(cur);
      expect(next).toBeLessThanOrEqual(2);
      cur = next;
    }
    // settles exactly on the target (snap)
    expect(cur).toBe(2);
  });

  it("snaps to the target after enough frames from either direction", () => {
    let cur = MAX_ZOOM;
    for (let i = 0; i < 600; i++) cur = zoomStep(cur, MIN_ZOOM, 16);
    expect(cur).toBe(MIN_ZOOM);
  });

  it("clamps an out-of-range target", () => {
    expect(zoomStep(1, 99, 16)).toBeLessThanOrEqual(MAX_ZOOM);
    expect(zoomStep(1, 0, 16)).toBeGreaterThanOrEqual(MIN_ZOOM);
  });

  it("is frame-rate independent (coarse steps land near fine steps)", () => {
    // 1 s of 16 ms steps vs 1 s of 250 ms steps: both close, same direction.
    let fine = 0.5;
    let coarse = 0.5;
    for (let i = 0; i < 60; i++) fine = zoomStep(fine, 3, 16.6);
    for (let i = 0; i < 4; i++) coarse = zoomStep(coarse, 3, 250);
    expect(Math.abs(fine - coarse)).toBeLessThan(0.05);
  });
});
