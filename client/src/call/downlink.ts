//! Downlink side of a MoQ call (moq.ts owns the session and the uplink):
//! one `@moq/watch` pipeline per participant (Broadcast → Video
//! Source/Decoder/Renderer → canvas, Audio Source/Decoder → a WebAudio
//! graph into the speakers), plus the per-call watchdogs and e2e
//! machinery: the 1 Hz stall watchdog (re-announce pulse / decode-stall
//! rebuild), the adaptive audio delay (loss-reordering §2 step 1 retry),
//! the audio-graph wiring/teardown, the e2e recorder and the 1 Hz hook
//! refresh (C14: debug builds only).
//!
//! All state is per call: `MoqCall` builds one `DownlinkManager` when the
//! session connects and stops it with the call.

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

/** Playback delay behind the live edge, per medium (docs/dev/
 *  latency-optimization.md §6–§9). A fixed offset lets a burst of
 *  frames land in the jitter buffer instead of re-anchoring the clock
 *  mid-burst.
 *
 *  Audio runs in instant mode: 40 ms is the balance point between the
 *  ring's drain stability and playback liveness (§8). Below ~20 ms the
 *  catch-up drain destabilized (3 ms dropped every frame); 20 ms was
 *  still too thin for arrival bursts and played with gaps. 40 ms —
 *  two 20 ms Opus frames — rides out an arrival burst of that size, the
 *  drain ratio per frame is gentle (excess/floor = 0.5), and the ring
 *  has 4× its depth (§8 finding 1) to absorb longer bursts before the
 *  drain recovers at up to 2.5×.
 *
 *  Video trails further (200 ms) — a/v sync is explicitly secondary
 *  (docs/dev/latency-optimization.md), and separate `Sync` clocks mean a
 *  video buffer burst can never hold audio playback back. The tighter
 *  budget is the point (§9.1): backlog beyond it is skipped (the Sync
 *  reference re-anchors), so the video playhead jumps to near the live
 *  edge instead of parking up to 2 s behind it.
 *
 *  Each medium's `Sync.in.buffer` = its backlog factor × its delay.
 *  Audio: 4×, matching the ring's 4× capacity (§8 finding 1) so the
 *  writer never has to drop either. Video: 2×. */
const AUDIO_DELAY_MS = 40;
/** Adaptive audio delay (loss-reordering §2 step 1, retry): the floor is
 *  raised toward this ceiling and never back (no decay ticks). 240 ms is
 *  the VoIP ceiling where conversation stays natural; the ring's
 *  steady-state depth is ~1.5× the floor (headroom = one floor, §ring
 *  wait), so at the ceiling the playout survives ~360 ms of main-thread
 *  stall without underrunning. */
const AUD_DELAY_MAX_MS = 240;
/** Hysteresis for the adaptive raise: at most one raise per this window
 *  (loss-reordering §2: "at most one rise per N seconds, never decaying
 *  ticks"). Each raise re-runs the library's decode effect (a bounded
 *  re-anchor — lighter than the full downlink rebuild in checkStalls),
 *  so the raise RATE is what bounds the churn; the deeper floor then
 *  stops the underruns, so the raises self-limit. */
const AUD_DELAY_RAISE_COOLDOWN_MS = 5_000;
const VIDEO_DELAY_MS = 200;
/** Backlog budget as a multiple of the delay: audio 4× (matches the
 *  ring's 4× capacity, §8 finding 1); video 2× (skip-stale budget,
 *  §9.1). */
const AUDIO_BACKLOG_FACTOR = 4;
const VIDEO_BACKLOG_FACTOR = 2;

/** Base64 of an ArrayBuffer without the call-stack limits of
 *  `btoa(String.fromCharCode(...bytes))` (chunked, binary safe). */
function btoaArrayBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    parts.push(
      String.fromCharCode(...bytes.subarray(i, i + 0x8000)),
    );
  }
  return btoa(parts.join(""));
}

