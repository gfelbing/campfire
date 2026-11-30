import { describe, expect, it } from "vitest";
import { SpeakingPulse } from "./speaking";

describe("SpeakingPulse", () => {
  it("uses separate on/off thresholds instead of chattering at the edge", () => {
    const pulse = new SpeakingPulse();
    expect(pulse.update(24, 0)).toBe(false);
    expect(pulse.update(25, 100)).toBe(true);
    expect(pulse.update(20, 200)).toBe(true);
    expect(pulse.update(15, 500)).toBe(false);
    expect(pulse.update(20, 600)).toBe(false);
  });

  it("holds through short quiet gaps", () => {
    const pulse = new SpeakingPulse();
    expect(pulse.update(40, 1_000)).toBe(true);
    expect(pulse.update(0, 1_200)).toBe(true);
    expect(pulse.update(0, 1_299)).toBe(true);
    expect(pulse.update(0, 1_300)).toBe(false);
  });

  it("extends the hold when speech resumes", () => {
    const pulse = new SpeakingPulse();
    pulse.update(40, 1_000);
    pulse.update(40, 1_250);
    expect(pulse.update(0, 1_400)).toBe(true);
    expect(pulse.update(0, 1_550)).toBe(false);
  });

  it("resets immediately when media is released", () => {
    const pulse = new SpeakingPulse();
    pulse.update(40, 1_000);
    pulse.reset();
    expect(pulse.update(0, 1_001)).toBe(false);
  });
});
