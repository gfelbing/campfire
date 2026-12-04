//! Local media capture (docs/arch/protocol.md).
//!
//! Capture is only requested when the user explicitly joins a call (or the
//! tab refreshes mid-call and the call survived) — the mic prompt never
//! appears on page load. There is no ICE/TURN: media transits the MoQ SFU
//! over the same QUIC connection as the rest of the app (docs/arch/moq-sfu.md).
//!
//! Device selection + audio processing preferences (the topbar's camera/mic
//! dropdowns) persist in localStorage and ride the constraints here.

/** Persisted media preferences (the topbar dropdowns' selections). */
export interface MediaPrefs {
  /** Chosen camera `deviceId`, or `undefined` for the OS default. */
  cameraId?: string;
  /** Chosen microphone `deviceId`, or `undefined` for the OS default. */
  micId?: string;
}

const STORAGE_KEY = "campfire.media";

/** Load the persisted preferences, tolerating garbage (private mode,
 *  schema drift): anything unreadable falls back to defaults. */
export function loadMediaPrefs(): MediaPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const p = JSON.parse(raw) as Partial<MediaPrefs>;
    return {
      cameraId: typeof p.cameraId === "string" ? p.cameraId : undefined,
      micId: typeof p.micId === "string" ? p.micId : undefined,
    };
  } catch {
    return {};
  }
}

export function saveMediaPrefs(prefs: MediaPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // private mode etc.: the preference just does not persist
  }
}

/**
 * Acquire local mic + camera honoring `prefs` (device ids ride as
 * `ideal` constraints: a vanished device falls back to the OS default
 * instead of failing the join — the manager clears the stale id by
 * comparing the acquired track's actual device id). Audio always on
 * while in a call; video capped at 800x600 (issues.md #3) so the SFU
 * uplink stays within budget.
 */
export async function getLocalMedia(prefs: MediaPrefs): Promise<MediaStream> {
  // Audio processing is the browser's stock APM (`echoCancellation`,
  // `noiseSuppression`, `autoGainControl` all ride their defaults).
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      autoGainControl: true,
      ...(prefs.micId ? { deviceId: { ideal: prefs.micId } } : {}),
    },
    video: {
      width: { ideal: 800, max: 800 },
      height: { ideal: 600, max: 600 },
      frameRate: { ideal: 30, max: 30 },
      ...(prefs.cameraId ? { deviceId: { ideal: prefs.cameraId } } : {}),
    },
  });
  // Some cameras deliver 1280x720 despite the gUM `max` (the constraint is
  // advisory when the device can't comply). Re-apply it on the live track:
  // if the camera still refuses, the encoder's 480x360 pixel budget is the
  // last resort (a 16:9 frame then lands just under 800 wide, e.g. 912x512
  // from 1280x720).
  const video = stream.getVideoTracks()[0];
  if (video) {
    try {
      await video.applyConstraints({
        width: { max: 800 },
        height: { max: 600 },
        frameRate: { max: 30 },
      });
    } catch (e) {
      console.warn("video resolution cap rejected:", e);
    }
  }
  return stream;
}

/** Acquire the user's screen (or window/tab) for screen sharing (README
 *  roadmap "UI redesign"): the video track rides the uplink's `s`
 *  rendition. Capped at 1920 wide / 30 fps: the encoder's pixel budget
 *  (moq.ts `startScreen`) is what scales with pixels × fps, and an
 *  uncapped 4K capture is the main cost (and a known freeze trigger).
 *  1920 keeps the full-screen view (90vw) within ~1.2× upscale on a
 *  1440p display, where text stays readable — 1280 looked soft there.
 *  No height cap: the screen's aspect is unknown, and 1920 wide at a
 *  16:10 display is only 1200 tall. */
export async function getScreenMedia(): Promise<MediaStream> {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { width: { ideal: 1920, max: 1920 }, frameRate: { ideal: 30, max: 30 } },
    audio: false,
  });
  // Same advisory-constraint fallback as the camera (getLocalMedia): if
  // the browser ignored the picker's caps, re-apply them on the track.
  const video = stream.getVideoTracks()[0];
  if (video) {
    try {
      await video.applyConstraints({
        width: { max: 1920 },
        frameRate: { max: 30 },
      });
    } catch (e) {
      console.warn("screen resolution cap rejected:", e);
    }
  }
  return stream;
}