/** One participant's downlink pipeline (all handles for teardown). */
interface Downlink {
  id: string;
  broadcast: Watch.Broadcast;
  /** The peer's screen share (its own hang, `*.screen.hang`); null-side
   *  counterpart of the uplink's `screenBroadcast`. */
  scrBroadcast: Watch.Broadcast;
  /** Video playback clock (camera + screen; trails VIDEO_DELAY_MS). */
  sync: Watch.Sync;
  /** Audio playback clock (trails AUDIO_DELAY_MS; deliberately separate
   *  from `sync`, see AUDIO_DELAY_MS — the two media drift freely). */
  audSync: Watch.Sync;
  camSource: Watch.Video.Source;
  camDecoder: Watch.Video.Decoder;
  camRenderer: Watch.Video.Renderer;
  scrSource: Watch.Video.Source;
  scrDecoder: Watch.Video.Decoder;
  scrRenderer: Watch.Video.Renderer;
  audSource: Watch.Audio.Source;
  audDecoder: Watch.Audio.Decoder;
  canvas: HTMLCanvasElement;
  screenCanvas: HTMLCanvasElement;
  /** Audio graph nodes owned by this downlink (recreated on rewiring). */
  nodes: AudioNode[];
  gain: GainNode | null;
  /** Level meter tap (the decoder's own audio context; see wireAudio). */
  analyser: AnalyserNode | null;
  levelData: Uint8Array<ArrayBuffer> | null;
  /** Stall-watchdog state (the re-announce pulse trigger, §10): last
   *  decoded-audio total and the seconds it has been frozen. */
  stallSeconds: number;
  lastAudioBytes: number;
  /** Consecutive failed pulse cycles: one cycle is a 2 s frozen stretch
   *  that fired a pulse; two in a row (delivery never revived between
   *  them) escalate to a full rebuild. Reset when bytes move again. */
  stallCycles: number;
  /** Decode-level stall watchdog: last ring playhead (ms on the media
   *  timeline) and how long it has been frozen. A frozen playhead with
   *  bytes still arriving is the delivery-alive-but-decode-stuck state
   *  (the re-anchor storm: the peer's timeline resets mid-call and the
   *  decode pipeline never re-anchors) — the off→on pulse cannot recover
   *  it, only a full downlink rebuild can (see checkStalls). */
  lastClockMs: number | null;
  clockStallSeconds: number;
  /** How many times this downlink has been rebuilt by the watchdog, and
   *  the wall time of the last rebuild (the flap guard). */
  rebuilds: number;
  lastRebuildAt: number;
  /** E2e recorder tap for this downlink (build:e2e only; re-attached by
   *  wireAudio when the audio graph rewires). */
  recorderProc: ScriptProcessorNode | null;
  /** Silent zone: output muted (the meter keeps showing). */
  muted: boolean;
  /** Last status reported to `onDownlinkChange` (transition guard). */
  lastStatus: DownlinkStatus;
  /** Decoder `enabled` gates, owned here so the re-announce guard can
   *  pulse them off→on to force a re-subscribe (plan 3). */
  camEnabled: Signal<boolean>;
  scrEnabled: Signal<boolean>;
  audEnabled: Signal<boolean>;
  /** Debounce timer for the re-announce pulse; null when none pending. */
  pulseTimer: number | null;
  unsubs: Array<() => void>;
  /** Loss/diagnostic accumulators (the e2e hook above). */
  diagGaps: number;
  diagGapMs: number;
  diagReanchors: number;
  diagUnderruns: number;
  /** Previous hook tick's ring playhead (ms) and stalled flag, for the
   *  1 Hz diffs. */
  diagLastClock: number | null;
  diagLastStalled: boolean;
  /** Hole intervals (ms, media timeline) already counted, so a
   *  persistent hole is not re-counted every tick. */
  diagHoles: { start: number; end: number }[];
  /** The downlink's audio delay signals — reported via the e2e hook
   *  (`audioDelayTarget`). `audDelaySig` is pushed at runtime only by
   *  the adaptive raise (`raiseAudDelay`, the loss-reordering §2 step 1
   *  retry): underrun-edge driven, hysteresis-cooled, capped — the
   *  reverted scheme drove it from the `Sync` jitter estimate, which
   *  reads ~100–200 ms even on clean paths and pinned the target at the
   *  cap (each push re-runs the library's subscribe effects — the
   *  re-anchor churn — ballooning audio delay to seconds). A trustworthy
   *  driver (the underrun counter, zero on clean paths) now gates it. */
  audDelaySig: Signal<Net.Time.Milli>;
  audBufferSig: Signal<Net.Time.Milli>;
  /** Previous tick's ring-underrun state (stalled flag) — the adaptive
   *  audio-delay driver is the underrun EDGE: a quantity that is zero on
   *  clean paths (loss-reordering §2 step 1 requirement; the reverted
   *  scheme's `Sync` jitter estimate read 100–200 ms on clean paths and
   *  pinned the target at the cap). */
  audUnderLast: boolean;
  /** Wall-clock ms of the last adaptive delay raise (hysteresis). */
  lastAudDelayRaiseAt: number;
}

/** One call's downlink side (see the file header). Built once the
 *  `@moq/net` session is connected; `stop()` tears every pipeline down
 *  with the call. */
export class DownlinkManager {
  private session: MoqSession;
  private origin: Net.Origin.Producer;
  private room: string;
  private onDownlinkChange?: (id: string, status: DownlinkStatus) => void;
  private onLevel?: (id: string, level: number) => void;
  private downlinks = new Map<string, Downlink>();
  /** 10 Hz level-meter poll (see wireAudio); null when stopped. */
  private levelTimer: number | null = null;
  /** e2e downlink-hook refresh (the `build:e2e` client only), 1 Hz. */
  private hookTimer: number | null = null;
  /** Stall watchdog (the re-announce pulse trigger), 1 Hz. */
  private stallTimer: number | null = null;

