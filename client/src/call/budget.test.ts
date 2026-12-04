// Participant-adaptive uplink budget (call/budget.ts): the tier table.
import { describe, expect, it } from "vitest";
import { LARGE_CALL_AT, videoBudget } from "./budget";

// The screen is 1920×1080@30 (media.ts) — a real-resolution rendition,
// not tile-sized: it needs a real pixel budget or text renders blocky.
const BASELINE = { frameRate: 20, camera: 500_000, screen: 3_000_000 };
const LARGE = { frameRate: 15, camera: 400_000, screen: 2_000_000 };

describe("videoBudget", () => {
  it("keeps the baseline at 5 or fewer participants", () => {
    expect(videoBudget(1)).toEqual(BASELINE);
    expect(videoBudget(5)).toEqual(BASELINE);
  });

  it("drops fps and bitrate from the large tier", () => {
    expect(videoBudget(LARGE_CALL_AT)).toEqual(LARGE);
    expect(videoBudget(10)).toEqual(LARGE);
  });

  it("bounds a full call's per-sender egress under ~2.5 Mbps", () => {
    const full = videoBudget(10);
    expect(full.camera + full.screen).toBeLessThanOrEqual(2_500_000);
    const small = videoBudget(5);
    expect(small.camera + small.screen).toBeGreaterThan(
      full.camera + full.screen,
    );
  });
});
