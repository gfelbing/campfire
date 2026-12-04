//! Downlink side of the VIDEO session (moq.ts owns the session and the
//! uplink): one `@moq/watch` pipeline per participant (Broadcast → Video
//! Source/Decoder/Renderer → canvas for the camera hang
//! `call/<room>/<id>.hang`, plus the peer's separate screen hang
//! `*.screen.hang`), plus the 1 Hz stall watchdog (re-announce pulse /
//! decode-stall rebuild).
//!
//! The audio direction lives in its own session (audio.ts,
//! `AudioCall`) — the audio/video connection split
//! (docs/dev/latency-optimization.md §11): the audio pipeline, the
//! adaptive audio delay, the level meter and the audio e2e recorder
//! moved with it. The merged e2e downlink hook
//! (`window.__campfire_moq_down`) is assembled by the manager
//! (manager.ts `refreshMoqDownHook`) from both sessions' `snapshot()`
//! partials — a single writer, so the merged `status` cannot race.
//!
//! All state is per call: `MoqCall` builds one `DownlinkManager` when
//! the session connects and stops it with the call.

import * as Net from "@moq/net";
import * as Watch from "@moq/watch";
import { Catalog } from "@moq/hang";
import { Signal } from "@moq/signals";
import type {
  DownlinkStatus,
  DownlinkView,
  MoqDownHook,
  MoqSession,
} from "./types";

/** Video playback delay behind the live edge, ms (docs/dev/
 *  latency-optimization.md §6–§9). A fixed offset lets a burst of
 *  frames land in the jitter buffer instead of re-anchoring the clock
 *  mid-burst. Video trails further than audio (200 ms) — a/v sync is
 *  explicitly secondary, and separate `Sync` clocks mean a video
 *  buffer burst can never hold audio playback back. The tighter budget
 *  is the point (§9.1): backlog beyond it is skipped (the Sync
 *  reference re-anchors), so the video playhead jumps to near the live
 *  edge instead of parking up to 2 s behind it.
 *  The `Sync.in.buffer` = backlog factor × delay; video: 2× (the
 *  skip-stale budget). */
const VIDEO_DELAY_MS = 200;
const VIDEO_BACKLOG_FACTOR = 2;

/** One participant's video downlink pipeline (all handles for
 *  teardown). */
interface Downlink {
  id: string;
  broadcast: Watch.Broadcast;
  /** The peer's screen share (its own hang, `*.screen.hang`); null-side
   *  counterpart of the uplink's `screenBroadcast`. */
  scrBroadcast: Watch.Broadcast;
  /** Video playback clock (camera + screen; trails VIDEO_DELAY_MS). */
  sync: Watch.Sync;
  camSource: Watch.Video.Source;
  camDecoder: Watch.Video.Decoder;
  camRenderer: Watch.Video.Renderer;
  scrSource: Watch.Video.Source;
  scrDecoder: Watch.Video.Decoder;
  scrRenderer: Watch.Video.Renderer;
  canvas: HTMLCanvasElement;
  screenCanvas: HTMLCanvasElement;
  /** Stall-watchdog state (the re-announce pulse trigger, §10): last
   *  decoded-video total and the seconds it has been frozen. */
  stallSeconds: number;
  lastVideoBytes: number;
  /** Consecutive failed pulse cycles: one cycle is a 2 s frozen stretch
   *  that fired a pulse; two in a row (delivery never revived between
   *  them) escalate to a full rebuild. Reset when bytes move again. */
  stallCycles: number;
  /** Decode-level stall watchdog: last presented video timestamp (ms on
   *  the media timeline) and how long it has been frozen. A frozen
   *  playhead with bytes still arriving is the delivery-alive-but-
   *  decode-stuck state (the re-anchor storm: the peer's timeline
   *  resets mid-call and the decode pipeline never re-anchors) — the
   *  off→on pulse cannot recover it, only a full downlink rebuild can
   *  (see checkStalls). */
  lastClockMs: number | null;
  clockStallSeconds: number;
  /** How many times this downlink has been rebuilt by the watchdog, and
   *  the wall time of the last rebuild (the flap guard). */
  rebuilds: number;
  lastRebuildAt: number;
  /** Screen-downlink log cadence ("still 320 resolution" triage): ticks
   *  since the last info line; a line goes out every 5 ticks while the
   *  peer's screen track is resolved, with the canvas' backing size —
   *  that size IS the decoded resolution (the renderer tracks it 1:1),
   *  so 320×240 there is wire truth, not a display scaling. */
  screenLogTicks: number;
  /** Last status reported to `onDownlinkChange` (transition guard). */
  lastStatus: DownlinkStatus;
  /** Decoder `enabled` gates, owned here so the re-announce guard can
   *  pulse them off→on to force a re-subscribe (plan 3). */
  camEnabled: Signal<boolean>;
  scrEnabled: Signal<boolean>;
  /** Debounce timer for the re-announce pulse; null when none pending. */
  pulseTimer: number | null;
  unsubs: Array<() => void>;
}