  constructor(
    session: MoqSession,
    origin: Net.Origin.Producer,
    room: string,
    onDownlinkChange?: (id: string, status: DownlinkStatus) => void,
    onLevel?: (id: string, level: number) => void,
  ) {
    this.session = session;
    this.origin = origin;
    this.room = room;
    this.onDownlinkChange = onDownlinkChange;
    this.onLevel = onLevel;
    // 10 Hz audio-level poll (the call UI's speaking pulse).
    this.startLevelPoll();
    // 1 Hz timer: refreshes the e2e downlink hook only (C14). The UI's
    // status transitions are signal-driven (see add), so there is nothing
    // to poll in the production bundle.
    if (__CAMPFIRE_DEBUG__) {
      this.refreshDownlinks();
      this.hookTimer = window.setInterval(() => this.refreshDownlinks(), 1000);
      // The audio-quality harness reads recordings back through here
      // (base64 of the Float32 chunk buffers; see attachRecorder). A
      // recording is handed over only when its budget is met — the
      // attachRecorder marks it done; the harness polls.
      window.__campfire_record_done = {};
      window.__campfire_audio_capture = async (id) => {
        if (!window.__campfire_record_done?.[id]) return null;
        const rec = window.__campfire_audio_data?.[id];
        if (!rec || rec.chunks.length === 0) return null;
        const total = rec.chunks.reduce((n, c) => n + c.length, 0);
        const data = new Float32Array(total);
        let at = 0;
        for (const c of rec.chunks) {
          data.set(c, at);
          at += c.length;
        }
        return { rate: rec.rate, base64: btoaArrayBuffer(data.buffer) };
      };
    }
  }

