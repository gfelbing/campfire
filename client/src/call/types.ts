//! Shared MoQ call types (client/src/call/moq.ts owns the session; the
//! downlink pipeline lives in downlink.ts). Pure types and the e2e window
//! hook declarations (C14: the hook fields only exist in the `build:e2e`
//! client) — no behavior.

import * as Net from "@moq/net";

/** The connected `@moq/net` session (both call and downlink sides hold
 *  one reference to it). */
export type MoqSession = Awaited<ReturnType<typeof Net.Connection.connect>>;

/** Options for one call session (the video session; the audio session
 *  has its own, `AudioCallOpts`). */
export interface MoqCallOpts {
  /** Full `/moq/{ticket}` URL. */
  url: string;
  /** Our broadcast path: `call/<room>/<user-id>.hang`. */
  name: string;
  /** Room name (downlink paths `call/<room>/<peer-id>.hang`). */
  room: string;
  /** The local media to publish (the manager's `localStream`; the video
   *  session uses its video track — the audio track rides the audio
   *  session, audio.ts). */
  stream: MediaStream;
  /** Call roster size at start (us included): the uplink budget tier is
   *  chosen from it at encoder build time (P1.3, budget.ts). */
  participants?: number;
  /** Log lines for the call UI. */
  onLog: (text: string) => void;
  /** A participant's downlink changed state (the manager re-pushes the
   *  roster so the UI tile flips "subscribing…" → "live"). */
  onDownlinkChange?: (id: string, status: DownlinkStatus) => void;
  /** The MoQ session closed unexpectedly (network drop, server close).
   *  Not called for a clean `stop()` — the manager uses it to request a
   *  fresh ticket and restart the media session mid-call. */
  onEnded?: () => void;
}

/** Options for the audio session (audio.ts) — the participant's
 *  dedicated audio connection (docs/dev/latency-optimization.md §11). */
export interface AudioCallOpts {
  /** Full `/moq/{ticket}` URL (its own ticket: one session per ticket).
   */
  url: string;
  /** Our audio hang path: `call/<room>/<user-id>.a.hang`. */
  name: string;
  /** Room name (downlink paths `call/<room>/<peer-id>.a.hang`). */
  room: string;
  /** The local media (the manager's `localStream`; the audio track is
   *  published on the session's own hang). */
  stream: MediaStream;
  /** Log lines for the call UI. */
  onLog: (text: string) => void;
  /** A participant's audio level (0-255 average of the frequency bins,
   *  10 Hz; the call UI's "speaking" pulse). */
  onLevel?: (id: string, level: number) => void;
  /** A participant's audio downlink changed state (the manager re-pushes
   *  the roster so the UI tile flips "subscribing…" → "live"). */
  onDownlinkChange?: (id: string, status: DownlinkStatus) => void;
  /** The audio session closed unexpectedly (network drop, server
   *  close). Not called for a clean `stop()` — the manager uses it to
   *  request a fresh ticket and restart the session mid-call. */
  onEnded?: () => void;
}

/** Downlink pipeline status, from the watch broadcast. */
export type DownlinkStatus = "subscribing" | "live" | "offline";

/** What the manager reads per VIDEO downlink (roster views + debug
 *  hook; the audio side lives in `AudioDownView`). */
export interface DownlinkView {
  status: DownlinkStatus;
  /** Canvas the camera rendition paints into. */
  canvas: HTMLCanvasElement;
  /** Canvas the screen rendition paints into (blank until the peer
   *  shares). */
  screenCanvas: HTMLCanvasElement;
  /** Decoded frames, camera and screen (debug/e2e). */
  frames: number;
  screenFrames: number;
  /** Same, on the video clock (camera/screen; the presented frame's
   *  timestamp — the video playhead). The audio delay (`AudioDownView.
   *  delay`) drifts freely by design; the *difference* of the two
   *  numbers is the a/v offset. */
  videoDelay: number;
  /** Decoded frame resolution, px (0x0 until the first frame). */
  width: number;
  height: number;
  /** Same for the screen rendition (its own canvas; 0x0 until the peer
   *  shares) — the screen tile's resolution label reads these, not the
   *  camera's (the canvas backing size IS the decoded resolution). */
  screenWidth: number;
  screenHeight: number;
}