/** One call's video-downlink side (see the file header). Built once the
 *  `@moq/net` session is connected; `stop()` tears every pipeline down
 *  with the call. */
export class DownlinkManager {
  private session: MoqSession;
  private origin: Net.Origin.Producer;
  private room: string;
  private onDownlinkChange?: (id: string, status: DownlinkStatus) => void;
  private downlinks = new Map<string, Downlink>();
  /** Stall watchdog (the re-announce pulse trigger), 1 Hz; one interval
   *  for the whole session (a per-downlink interval leaked one 1 Hz
   *  tick per participant). */
  private stallTimer: number | null = null;

  constructor(
    session: MoqSession,
    origin: Net.Origin.Producer,
    room: string,
    onDownlinkChange?: (id: string, status: DownlinkStatus) => void,
  ) {
    this.session = session;
    this.origin = origin;
    this.room = room;
    this.onDownlinkChange = onDownlinkChange;
  }

  /** Tear every downlink down and clear the timers (the call's stop()
   *  calls this, then drops the manager). */
  stop(): void {
    for (const d of [...this.downlinks.values()]) {
      this.downlinks.delete(d.id);
      this.teardown(d);
    }
    if (this.stallTimer !== null) {
      window.clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
  }

  /** Create (or reuse) the downlink pipeline for a participant. The
   *  canvases are created detached; the theater inserts them into tiles. */
  add(id: string): DownlinkView {
    const existing = this.downlinks.get(id);
    if (existing) return this.viewOf(existing);
    const origin = this.origin;
    const session = this.session;
    const broadcast = new Watch.Broadcast({
      origin,
      name: Net.Path.from(`call/${this.room}/${id}.hang`),
      enabled: true,
      // Wait for the call origin's announcement of this hang before
      // subscribing (blind when the relay does not announce). A peer
      // whose camera is off (or who joined without video) never
      // announces the hang: the source simply never resolves.
      announced: true,
    });
    // The peer's screen share rides its own hang (the sender's
    // startScreen publishes `<base>.screen.hang`): watching it here keeps
    // the camera hang's catalog static for the peer's whole share, so no
    // re-announce/re-route touches the v subscriptions. Before the peer
    // shares (and after they stop) the hang is unannounced and the
    // source simply never resolves — the screen gate stays off.
    const scrBroadcast = new Watch.Broadcast({
      origin,
      name: Net.Path.from(`call/${this.room}/${id}.screen.hang`),
      enabled: true,
      announced: true,
    });
    // The playback delay trails VIDEO_DELAY_MS (see the constant);
    // `buffer` = backlog factor × delay.
    const delaySig = new Signal<Net.Time.Milli>(Net.Time.Milli(VIDEO_DELAY_MS));
    const bufferSig = new Signal<Net.Time.Milli>(
      Net.Time.Milli(VIDEO_DELAY_MS * VIDEO_BACKLOG_FACTOR),
    );
    const sync = new Watch.Sync({
      delay: delaySig,
      buffer: bufferSig,
      probe: session.probe,
    });
    const camSource = new Watch.Video.Source({
      broadcast,
      target: { name: "v" },
      supported: Watch.Video.Decoder.supported,
    });
    // The screen source watches the peer's separate screen hang, not the
    // main broadcast: it can never fall back onto the camera rendition,
    // and an unannounced hang simply never resolves (gate stays off).
    const scrSource = new Watch.Video.Source({
      broadcast: scrBroadcast,
      target: { name: "s" },
      supported: Watch.Video.Decoder.supported,
    });
    // The camera source falls back to the next rendition when the target
    // name is not in the catalog (a peer with the camera off offers no
    // video rendition at all, so this mostly guards a mid-toggle race).
    // Gate each decoder on the track it actually resolved, so only its
    // own rendition is downloaded and rendered.
    const camEnabled = new Signal(false);
    const scrEnabled = new Signal(false);
    const camDecoder = new Watch.Video.Decoder({
      enabled: camEnabled,
      source: camSource,
      sync,
    });
    const scrDecoder = new Watch.Video.Decoder({
      enabled: scrEnabled,
      source: scrSource,
      sync,
    });
    const canvas = document.createElement("canvas");
    const screenCanvas = document.createElement("canvas");
    const camRenderer = new Watch.Video.Renderer({
      decoder: camDecoder,
      canvas,
      visible: "always",
    });
    const scrRenderer = new Watch.Video.Renderer({
      decoder: scrDecoder,
      canvas: screenCanvas,
      visible: "always",
    });
    const d: Downlink = {
      id,
      broadcast,
      scrBroadcast,
      sync,
      camSource,
      camDecoder,
      camRenderer,
      scrSource,
      scrDecoder,
      scrRenderer,
      canvas,
      screenCanvas,
      stallSeconds: 0,
      lastVideoBytes: 0,
      stallCycles: 0,
      lastClockMs: null,
      clockStallSeconds: 0,
      rebuilds: 0,
      lastRebuildAt: 0,
      screenLogTicks: 0,
      lastStatus: "subscribing",
      camEnabled,
      scrEnabled,
      pulseTimer: null,
      unsubs: [],
    };
    // Initial gate state, then follow the resolved track as the catalog
    // changes (screen share starts/stops, camera toggles). The screen
    // transition is logged: correlating a freeze with the peer's share
    // starting/stopping (or a hang re-announce flipping the track) is the
    // first step of the freeze triage.
    const scrTrackLog = (t: string | undefined): void => {
      console.info(
        `campfire: ${id} screen downlink: ${t === "s" ? "resolved (peer started sharing)" : t === undefined ? "gone (peer stopped sharing)" : `now resolving to ${t}`}`,
      );
    };
    d.unsubs.push(
      camSource.out.track.subscribe((t) => camEnabled.set(t === "v")),
      scrSource.out.track.subscribe((t) => {
        scrEnabled.set(t === "s");
        scrTrackLog(t);
      }),
    );
    camEnabled.set(camSource.out.track.peek() === "v");
    scrEnabled.set(scrSource.out.track.peek() === "s");
    // Status transitions drive the UI tile's state label directly from
    // the broadcast's status signal (instant, no polling).
    d.unsubs.push(
      d.broadcast.out.status.subscribe((s) => {
        const next =
          s === "live" ? "live" : s === "offline" ? "offline" : "subscribing";
        if (next === d.lastStatus) return;
        d.lastStatus = next;
        this.onDownlinkChange?.(id, next);
      }),
    );
    // Re-announce guard (plan 3 → §10): a re-announce re-routes the hang
    // server-side, which kills the existing v/s subscriptions (the track
    // keeps its name, the subscription is dead — the library only
    // re-subscribes on an identity or deep-unequal config change). The
    // trigger is the *symptom*: decoded video frozen for ≥ 2 s while the
    // broadcast is live → pulse once (cooldown after). A peer with the
    // camera off (and not sharing) resolves no video track, so there is
    // nothing to watch — the watchdog skips them (before the audio split
    // the liveness signal was decoded audio, which is exactly why the
    // audio moved to its own session: it must not die with the video
    // hang's churn, docs/dev/latency-optimization.md §11).
    if (this.stallTimer === null) {
      this.stallTimer = window.setInterval(() => this.checkStalls(), 1000);
    }
    this.downlinks.set(id, d);
    return this.viewOf(d);
  }

  /** The stall watchdog tick (1 s). Two freezes, two escalations
   *  (video-byte driven; see the audio counterpart in audio.ts):
   *
   *  1. **Delivery frozen** (no decoded-video bytes on a resolved track
   *     while the broadcast is live): the re-announce re-route killed
   *     the subscription and the library only re-subscribes on an
   *     identity change → pulse the off→on gates once (cooldown after);
   *     two failed cycles escalate to a rebuild.
   *  2. **Decode frozen** (bytes keep arriving, the video playhead does
   *     not move): the decode pipeline is stuck past its re-anchor →
   *     rebuild the whole downlink (fresh broadcast, subscription,
   *     decoders). Backed off exponentially per rebuild (5 s, 10 s cap).
   *
   *  Skipped entirely for a downlink that has resolved no video track
   *  (camera off, not sharing): there are no bytes to watch, and
   *  pulsing an empty hang would churn nothing but cost re-anchors. */
  private checkStalls(): void {
    for (const d of this.downlinks.values()) {
      // Screen-downlink periodic line (1 Hz loop, every 5 s): the canvas'
      // backing size is the DECODED resolution (the renderer tracks the
      // frame size 1:1), so a "the screenshare looks like 320" report is
      // answered directly — if 1280 arrives on the wire but the tile
      // looks small, it is a display/CSS story, not a media one.
      if (d.scrSource.out.track.peek() === "s") {
        d.screenLogTicks++;
        if (d.screenLogTicks % 5 === 0) {
          const st = d.scrDecoder.out.stats.peek();
          console.info(
            `campfire: ${d.id} screen downlink: canvas ${d.screenCanvas.width}×${d.screenCanvas.height}, frames ${st?.frameCount ?? 0}, bytes ${st?.bytesReceived ?? 0}`,
          );
        }
      } else {
        d.screenLogTicks = 0;
      }
      const camTrack = d.camSource.out.track.peek() === "v";
      const scrTrack = d.scrSource.out.track.peek() === "s";
      if (this.statusOf(d) !== "live" || (!camTrack && !scrTrack)) {
        d.stallSeconds = 0;
        d.lastVideoBytes = 0;
        d.stallCycles = 0;
        d.clockStallSeconds = 0;
        d.lastClockMs = null;
        continue;
      }
      // Escalation 2: bytes flow, playhead frozen. Check first: the
      // delivery watchdog below resets its own counters, and a downlink
      // can be in both states in one tick (bytes moved while the
      // playhead stayed parked).
      const clock = d.sync.out.timestamp.peek() ?? null;
      if (clock !== null && clock === d.lastClockMs) {
        d.clockStallSeconds++;
        if (d.clockStallSeconds >= 2) {
          const now = Date.now();
          const backoff = Math.min(5_000 << Math.min(d.rebuilds, 1), 10_000);
          if (now - d.lastRebuildAt >= backoff) {
            d.rebuilds++;
            d.lastRebuildAt = now;
            d.clockStallSeconds = 0;
            d.lastClockMs = null;
            d.stallSeconds = -2; // also cool the delivery watchdog
            // Freeze triage: bytes arrive but the playhead never moves —
            // the decode pipeline is stuck; only a full rebuild recovers.
            console.warn(
              `campfire: ${d.id} video playhead frozen ${d.clockStallSeconds + 2}s while bytes arrive (decode stuck; cam ${camTrack ? "on" : "off"}, screen ${scrTrack ? "on" : "off"}) — rebuilding downlink #${d.rebuilds}`,
            );
            this.rebuildDownlink(d.id);
            continue;
          }
        }
      } else {
        d.clockStallSeconds = 0;
      }
      d.lastClockMs = clock;
      // Escalation 1: delivery frozen → pulse once; two failed cycles →
      // rebuild. A cycle is one 2 s frozen stretch that fired a pulse
      // (its ~4 s cooldown rides the negative count); `stallCycles`
      // counts consecutive cycles and delivery moving again clears it.
      const bytes =
        (camTrack ? (d.camDecoder.out.stats.peek()?.bytesReceived ?? 0) : 0) +
        (scrTrack ? (d.scrDecoder.out.stats.peek()?.bytesReceived ?? 0) : 0);
      if (bytes > 0 && bytes === d.lastVideoBytes) {
        d.stallSeconds++;
        if (d.stallSeconds === 2) {
          d.stallCycles++;
          const now = Date.now();
          const backoff = Math.min(5_000 << Math.min(d.rebuilds, 1), 10_000);
          if (d.stallCycles >= 2 && now - d.lastRebuildAt >= backoff) {
            d.rebuilds++;
            d.lastRebuildAt = now;
            d.clockStallSeconds = 0;
            d.lastClockMs = null;
            d.stallSeconds = -2; // also cool the delivery watchdog
            d.stallCycles = 0;
            // Freeze triage: two pulses failed to revive delivery —
            // the subscription is dead (a re-announce re-route killed it
            // and the library never re-subscribed); a full rebuild is the
            // only recovery.
            console.warn(
              `campfire: ${d.id} video delivery frozen, ${d.stallCycles} pulses failed (cam bytes ${camTrack ? d.camDecoder.out.stats.peek()?.bytesReceived ?? 0 : "off"}, screen bytes ${scrTrack ? d.scrDecoder.out.stats.peek()?.bytesReceived ?? 0 : "off"}) — rebuilding downlink #${d.rebuilds}`,
            );
            this.rebuildDownlink(d.id);
            continue;
          }
          d.stallSeconds = -2; // cooldown: no re-pulse for ~4 s
          // Freeze triage: which rendition is the one that froze? The
          // watchdog aggregates cam+screen bytes, so the breakdown says
          // whether a "frozen camera" is actually a dead screen share.
          console.warn(
            `campfire: ${d.id} video delivery frozen 2s (cam bytes ${camTrack ? d.camDecoder.out.stats.peek()?.bytesReceived ?? 0 : "off"}, screen bytes ${scrTrack ? d.scrDecoder.out.stats.peek()?.bytesReceived ?? 0 : "off"}) — re-subscribing (pulse #${d.stallCycles})`,
          );
          this.schedulePulse(d);
        }
      } else {
        d.stallSeconds = 0;
        d.stallCycles = 0;
      }
      d.lastVideoBytes = bytes;
    }
  }

  /** Tear a downlink down and build it back from scratch (the
   *  decode-stall recovery): a fresh Watch.Broadcast, subscription and
   *  decoders. The manager's `onPeers` push swaps the fresh canvases
   *  into the tiles. */
  private rebuildDownlink(id: string): void {
    const d = this.downlinks.get(id);
    if (!d) return;
    const rebuilds = d.rebuilds;
    this.remove(id);
    this.add(id);
    if (__CAMPFIRE_DEBUG__) {
      console.info(
        `campfire: rebuilt video downlink for ${id} (decode stall, rebuild #${rebuilds})`,
      );
    }
  }

  /** Remove a participant's downlink (they left the call). */
  remove(id: string): void {
    const d = this.downlinks.get(id);
    if (!d) return;
    this.downlinks.delete(id);
    this.teardown(d);
  }

  /** Current state of a downlink, or null when none is wired. */
  view(id: string): DownlinkView | null {
    const d = this.downlinks.get(id);
    return d ? this.viewOf(d) : null;
  }

  /** The participant ids that currently have a downlink. */
  ids(): string[] {
    return [...this.downlinks.keys()];
  }

  /** Whether a downlink is wired for the participant. */
  has(id: string): boolean {
    return this.downlinks.has(id);
  }

  /** The video side of the merged e2e downlink hook (the
   *  `build:e2e` client only, C14). The manager is the single writer of
   *  `window.__campfire_moq_down` and merges this with the audio
   *  session's snapshot. */
  snapshot(id: string): Partial<MoqDownHook> | null {
    const d = this.downlinks.get(id);
    if (!d) return null;
    const v = this.viewOf(d);
    return {
      status: v.status,
      frames: v.frames,
      screenFrames: v.screenFrames,
      videoDelay: v.videoDelay,
      camTrack: d.camSource.out.track.peek(),
      mainStatus: d.broadcast.out.status.peek(),
      scrStatus: d.scrBroadcast.out.status.peek(),
    };
  }

  /** Debounce the re-announce pulse: a re-route surfaces as several
   *  catalog/consumer changes in a short window; one pulse is enough. */
  private schedulePulse(d: Downlink): void {
    if (
      (globalThis as { __CAMPFIRE_NOPULSE__?: boolean }).__CAMPFIRE_NOPULSE__
    )
      return; // bisection hook (kept from the flatline debugging)
    if (d.pulseTimer !== null) window.clearTimeout(d.pulseTimer);
    d.pulseTimer = window.setTimeout(() => {
      d.pulseTimer = null;
      this.pulseDownlink(d);
    }, 250);
  }

  /** Force the downlink's subscriptions to re-open on the broadcast's
   *  current consumer (the re-announce guard, plan 3). Toggle the
   *  decoder `enabled` gates off, then restore them on the next
   *  macrotask — the off→on edge re-runs each decoder's subscribe
   *  effect, which closes the (dead) subscription and re-subscribes the
   *  same track. The off window is covered by the playback buffer and
   *  the canvas keeps its last frame. */
  private pulseDownlink(d: Downlink): void {
    if (this.downlinks.get(d.id) !== d) return; // torn down meanwhile
    d.camEnabled.set(false);
    d.scrEnabled.set(false);
    window.setTimeout(() => {
      if (this.downlinks.get(d.id) !== d) return;
      d.camEnabled.set(d.camSource.out.track.peek() === "v");
      d.scrEnabled.set(d.scrSource.out.track.peek() === "s");
    }, 100);
  }

  private teardown(d: Downlink): void {
    if (d.pulseTimer !== null) {
      window.clearTimeout(d.pulseTimer);
      d.pulseTimer = null;
    }
    for (const u of d.unsubs) u();
    d.unsubs = [];
    d.camRenderer.close();
    d.scrRenderer.close();
    d.camDecoder.close();
    d.scrDecoder.close();
    d.camSource.close();
    d.scrSource.close();
    d.sync.close();
    d.broadcast.close();
    d.scrBroadcast.close();
  }

  private viewOf(d: Downlink): DownlinkView {
    return {
      status: this.statusOf(d),
      canvas: d.canvas,
      screenCanvas: d.screenCanvas,
      frames: d.camDecoder.out.stats.peek()?.frameCount ?? 0,
      screenFrames: d.scrDecoder.out.stats.peek()?.frameCount ?? 0,
      videoDelay: this.delayOf(d, d.sync, d.camDecoder.out.timestamp.peek()),
      width: d.canvas.width,
      height: d.canvas.height,
      screenWidth: d.screenCanvas.width,
      screenHeight: d.screenCanvas.height,
    };
  }

  /** The video side's playout delay (see `playoutDelay` below). */
  private delayOf(d: Downlink, sync: Watch.Sync, playoutTs?: number | null): number {
    return playoutDelay(d.broadcast, sync, playoutTs);
  }

  private statusOf(d: Downlink): DownlinkStatus {
    switch (d.broadcast.out.status.peek()) {
      case "live":
        return "live";
      case "offline":
        return "offline";
      default:
        return "subscribing";
    }
  }
}

/** Playout delay behind the live edge, ms, on the given medium's
 *  clock. The wire media timestamps are the publisher's
 *  `performance.now()` (page uptime), so `out.reference`
 *  (viewer-now minus frame-ts) bakes in the offset between the two
 *  pages' load times. The root catalog carries the real mapping
 *  instead: `clock.wall` is PTS zero in `timescale` units since the
 *  moq epoch, so a frame's wall time is `wall + timestamp`, directly
 *  comparable to our own wall clock
 *  (`performance.timeOrigin - moq epoch + performance.now()`).
 *  Falls back to the clockless formula when the catalog or the
 *  timestamp has not arrived yet.
 *
 *  Playout vs arrival: the Sync timestamp is the newest *received*
 *  frame (arrival lag + the delay target) — for audio ≈ the playout
 *  position (the ring plays only the floor behind arrivals), but for
 *  video the playhead may trail arrivals by up to the whole backlog
 *  budget, which the arrival number hides. When the decoder exposes a
 *  playout timestamp (audio ring playhead / video presented frame),
 *  the delay is computed from it instead — the number then says how
 *  far what you *see/hear* trails live (docs/dev/latency-optimization.md
 *  §9.1).
 *
 *  Exported: the audio session's downlink (audio.ts) computes its
 *  playout delay against the audio hang's own root catalog — the same
 *  mapping (one publisher page, one `performance.timeOrigin`), so the
 *  two delays stay comparable and the a/v offset is the difference. */
export function playoutDelay(
  broadcast: Watch.Broadcast,
  sync: Watch.Sync,
  playoutTs?: number | null,
): number {
  const fallback = () =>
    Number(sync.out.reference.peek() ?? 0) + Number(sync.out.delay.peek());
  const ts = playoutTs ?? sync.out.timestamp.peek();
  if (ts === undefined) return fallback();
  const clock = broadcast.out.catalog.peek()?.clock;
  if (!clock) return fallback();
  const frameWallMs = (clock.wall / clock.timescale) * 1000 + Number(ts);
  const nowWallMs =
    performance.timeOrigin - Catalog.MOQ_EPOCH_UNIX_MILLIS + performance.now();
  // Playout timestamp: how far the presented media trails the live edge,
  // full stop — the delay target is already inside the playhead position,
  // adding it again would double-count.
  if (playoutTs !== undefined && playoutTs !== null) {
    return nowWallMs - frameWallMs;
  }
  return nowWallMs - frameWallMs + Number(sync.out.delay.peek());
}