  /** Tear every downlink down and clear the timers (the call's stop()
   *  calls this, then drops the manager). */
  stop(): void {
    for (const d of [...this.downlinks.values()]) {
      this.downlinks.delete(d.id);
      this.teardown(d);
    }
    if (this.hookTimer !== null) {
      window.clearInterval(this.hookTimer);
      this.hookTimer = null;
    }
    if (this.levelTimer !== null) {
      window.clearInterval(this.levelTimer);
      this.levelTimer = null;
    }
    if (this.stallTimer !== null) {
      window.clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
    if (__CAMPFIRE_DEBUG__) window.__campfire_moq_down = {};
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
      // subscribing (blind when the relay does not announce).
      announced: true,
    });
    // The peer's screen share rides its own hang (the sender's
    // startScreen publishes `<base>.screen.hang`): watching it here keeps
    // the camera/mic hang's catalog static for the peer's whole share,
    // so no re-announce/re-route touches the v/a subscriptions. Before the
    // peer shares (and after they stop) the hang is unannounced and the
    // source simply never resolves — the screen gate stays off.
    const scrBroadcast = new Watch.Broadcast({
      origin,
      name: Net.Path.from(`call/${this.room}/${id}.screen.hang`),
      enabled: true,
      announced: true,
    });
    // The playback delay is per medium (see AUDIO_DELAY_MS / VIDEO_DELAY_MS);
    // each medium's `buffer` = its backlog factor × its delay. Two clocks:
    // video (camera + screen) and audio, free to drift apart. The e2e
    // audio-quality harness
    // overrides the audio budget (build:e2e only): its environment
    // delivers audio with ~150–200 ms of transport lag — beyond the
    // production 40 ms target, live playback correctly drops frames older
    // than maxAge, and a fidelity recording under that budget would just
    // document the dropping. The override gives the test a buffer that
    // fits its environment; the delay assertion scales with it
    // (tools/e2e/moq.js step 5b).
    const audioDelayTarget =
      (__CAMPFIRE_DEBUG__ && window.__campfire_audio_ms) || AUDIO_DELAY_MS;
    const delaySig = new Signal<Net.Time.Milli>(Net.Time.Milli(VIDEO_DELAY_MS));
    const bufferSig = new Signal<Net.Time.Milli>(
      Net.Time.Milli(VIDEO_DELAY_MS * VIDEO_BACKLOG_FACTOR),
    );
    const sync = new Watch.Sync({
      delay: delaySig,
      buffer: bufferSig,
      probe: session.probe,
    });
    const audDelaySig = new Signal<Net.Time.Milli>(
      Net.Time.Milli(audioDelayTarget),
    );
    const audBufferSig = new Signal<Net.Time.Milli>(
      Net.Time.Milli(audioDelayTarget * AUDIO_BACKLOG_FACTOR),
    );
    const audSync = new Watch.Sync({
      delay: audDelaySig,
      buffer: audBufferSig,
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
    const audSource = new Watch.Audio.Source({
      broadcast,
      target: { name: "a" },
      supported: Watch.Audio.Decoder.supported,
    });
    // The camera source falls back to the next rendition when the target
    // name is not in the catalog (a peer with the camera off offers no
    // video rendition at all, so this mostly guards a mid-toggle race).
    // Gate each decoder on the track it actually resolved, so only its own
    // rendition is downloaded and rendered.
    const camEnabled = new Signal(false);
    const scrEnabled = new Signal(false);
    // The audio decoder runs on its own enable signal (not a literal
    // true) so the re-announce guard can pulse it: toggling `enabled`
    // off→on re-runs the decoder's subscribe effect, re-subscribing the
    // track on the broadcast's current consumer (issues.md "screenshare
    // broken", plan 3 — the re-announce-proofing).
    const audEnabled = new Signal(true);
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
    const audDecoder = new Watch.Audio.Decoder({
      enabled: audEnabled,
      source: audSource,
      sync: audSync,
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
      audSync,
      camSource,
      camDecoder,
      camRenderer,
      scrSource,
      scrDecoder,
      scrRenderer,
      audSource,
      audDecoder,
      canvas,
      screenCanvas,
      nodes: [],
      gain: null,
      analyser: null,
      levelData: null,
      recorderProc: null,
      stallSeconds: 0,
      lastAudioBytes: 0,
      stallCycles: 0,
      lastClockMs: null,
      clockStallSeconds: 0,
      rebuilds: 0,
      lastRebuildAt: 0,
      muted: false,
      lastStatus: "subscribing",
      camEnabled,
      scrEnabled,
      audEnabled,
      pulseTimer: null,
      unsubs: [],
      diagGaps: 0,
      diagGapMs: 0,
      diagReanchors: 0,
      diagUnderruns: 0,
      diagLastClock: null,
      diagLastStalled: false,
      diagHoles: [],
      audUnderLast: false,
      lastAudDelayRaiseAt: 0,
      audDelaySig,
      audBufferSig,
    };
    // The decoder's context/root are created when the audio rendition
    // resolves; wire them to the speakers (through the silent-zone gain)
    // and a MediaStreamDestination the level meter reads. `subscribe`
    // fires on every change; the initial call covers a root that is
    // already present (normally undefined at this point).
    d.unsubs.push(d.audDecoder.out.root.subscribe(() => this.wireAudio(d)));
    this.wireAudio(d);
    // Initial gate state, then follow the resolved track as the catalog
    // changes (screen share starts/stops, camera toggles).
    d.unsubs.push(
      camSource.out.track.subscribe((t) => camEnabled.set(t === "v")),
      scrSource.out.track.subscribe((t) => scrEnabled.set(t === "s")),
    );
    camEnabled.set(camSource.out.track.peek() === "v");
    scrEnabled.set(scrSource.out.track.peek() === "s");
    // Status transitions drive the UI tile's state label directly from
    // the broadcast's status signal (instant, no polling; the 1 Hz
    // hookTimer below is the e2e client only).
    d.unsubs.push(
      d.broadcast.out.status.subscribe((s) => {
        const next = s === "live" ? "live" : s === "offline" ? "offline" : "subscribing";
        if (next === d.lastStatus) return;
        d.lastStatus = next;
        this.onDownlinkChange?.(id, next);
      }),
    );
    // Re-announce guard (plan 3 → §10): a re-announce re-routes the hang
    // server-side, which kills the existing v/a subscriptions (the track
    // keeps its name, the subscription is dead — the library only
    // re-subscribes on an identity or deep-unequal config change). The
    // original guard watched the catalog and pulsed the three `enabled`
    // gates on every change — but at startup the peer's catalog churns
    // anyway (dimensions settling, estimates), so each warmup re-announce
    // tore the subscriptions down and re-anchored the ring: the
    // join-time spikes. The trigger is now the *symptom*: decoded audio
    // frozen for ≥ 2 s while the broadcast is live → pulse once
    // (cooldown after). Mute does not false-positive (the sender keeps
    // encoding silence frames); camera-off omits the rendition without
    // touching audio.
    // The stall watchdog tick (1 s), one interval for the whole session:
    // addParticipant used to start a fresh interval per downlink (the
    // handle was overwritten, the old one leaked — one leaked 1 Hz tick
    // per participant, each iterating every downlink).
    if (this.stallTimer === null) {
      this.stallTimer = window.setInterval(() => this.checkStalls(), 1000);
    }
    this.downlinks.set(id, d);
    this.refreshDownlinks();
    return this.viewOf(d);
  }

  /** The stall watchdog tick (1 s). Two freezes, two escalations:
   *
   *  1. **Delivery frozen** (no decoded-audio bytes while the broadcast is
   *     live): the re-announce re-route killed the subscription and the
   *     library only re-subscribes on an identity change → pulse the
   *     off→on gates once (cooldown after). The pre-existing recovery.
   *  2. **Decode frozen** (bytes keep arriving, the ring playhead does not
   *     move): the decode pipeline is stuck past its re-anchor (the peer's
   *     timeline reset mid-call — the group counter restarts and the
   *     consumer never admits the new epoch). The pulse only re-subscribes
   *     the same stuck pipeline and demonstrably cannot recover it (3-way
   *     e2e: delay climbs 1 s/s forever), so rebuild the whole downlink:
   *     fresh broadcast, subscription, decoder graph, audio context and
   *     ring. A fresh downlink re-anchors reliably; the canvas element
   *     keeps its identity through the manager's roster push. Cooldown
   *     via `lastRebuildAt` so a stubborn case retries at most once per
   *     5 s instead of flapping. */
  private checkStalls(): void {
    for (const [id, d] of this.downlinks.entries()) {
      if (this.statusOf(d) !== "live") {
        d.stallSeconds = 0;
        d.lastAudioBytes = 0;
        d.stallCycles = 0;
        d.clockStallSeconds = 0;
        d.lastClockMs = null;
        continue;
      }
      // Escalation 2: bytes flow, playhead frozen. Check first: the
      // delivery watchdog below resets its own counters, and a downlink
      // can be in both states in one tick (bytes moved while the ring
      // stayed parked).
      const clock = d.audDecoder.out.timestamp.peek() ?? null;
      if (clock !== null && clock === d.lastClockMs) {
        d.clockStallSeconds++;
        // One decode-stall second of grace: the ring parks briefly on a
        // latency rise or a join anchor; only a parked playhead that
        // outlives the pulse path escalates to a rebuild. The flap guard
        // backs off exponentially per rebuild of this downlink (5 s, 10 s,
        // 10 s cap), so a wedge that comes back keeps the recovery churn
        // bounded instead of rebuilding every 5 s forever.
        if (d.clockStallSeconds >= 2) {
          const now = Date.now();
          // Escalation 2a (soft reset, loss-reordering §2 step 5): before
          // Soft reset removed (A/B, 4-tab regression): the
          // `Decoder.reset()` re-anchor wedged the pipeline instead of
          // reviving it (clock=0 with ~1 s buffered, not draining), and
          // the verify window + backoff let the delay ratchet between
          // rebuilds. The rebuild re-anchors reliably — pay it promptly.
          // Backoff cap 10 s (was 60 s): a wedged downlink is silence
          // with a ratcheting delay — the rebuild's pop is strictly
          // better than dead air, so never park the recovery for a
          // minute. 4-tab finding: multiple wedged downlinks per client
          // + a 60 s cap = "indefinitely increasing audio delay".
          const backoff = Math.min(5_000 << Math.min(d.rebuilds, 1), 10_000);
          if (now - d.lastRebuildAt >= backoff) {
            d.rebuilds++;
            d.lastRebuildAt = now;
            d.clockStallSeconds = 0;
            d.lastClockMs = null;
            d.stallSeconds = -2; // also cool the delivery watchdog
            this.rebuildDownlink(d.id);
            continue;
          }
        }
      } else {
        d.clockStallSeconds = 0;
      }
      d.lastClockMs = clock;
      // Escalation 1: delivery frozen → pulse once, and if the pulses
      // don't revive delivery (two failed cycles), rebuild the downlink
      // like the decode-stall path — a dead subscription is a dead
      // pipeline no matter where it wedged. A cycle is one 2 s frozen
      // stretch that fired a pulse (its ~4 s cooldown rides the negative
      // count); `stallCycles` counts consecutive cycles and delivery
      // moving again clears it.
      const bytes = d.audDecoder.out.stats.peek()?.bytesReceived ?? 0;
      if (bytes > 0 && bytes === d.lastAudioBytes) {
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
            this.rebuildDownlink(d.id);
            continue;
          }
          d.stallSeconds = -2; // cooldown: no re-pulse for ~4 s
          this.schedulePulse(d);
        }
      } else {
        d.stallSeconds = 0;
        d.stallCycles = 0;
      }
      d.lastAudioBytes = bytes;
      // Adaptive audio delay (loss-reordering §2 step 1, retry): on a
      // ring underrun edge (the playhead parked — the user just heard
      // silence), raise the playback floor so the steady-state ring
      // depth (~1.5× the floor) absorbs the main-thread stall that caused
      // it. Driven by the underrun event itself — zero on clean paths —
      // never the `Sync` jitter estimate (which pinned the reverted
      // scheme at the cap). The raise re-runs the library's decode
      // effect (bounded re-anchor: the ring survives, the subscription
      // re-anchors); the deeper floor then stops the underruns, so the
      // raises self-limit. No decay (§2 hysteresis); a full downlink
      // rebuild resets to the base budget. The 1 Hz tick catches the
      // edge reliably: the flag stays high until the ring refills to the
      // floor after the underrun (≥ floor ms).
      const under = d.audDecoder.out.stalled.peek();
      if (under && !d.audUnderLast) this.raiseAudDelay(d, id);
      d.audUnderLast = under;
    }
  }

