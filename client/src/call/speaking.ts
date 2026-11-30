//! Speaking-highlight hysteresis. Levels arrive at 10 Hz; a bare
//! threshold makes the outline chatter on ordinary speech and background
//! noise. Cross a higher threshold to light, a lower one to clear, and
//! hold briefly after the last loud sample to cover inter-word gaps.

export class SpeakingPulse {
  private active = false;
  private holdUntil = 0;

  update(level: number, now: number): boolean {
    if (level > 24) {
      this.active = true;
      this.holdUntil = now + 300;
    } else if (this.active && level < 16 && now >= this.holdUntil) {
      this.active = false;
    }
    return this.active;
  }

  reset(): void {
    this.active = false;
    this.holdUntil = 0;
  }
}