/** What the manager reads per AUDIO downlink (the audio session,
 *  audio.ts). */
export interface AudioDownView {
  status: DownlinkStatus;
  /** Encoded audio bytes received (debug/e2e). */
  audioBytes: number;
  /** How far playback trails wall-clock time, ms — the **playout**
   *  position (audio ring playhead; what you hear), not the arrival
   *  lag: the old arrival-based number hid the backlog the playhead
   *  holds (docs/dev/latency-optimization.md §9.1). Computed from the
   *  hang root catalog's `clock` (see `playoutDelay`), not
   *  `out.reference`: the wire timestamps are the *publisher's* page
   *  clock, so `out.reference` anchors each viewer to its own load
   *  time. Falls back to the arrival-based formula when the playhead
   *  has not started. */
  delay: number;
  /** Jitter buffer depth, ms (audio clock). */
  jitter: number;
}

/** State exposed for the e2e harness (debug hook; the `build:e2e` client
 *  only, C14). */
export interface MoqDebugInfo {
  url: string;
  name: string;
  /** Negotiated wire version (e.g. `moq-lite-02`), once the session is up. */
  version: string | null;
  state: "starting" | "live" | "stopped" | "failed";
  error: string | null;
  /** Last `session.stats()` snapshot plus the derived estimate (bps); the
   *  uplink-scaling check (issues.md "videostreams should scale to
   *  throughput") reads this. `estimate` is what the allocator divides. */
  stats?: {
    estimatedSendRate: number | null;
    bytesSent: number | null;
    estimate: number | null;
  } | null;
  /** Encoder output totals (demand-gated): frozen `aud.bytes` means no
   *  subscriber is attached to the rendition's track, i.e. the uplink
   *  side of the delivery path is dead. `scr`/`scrActive` are the screen
   *  share's (only while sharing) — the freeze triage reads `scr` frozen
   *  with `scrActive` true (pipeline stuck) vs `scrActive` false (no
   *  subscriber: expected in a one-participant call). */
  enc?: {
    cam: { frames: number; bytes: number } | null;
    aud: { frames: number; bytes: number } | null;
    audActive: boolean | null;
    scr: { frames: number; bytes: number } | null;
    scrActive: boolean | null;
  } | null;
  /** The uplink catalog's v/a config snapshot, as published on the hang
   *  (debug build): codec + description hex + dimensions/rate. The e2e
   *  device-switch assertions compare this across a switch — a device
   *  swap must not move it (moving it means the SFU aborts the uplink
   *  streams and receivers re-subscribe; see `scaledVideoSource`). */
  cat?: {
    v: {
      codec: string;
      description?: string;
      codedWidth?: number;
      codedHeight?: number;
    } | null;
    a: {
      codec: string;
      sampleRate?: number;
      numberOfChannels?: number;
    } | null;
  } | null;
}

/** Per-participant downlink state for the e2e harness (debug hook; the
 *  `build:e2e` client only, C14). */