  /** Raise this downlink's audio delay floor on an underrun edge (the
   *  adaptive part of loss-reordering §2 step 1): double, capped at
   *  `AUD_DELAY_MAX_MS`, at most once per cooldown. Pushing the delay
   *  signals is the runtime knob the library already supports end-to-end
   *  (`Sync.in.delay` → `out.delay` → `ring.setLatency`: headroom and
   *  drain floor both follow), so no library patch is needed. */
  private raiseAudDelay(d: Downlink, id: string): void {
    if (__CAMPFIRE_DEBUG__ && window.__campfire_audio_adaptive === false) {
      return; // e2e A/B: fixed-floor behavior
    }
    const now = Date.now();
    if (now - d.lastAudDelayRaiseAt < AUD_DELAY_RAISE_COOLDOWN_MS) return;
    const cur = Number(d.audDelaySig.peek());
    if (cur >= AUD_DELAY_MAX_MS) return;
    const next = Math.min(AUD_DELAY_MAX_MS, cur * 2);
    d.audDelaySig.set(Net.Time.Milli(next));
    d.audBufferSig.set(Net.Time.Milli(next * AUDIO_BACKLOG_FACTOR));
    d.lastAudDelayRaiseAt = now;
    if (__CAMPFIRE_DEBUG__) {
      console.info(
        `[campfire] audio delay floor raised ${cur} → ${next} ms (underrun, downlink ${id})`,
      );
    }
  }

  /** Tear a downlink down and build it back from scratch (the decode-stall
   *  recovery): a fresh Watch.Broadcast, subscription, decoders, audio
   *  context and ring. The silent-zone mute and the UI canvases carry
   *  over: `remove` drops the old pipeline, `add`
   *  builds a new one, and the manager's `onPeers` push swaps the fresh
   *  canvases into the tiles. */
  private rebuildDownlink(id: string): void {
    const d = this.downlinks.get(id);
    if (!d) return;
    const muted = d.muted;
    this.remove(id);
    this.add(id);
    this.setMuted(id, muted);
    if (__CAMPFIRE_DEBUG__) {
      console.info(`campfire: rebuilt downlink for ${id} (decode stall, rebuild #${d.rebuilds})`);
    }
  }

  /** Remove a participant's downlink (they left the call). */
  remove(id: string): void {
    const d = this.downlinks.get(id);
    if (!d) return;
    this.downlinks.delete(id);
    this.teardown(d);
    this.refreshDownlinks();
  }

  /** Silent zone (README roadmap "Map enhancements"): mute this
   *  participant's output locally; the level meter keeps showing. */
  setMuted(id: string, on: boolean): void {
    const d = this.downlinks.get(id);
    if (!d) return;
    d.muted = on;
    if (d.gain) d.gain.gain.value = on ? 0 : 1;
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

  /** (Re)wire the downlink's audio graph to the current decoder context:
   *  speakers (through the silent-zone gain) plus an analyser tap for the
   *  level meter. The tap sits before the gain, so a silent zone mutes
   *  the output while the meter keeps showing.
   *  Note: the library creates one `AudioContext` per audio decoder (the
   *  same is true for `<moq-watch>`); past the browser's context limit
   *  new ones start suspended — the `resume` below reactivates them,
   *  which the join gesture permits. */
  private wireAudio(d: Downlink): void {
    const ctx = d.audDecoder.out.context.peek();
    const root = d.audDecoder.out.root.peek();
    for (const n of d.nodes) {
      try {
        n.disconnect();
      } catch {
        // the context already went away with the nodes
      }
    }
    d.nodes = [];
    d.gain = null;
    d.analyser = null;
    d.levelData = null;
    if (!ctx || !root) return;
    // Browsers suspend AudioContexts until a user gesture has occurred;
    // the call was entered by walking (a gesture), but ask anyway.
    void ctx.resume().catch(() => {});
    const gain = ctx.createGain();
    gain.gain.value = d.muted ? 0 : 1;
    gain.connect(ctx.destination);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    root.connect(gain);
    root.connect(analyser);
    d.nodes = [gain, analyser];
    d.gain = gain;
    d.analyser = analyser;
    d.levelData = new Uint8Array(analyser.frequencyBinCount);
    if (__CAMPFIRE_DEBUG__) {
      try {
        this.attachRecorder(d, ctx, root);
      } catch (e) {
        // The recorder must never break the audio graph: a bug there
        // would surface as audio flatline, not a test failure.
        console.warn(`[recorder] attach failed: ${e}`);
      }
    }
  }

  /** E2e audio-quality recorder (the `build:e2e` client only; the audio
   *  intelligibility test in tools/e2e/moq.js drives it): when the page
   *  sets `window.__campfire_record = true`, tap this downlink's decoder
   *  root through a ScriptProcessor and accumulate PCM until the sample
   *  budget is met (default 8 s), then `window.__campfire_audio_capture(
   *  id)` hands `{rate, base64}` to the harness. Re-attached on every
   *  `wireAudio` (the re-announce pulse rebuilds the audio graph, and a
   *  recorder left on the old root would silently stop filling);
   *  accumulated samples live in the page hook, so they survive a
   *  downlink teardown. Inert in the production bundle. */
  private attachRecorder(d: Downlink, ctx: AudioContext, root: AudioNode): void {
    if (!window.__campfire_record || !window.__campfire_audio_data) return;
    window.__campfire_wire_count = (window.__campfire_wire_count ?? 0) + 1;
    window.__campfire_attach_count = (window.__campfire_attach_count ?? 0) + 1;
    const maxSamples = Math.ceil(
      (ctx.sampleRate * (window.__campfire_record_ms ?? 8000)) / 1000,
    );
    const store = window.__campfire_audio_data[d.id];
    if (store) {
      const filled = store.chunks.reduce((n, c) => n + c.length, 0);
      if (filled >= maxSamples) return; // done
    } else {
      window.__campfire_audio_data[d.id] = {
        rate: ctx.sampleRate,
        chunks: [],
      };
    }
    let proc = d.recorderProc;
    // The decoder rebuilds its AudioContext on a rewire; a tap from the
    // old context cannot connect to the new root (cross-context connect
    // throws) — drop it and make a fresh one. Its already-recorded
    // samples live in the page-hook store.
    if (proc && proc.context !== ctx) {
      try {
        proc.disconnect();
      } catch {
        // the old context already went away
      }
      proc = null;
      d.recorderProc = null;
    }
    if (!proc) {
      // ScriptProcessorNode is deprecated but exactly right here: an
      // audio-worklet would need the module-source dance, and this is
      // the debug build only. Pushed onto d.nodes, so a rewire
      // disconnects it and the re-attach below reconnects it.
      proc = ctx.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = (e) => {
        const self = d.recorderProc;
        if (!self) return;
        const s = window.__campfire_audio_data?.[d.id];
        if (!s) return;
        const filled = s.chunks.reduce((n, c) => n + c.length, 0);
        if (filled >= maxSamples) return;
        s.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
        const now = s.chunks.reduce((n, c) => n + c.length, 0);
        if (now >= maxSamples) {
          self.onaudioprocess = null;
          window.__campfire_record_done![d.id] = true;
          try {
            self.disconnect(ctx.destination);
          } catch {
            // already gone with the context
          }
        }
      };
      d.recorderProc = proc;
      root.connect(proc);
      proc.connect(ctx.destination);
      d.nodes.push(proc);
    } else {
      // Re-attach to the new root (the rewire above disconnected it).
      try {
        proc.disconnect();
      } catch {
        // already gone with the context
      }
      root.connect(proc);
      proc.connect(ctx.destination);
    }
  }

  /** Push each participant's audio level (0-255, the average of the
   *  analyser's frequency bins) to the UI at 10 Hz. Runs while the
   *  session is up; downlinks without a wired audio graph are skipped. */
  private startLevelPoll(): void {
    if (this.levelTimer !== null) return;
    this.levelTimer = window.setInterval(() => {
      for (const [id, d] of this.downlinks) {
        const a = d.analyser;
        const data = d.levelData;
        if (!a || !data) continue;
        a.getByteFrequencyData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i];
        this.onLevel?.(id, sum / data.length);
      }
    }, 100);
  }