export interface MoqDownHook {
  status: DownlinkStatus;
  frames: number;
  screenFrames: number;
  audioBytes: number;
  delay: number;
  /** Video playout delay, ms (the presented frame; see DownlinkView) —
   *  the a/v-offset assertion reads the difference of the two. */
  videoDelay: number;
  jitter: number;
  /** Audio ring backlog, ms (the span of buffered media): the catch-up
   *  test watches this drain back to the delay floor after a spike. */
  bufferedMs: number;
  // Diagnostics (step 7 audio-flatline root cause): which rendition each
  // source resolved, and the decoder gate/active states.
  camTrack: string | undefined;
  audTrack: string | undefined;
  audEnabled: boolean;
  audStalled: boolean;
  audRoot: boolean;
  /** AudioContext state ("running"/"suspended"/"closed") of the audio
   *  decoder's context: a suspended context stops the render worklet,
   *  which freezes the ring playhead and the paced decode loop. */
  audCtx: string | null;
  /** The AudioContext's `currentTime` (s): advances while the context
   *  renders (the worklet's process loop is being pulled); frozen means
   *  the context is no longer rendering even though `state` says
   *  "running". */
  audCtxTime: number | null;
  /** Ring playhead, ms (the audio presentation position the decode loop
   *  paces inserts against): frozen while audio is flat. */
  audClock: number | null;
  /** Buffered media ranges on the media timeline (ms), consumer + decoded:
   *  where the undelivered audio sits relative to `audClock`. */
  audBuf: { start: number; end: number }[] | null;
  /** The shared playback clock (ms) and its max-age floor. */
  syncTs: number | null;
  syncMaxAge: number | null;
  mainStatus: string;
  scrStatus: string;
  /** Status of the audio hang's broadcast (the split audio session,
   *  audio.ts). Present only when the audio session is up; the merged
   *  `status` above already folds it in. */
  audStatus?: string;
  /** Cumulative loss/reorder diagnostics (docs/dev/loss-reordering.md
   *  §2 step 0), computed per 1 Hz hook tick:
   *  - `gaps` / `gapMs`: holes that appeared in the decoded-audio timeline
   *    (a dropped group leaves a permanent hole between buffered ranges —
   *    the media around it decodes fine, so this is *loss*, not a stall).
   *  - `reanchors`: the ring playhead jumped backwards (timeline reset:
   *    re-anchor storm or watchdog recovery) — each one is an audible pop.
   *  - `underruns`: the decoder's stalled flag went up while the
   *    broadcast was live (the ring drained faster than delivery). */
  gaps: number;
  gapMs: number;
  reanchors: number;
  underruns: number;
  /** Live delay (ms) the adaptive audio target currently holds
   *  (`Infinity` before the first adaptation). */
  audioDelayTarget: number;
}

declare global {
  interface Window {
    /** E2e diagnostics: how often wireAudio/attachRecorder ran. */
    __campfire_wire_count?: number;
    /** E2e diagnostics: how often wireAudio/attachRecorder ran. */
    __campfire_attach_count?: number;
    /** E2e video-budget override (maxPixels for the camera encoder). */
    __campfire_video_maxpx?: number;
    /** E2e recorder: per-downlink fill-complete flags (see attachRecorder). */
    __campfire_record_done?: Record<string, boolean>;
    __campfire_moq?: MoqDebugInfo;
    /** E2e hook for the audio session (the separate audio connection,
     *  audio.ts; docs/dev/latency-optimization.md §11). Same shape as
     *  `__campfire_moq`: `cat.a` is the audio hang's catalog, `enc.aud`
     *  the mic encoder's output. */
    __campfire_moq_audio?: MoqDebugInfo;
    __campfire_moq_down?: Record<string, MoqDownHook>;
    /** E2e audio-quality recorder (build:e2e only): set true before the
     *  call to record every wired downlink's decoded audio (audio.ts
     *  attachRecorder); `__campfire_record_ms` caps the sample budget and
     *  `__campfire_audio_ms` overrides the audio playback-delay target
     *  (the e2e environment's transport lag exceeds the production
     *  budget). */
    __campfire_record?: boolean;
    __campfire_record_ms?: number;
    __campfire_audio_ms?: number;
    /** E2e A/B: set false before the call to disable the adaptive audio
     *  delay raise (fixed 40 ms floor — the pre-adaptation behavior).
     *  build:e2e only. */
    __campfire_audio_adaptive?: boolean;
    __campfire_audio_data?: Record<
      string,
      { rate: number; chunks: Float32Array[] }
    >;
    /** The harness's read-out: base64 Float32 samples for one downlink. */
    __campfire_audio_capture?: (
      id: string,
    ) => Promise<{ rate: number; base64: string } | null>;
  }
}