  /** Debounce the re-announce pulse: a re-route surfaces as several
   *  catalog/consumer changes in a short window; one pulse is enough. */
  private schedulePulse(d: Downlink): void {
    // BISECT (audio-flatline root cause): the harness can disable the
    // pulse entirely to test whether the re-route alone kills the audio.
    if (
      (globalThis as { __CAMPFIRE_NOPULSE__?: boolean }).__CAMPFIRE_NOPULSE__
    )
      return;
    if (d.pulseTimer !== null) window.clearTimeout(d.pulseTimer);
    d.pulseTimer = window.setTimeout(() => {
      d.pulseTimer = null;
      this.pulseDownlink(d);
    }, 250);
  }

  /** Force the downlink's subscriptions to re-open on the broadcast's
   *  current consumer (the re-announce guard, plan 3). Toggle the decoder
   *  `enabled` gates off, then restore them on the next macrotask — the
   *  off→on edge re-runs each decoder's subscribe effect, which closes the
   *  (dead) subscription and re-subscribes the same track. The off window
   *  is covered by the playback buffer (audio keeps playing) and the
   *  canvas keeps its last frame. Audio is pulsed only when its track is
   *  actually resolved, so a pulse racing the first settle can't strand
   *  the audio gate off. */
  private pulseDownlink(d: Downlink): void {
    if (this.downlinks.get(d.id) !== d) return; // torn down meanwhile
    d.camEnabled.set(false);
    d.scrEnabled.set(false);
    if (d.audSource.out.track.peek() === "a") d.audEnabled.set(false);
    window.setTimeout(() => {
      if (this.downlinks.get(d.id) !== d) return;
      d.camEnabled.set(d.camSource.out.track.peek() === "v");
      d.scrEnabled.set(d.scrSource.out.track.peek() === "s");
      d.audEnabled.set(true);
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
    d.audDecoder.close();
    d.camSource.close();
    d.scrSource.close();
    d.audSource.close();
    for (const n of d.nodes) {
      try {
        n.disconnect();
      } catch {
        // already gone
      }
    }
    d.nodes = [];
    d.analyser = null;
    d.levelData = null;
    d.recorderProc = null;
    d.sync.close();
    d.audSync.close();
    d.broadcast.close();
    d.scrBroadcast.close();
  }

  /** Playback delay behind the live edge, ms, on the given medium's clock
   *  (audio: the conversational metric — see AUDIO_DELAY_MS; video: the
   *  camera/screen clock — see VIDEO_DELAY_MS). The wire media timestamps
   *  are the publisher's `performance.now()` (page uptime), so
   *  `out.reference` (viewer-now minus frame-ts) bakes in the offset
   *  between the two pages' load times. The root catalog carries the
   *  real mapping instead: `clock.wall` is PTS zero in `timescale` units
   *  since the moq epoch, so a frame's wall time is `wall + timestamp`,
   *  directly comparable to our own wall clock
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
   *  §9.1). */
  private delayOf(d: Downlink, sync: Watch.Sync, playoutTs?: number | null): number {
    const fallback = () =>
      Number(sync.out.reference.peek() ?? 0) + Number(sync.out.delay.peek());
    const ts = playoutTs ?? sync.out.timestamp.peek();
    if (ts === undefined) return fallback();
    const clock = d.broadcast.out.catalog.peek()?.clock;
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

  private viewOf(d: Downlink): DownlinkView {
    return {
      status: this.statusOf(d),
      canvas: d.canvas,
      screenCanvas: d.screenCanvas,
      frames: d.camDecoder.out.stats.peek()?.frameCount ?? 0,
      screenFrames: d.scrDecoder.out.stats.peek()?.frameCount ?? 0,
      audioBytes: d.audDecoder.out.stats.peek()?.bytesReceived ?? 0,
      delay: this.delayOf(d, d.audSync, d.audDecoder.out.timestamp.peek()),
      videoDelay: this.delayOf(d, d.sync, d.camDecoder.out.timestamp.peek()),
      jitter: Number(d.audSync.out.jitter.peek()),
      width: d.canvas.width,
      height: d.canvas.height,
    };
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

  /** Refresh the e2e downlink hook (the `build:e2e` client only, C14).
   *  Production is signal-driven (see add) and never calls
   *  this. */
  private refreshDownlinks(): void {
    if (!__CAMPFIRE_DEBUG__) return;
    const down: Record<string, MoqDownHook> = {};
    for (const [id, d] of this.downlinks) {
      const v = this.viewOf(d);
      down[id] = {
          status: v.status,
          frames: v.frames,
          screenFrames: v.screenFrames,
          audioBytes: v.audioBytes,
          delay: v.delay,
          videoDelay: v.videoDelay,
          jitter: v.jitter,
          bufferedMs: this.bufferedMsOf(d),
          camTrack: d.camSource.out.track.peek(),
          audTrack: d.audSource.out.track.peek(),
          audEnabled: d.audEnabled.peek(),
          audStalled: d.audDecoder.out.stalled.peek(),
          audRoot: d.audDecoder.out.root.peek() !== undefined,
          audCtx: d.audDecoder.out.context.peek()?.state ?? null,
          audCtxTime: d.audDecoder.out.context.peek()?.currentTime ?? null,
          audClock: d.audDecoder.out.timestamp.peek() ?? null,
          audBuf: d.audDecoder.out.buffered.peek() ?? null,
          syncTs: d.audDecoder.sync.out.timestamp.peek() ?? null,
          syncMaxAge: d.audDecoder.sync.out.maxAge.peek() ?? null,
          mainStatus: d.broadcast.out.status.peek(),
          scrStatus: d.scrBroadcast.out.status.peek(),
          ...this.diagOf(d),
      };
    }
    window.__campfire_moq_down = down;
  }

  /** The audio ring's backlog in ms: the total span of buffered media.
   *  E2e/diagnostic only (the catch-up test asserts it drains back to the
   *  delay floor after a spike). */
  private bufferedMsOf(d: Downlink): number {
    let ms = 0;
    for (const r of d.audDecoder.out.buffered.peek() ?? []) ms += r.end - r.start;
    return ms;
  }

  /** Per-tick loss/diagnostic diff for one downlink (e2e hook only —
   *  refreshDownlinks is the sole caller, at 1 Hz). Detects, cumulatively:
   *  new holes in the decoded-audio timeline (dropped groups), backwards
   *  playhead jumps (re-anchors), and stalled-flag rises while live
   *  (underruns). A hole is counted once; the interval list keeps the
   *  same hole from re-counting on later ticks. */
  private diagOf(d: Downlink): Pick<
    MoqDownHook,
    "gaps" | "gapMs" | "reanchors" | "underruns" | "audioDelayTarget"
  > {
    const clock = d.audDecoder.out.timestamp.peek() ?? null;
    if (clock !== null && d.diagLastClock !== null) {
      if (clock < d.diagLastClock - 50) d.diagReanchors++;
    }
    d.diagLastClock = clock;
    const stalled = d.audDecoder.out.stalled.peek();
    if (stalled && !d.diagLastStalled && this.statusOf(d) === "live") {
      d.diagUnderruns++;
    }
    d.diagLastStalled = stalled;
    // Holes: a gap between consecutive buffered ranges that was not
    // there last tick. Counted once (the interval persists until the
    // ranges on one side are consumed).
    const ranges = d.audDecoder.out.buffered.peek() ?? [];
    const holes: { start: number; end: number }[] = [];
    for (let i = 1; i < ranges.length; i++) {
      const gap = ranges[i].start - ranges[i - 1].end;
      if (gap > 30) holes.push({ start: ranges[i - 1].end, end: ranges[i].start });
    }
    for (const h of holes) {
      const seen = d.diagHoles.some(
        (p) => Math.abs(p.start - h.start) < 10 && Math.abs(p.end - h.end) < 10,
      );
      if (!seen) {
        d.diagGaps++;
        d.diagGapMs += h.end - h.start;
      }
    }
    d.diagHoles = holes;
    return {
      gaps: d.diagGaps,
      gapMs: Math.round(d.diagGapMs),
      reanchors: d.diagReanchors,
      underruns: d.diagUnderruns,
      audioDelayTarget: Number(d.audDelaySig.peek()),
    };
  }
}
