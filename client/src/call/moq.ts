//! MoQ call session — the VIDEO session (docs/arch/moq-sfu.md):
//! one session per call, both directions.
//!
//! One `@moq/net` connection on `/moq/{ticket}` carries the uplink (our
//! `call/<room>/<user-id>.hang` broadcast: rendition `v` = camera, plus
//! the screen share on its own `*.screen.hang`) and every video
//! downlink. The AUDIO direction rides its own session (audio.ts,
//! `AudioCall` — the audio/video connection split,
//! docs/dev/latency-optimization.md §11): a separate QUIC connection
//! whose congestion window is never shared with the screen-share
//! upload, because browsers cannot prioritize streams inside one
//! WebTransport session. This file owns the session and the uplink
//! (capture/encode, the bandwidth allocator, the ~1 Hz stats poll);
//! the video downlinks (one `@moq/watch` pipeline per participant:
//! Broadcast → Video Source/Decoder/Renderer → canvas) plus their
//! watchdog live in `downlink.ts` (a `DownlinkManager` per call); shared
//! types in `types.ts`.
//!
//! Every participant's session is wired into the call's SFU origin
//! (server side, `crates/campfire-server/src/moq/fanout.rs`), so a
//! participant's hang becomes visible in our table as soon as it is
//! announced; the downlinks wait for that announcement before subscribing.
//!
//! Wire note: our h3 stack never negotiates a WebTransport subprotocol
//! (`:protocol` must be exactly `webtransport` or `connect-udp`), so the
//! session's `protocol` is `""` and `@moq/net` takes its browser-compat
//! path: the legacy in-band SETUP exchange, landing on moq-lite-02 — the
//! same wire the Rust spike negotiates. Any non-empty `protocols` list
//! would make Chromium send a `:protocol` the server cannot parse, which
//! drops the CONNECT silently; it must stay absent (`undefined`).

import * as Net from "@moq/net";
import * as Publish from "@moq/publish";
import { Signal } from "@moq/signals";
import { DownlinkManager } from "./downlink";
import { setSessionHook } from "./hook";
import { videoBudget, type VideoBudget } from "./budget";

import type {
  MoqCallOpts,
  MoqDownHook,
  MoqSession,
  DownlinkView,
} from "./types";
// Re-export the shared types so existing imports (`./moq`) keep working.
export type {
  MoqCallOpts,
  MoqDownHook,
  MoqDebugInfo,
  MoqSession,
  DownlinkStatus,
  DownlinkView,
} from "./types";

/** The video encoder's pixel budget: 320x240 by design (one tile-sized
 *  rendition for everyone, loss-reordering §5), overridable by the e2e
 *  harness. */
const videoMaxPixels = (): number =>
  (__CAMPFIRE_DEBUG__ && window.__campfire_video_maxpx) || 320 * 240;

/** The encode size the library's video encoder derives from a capture of
 *  `width × height` under a `maxPixels` budget (its #runDimensions: one
 *  ratio shrink, then both dimensions floored to a multiple of 16).
 *  Feeding the encoder frames of exactly this size makes it pass them
 *  through 1:1, so its config — and the catalog's codec/description —
 *  cannot change when the camera does. */
function encodeSize(
  width: number,
  height: number,
  maxPixels: number,
): { width: number; height: number } {
  const ratio = Math.min(Math.sqrt(maxPixels / (width * height)), 1);
  return {
    width: Math.max(16, 16 * Math.floor((width * ratio) / 16)),
    height: Math.max(16, 16 * Math.floor((height * ratio) / 16)),
  };
}

/** Wrap a camera's frames as a frame source whose every frame is exactly
 *  `size` (contain-fit, letterboxed onto black).
 *
 *  The point is stability: the library's video encoder derives its config
 *  from the frames it sees, and a config change rewrites the catalog
 *  (codec/description) → receivers rebuild their whole decoder pipeline →
 *  the SFU cancels and re-anchors the publish streams mid-flight
 *  ("stream has been aborted by remote server"). On real hardware that
 *  churn can wedge the call outright — the camera-switch bug (a real
 *  camera also re-probes the codec, and a failed hardware reconfigure
 *  closes the encoder fatally). Constant geometry makes a device switch
 *  invisible to the transport: same encode size, same codec, same
 *  catalog, and the receivers' decoders just keep decoding new pixels.
 *
 *  The output pixel format is canonicalized too, for the same reason:
 *  every frame is drawn through a 2d canvas, so the encoder always sees
 *  BGRA regardless of what the camera natively delivers (typically
 *  I420). Copying a right-sized frame through would preserve its native
 *  format — and a swap between a same-size camera (copy, I420) and a
 *  different-size one (canvas, BGRA) would flip the encoder's input
 *  format mid-call: another re-probe, another catalog rewrite, the same
 *  churn this scaler exists to prevent.
 *
 *  Timestamps are rewritten onto the shared `performance.now() * 1000`
 *  epoch (the FrameSource contract): the capture passes a "frames" source
 *  through unrewritten, but a raw MediaStreamTrackProcessor stamps capture
 *  time — the audio worklet and the <video> fallback share the wall-clock
 *  epoch, and a/v sync depends on it. */
function scaledVideoSource(
  frames: ReadableStream<VideoFrame>,
  size: { width: number; height: number },
  fps: number,
): Publish.Video.FrameSource {
  let canvas: OffscreenCanvas | null = null;
  frames = frames.pipeThrough(
    new TransformStream<VideoFrame, VideoFrame>({
      transform: (frame, controller) => {
        const timestamp = performance.now() * 1000;
        // Contain-fit: a swapped-in camera keeps its own aspect; the
        // leftover space stays black, like a tile letterboxing it. A
        // right-sized frame pays a same-size draw — cheap, and it keeps
        // the output format canonical (see the format note above).
        canvas ??= new OffscreenCanvas(size.width, size.height);
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("2d context unavailable for camera scaling");
        const scale = Math.min(
          size.width / frame.displayWidth,
          size.height / frame.displayHeight,
        );
        // Even dimensions keep the encoder's chroma subsampling happy.
        const w = Math.max(2, Math.round(frame.displayWidth * scale) & ~1);
        const h = Math.max(2, Math.round(frame.displayHeight * scale) & ~1);
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, size.width, size.height);
        ctx.drawImage(frame, (size.width - w) / 2, (size.height - h) / 2, w, h);
        controller.enqueue(new VideoFrame(canvas, { timestamp }));
        frame.close();
      },
    }),
  );
  return { frames, frameRate: fps };
}

/** A live call session: the MoQ connection plus both media directions. */
export class MoqCall {
  /** The negotiated wire version ("" until the session is established). */
  version = "";

  /** Roster size (us included) — the uplink budget tier (P1.3, budget.ts)
   *  is read from it at encoder-build time (start, screen share); the
   *  manager keeps it current via add/removeParticipant. */
  private rosterSize = 1;
  /** The budget the camera encoder was built with: its frame rate is the
   *  one every camera source on this call paces at (swap, test frames),
   *  whatever the roster does afterwards. */
  private cameraBudget: VideoBudget | null = null;

  private session: MoqSession | null = null;
  private origin: Net.Origin.Producer | null = null;
  private broadcast: Publish.Broadcast | null = null;
  /** The uplink hang path without its `.hang` suffix (`call/<room>/<id>`).
   *  The screen share publishes under `<base>.screen.hang` (separate
   *  broadcast: starting/stopping a share must not mutate the camera/mic
   *  hang's catalog — a catalog change re-announces the hang and the SFU
   *  re-routes it, which kills the receivers' existing v/a subscriptions;
   *  issues.md "screenshare broken"). */
  private baseName = "";
  /** Uplink screen broadcast (its own hang, one `s` rendition); null when
   *  not sharing. */
  private screenBroadcast: Publish.Broadcast | null = null;
  private videoCapture: Publish.Video.Capture | null = null;
  private videoEncoder: Publish.Video.Encoder | null = null;
  /** Live-switchable camera source: a `Signal` passed as the Capture's
   *  `source` is stored as-is (`getter` reuses an existing readable), so
   *  `set(source)` re-runs only the capture's frame pipeline. The
   *  rendition, its net track producer and the catalog keep their
   *  identity — receivers never see the device swap. Closing/rebuilding
   *  the encoder instead would update the hang's catalog AND (the
   *  broadcast's rendition-map effect) re-create every rendition's net
   *  track, including audio: receivers' v/a subscriptions abort
   *  ("stream has been aborted by remote server") and the video side
   *  has no watchdog to recover — the conversation dies.
   *
   *  The source is usually a `FrameSource` (`scaledVideoSource`) whose
   *  frames all carry the call's fixed encode geometry — a real camera
   *  switch cannot move the encoder's config, which is the other half of
   *  the fix (a geometry change re-probes the codec, rewrites the
   *  catalog's description and makes receivers re-subscribe mid-call). */
  private videoSource: Signal<Publish.Video.Source> | null = null;
  /** The fixed encode geometry every camera source is scaled to (the
   *  first camera's size, `encodeSize`-capped); null when the first
   *  camera's settings were unreadable and swaps pass tracks raw. */
  private videoSize: { width: number; height: number } | null = null;
  /** Cancels the synthetic-frame pump (`testSwapFrames`), set while it is
   *  the active camera source. */
  private framePumpCancel: (() => void) | null = null;
  /** Uplink camera rendition gate (camera off → omitted from the catalog).
   *  The screen has its own hang, so toggling this only churns the
   *  camera hang's catalog — it never touches the screen rendition, so
   *  the screen-share re-announce regression stays fixed. */
  private videoEnabled: Signal<boolean> | null = null;
  /** Uplink screen capture/encoder (its own hang, one `s` rendition);
   *  null when not sharing. */
  private screenCapture: Publish.Video.Capture | null = null;
  private screenEncoder: Publish.Video.Encoder | null = null;
  /** Uplink bandwidth estimate (bps, issues.md "videostreams should scale
   *  to throughput"): the congestion controller's `estimatedSendRate`, or
   *  measured `bytesSent` throughput when the browser omits the field
   *  (Chrome gates `getStats()` behind `WebTransportStats`, 573538454).
   *  Feeds the allocator the video encoders reserve against; `undefined`
   *  tells them "no opinion, hold your rate". */
  private estimate = new Signal<number | undefined>(undefined);
  /** Divides the estimate between the camera and screen renditions (both
   *  video kind, one priority tier, max-min fair split). */
  private allocator: Net.Bandwidth.Allocator | null = null;
  /** ~1 Hz poll timer for `session.stats()`; null when the session is down. */
  private statTimer: number | null = null;
  /** Last `bytesSent` sample and its wall-clock time (throughput fallback). */
  private lastBytesSent: number | null = null;
  private lastStatMs: number | null = null;
  /** Downlink side (one `@moq/watch` pipeline per participant, the stall
   *  watchdog, the adaptive audio delay — downlink.ts). Null until the
   *  session is connected; cleared on stop. */
  private downlinkMgr: DownlinkManager | null = null;
  /** Unexpected session death (the manager restarts with a fresh ticket). */
  private onEnded?: () => void;
  /** Set by a clean `stop()`: `closed` then reports nothing to `onEnded`. */
  private cleanStop = false;
  /** The call UI's log line (the screen-share diagnostics ride it too). */
  private onLog: (text: string) => void;
  /** The screen-share track (telemetry target of the ~1 Hz stats poll).
   *  Null when not sharing. */
  private screenTrack: MediaStreamTrack | null = null;
  /** Screen-freeze diagnostics (the "screenshare freezes" bug): last
   *  sampled capture/encode counters and the seconds each has been
   *  frozen. A frozen capture counter means the browser stopped
   *  delivering screen frames; a frozen encoder counter with capture
   *  alive means the encode/publish pipeline is stuck. */
  private lastScreenCaptured: number | null = null;
  private lastScreenEncoded: number | null = null;
  private screenCaptureStallSeconds = 0;
  private screenEncodeStallSeconds = 0;
  /** Rolling 5 s window for the periodic screen-share info line (the
   *  "looks low-res" triage): encoded frames/bytes at the last sample.
   *  Null until the first sample. */
  private screenSampleFrames: number | null = null;
  private screenSampleBytes: number | null = null;
  private screenSampleCount = 0;
  /** Unsubscribe from the screen encoder's resolved-config signal
   *  (released in stopScreen so the closed encoder holds no callback). */
  private screenResolvedUnsub: (() => void) | null = null;

  private constructor(opts: { onLog: (text: string) => void; onEnded?: () => void }) {
    this.onLog = opts.onLog;
    this.onEnded = opts.onEnded;
  }

  /** Open the session and start the uplink. Rejects if the session cannot
   *  be established or the stream has no usable track. */
  static async start(opts: MoqCallOpts): Promise<MoqCall> {
    const call = new MoqCall(opts);
    setSessionHook("video", { url: opts.url, name: opts.name, version: null, state: "starting", error: null });
    try {
      const origin = new Net.Origin.Producer();
      const table = origin.consume();
      // TS's DOM lib has no `protocols` field, but Chromium sends the list
      // when it is set — and our h3 stack cannot parse it, so it must be
      // absent. `undefined` in the library's options spread removes the
      // default list.
      const webtransport = {
        protocols: undefined,
      } as Net.Connection.ConnectProps["webtransport"];
      // One session, both directions: `publish` serves our origin's
      // broadcasts, `consume` feeds the peer's announced broadcasts (the
      // other participants' hangs) into the same table.
      const session = await Net.Connection.connect({
        url: new URL(opts.url),
        webtransport,
        websocket: { enabled: false },
        // Our SFU announces the call's hangs on the shared per-call
        // origin (the spike relies on the same announcements).
        discovery: true,
        publish: table,
        consume: origin,
      });
      call.session = session;
      call.origin = origin;
      call.version = session.version;
      call.baseName = opts.name.replace(/\.hang$/, "");
      // The downlink side (one @moq/watch pipeline per participant, the
      // stall watchdog, the adaptive audio delay; downlink.ts) runs on the
      // same session/origin.
      call.downlinkMgr = new DownlinkManager(
        session,
        origin,
        opts.room,
        opts.onDownlinkChange,
      );
      // Uplink scaling (issues.md "videostreams should scale to
      // throughput"): one allocator per session. The camera and screen
      // encoders reserve their bitrate ceilings on it; the ~1 Hz stats
      // poll below feeds it the transport's send-rate estimate, so the
      // two video renditions share the uplink instead of each targeting
      // all of it. Audio is fixed-bitrate and does not reserve.
      const allocator = new Net.Bandwidth.Allocator(call.estimate);
      call.allocator = allocator;

      const broadcast = new Publish.Broadcast({
        origin,
        name: Net.Path.from(opts.name),
        enabled: true,
        announce: true,
      });
      call.broadcast = broadcast;

      call.rosterSize = opts.participants ?? 1;
      const video = opts.stream.getVideoTracks()[0];
      if (video) {
        call.buildVideo(video);
      }
      if (!call.videoEncoder) {
        throw new Error("no video track to publish");
      }

      setSessionHook("video", {
        version: session.version,
        state: "live",
        error: null,
      });
      opts.onLog(`moq call live (${session.version} → ${opts.name})`);
      // Surface an unexpected session death (network drop, server close);
      // a clean stop() is expected and says nothing.
      void session.closed.then((err) => {
        if (err && call.session === session && !call.cleanStop) {
          opts.onLog(`moq session closed: ${err.message}`);
          call.onEnded?.();
        }
      });
      // Uplink scaling: sample the transport's send-rate estimate at
      // ~1 Hz into the allocator the video encoders reserve against.
      call.startStatsPoll(session);
      return call;
    } catch (err) {
      call.stop();
      const msg = String(err);
      setSessionHook("video", { state: "failed", error: msg });
      throw new Error(`moq call failed: ${msg}`, { cause: err });
    }
  }

  /** Build the camera capture + encoder for `track` on the call's
   *  broadcast. Config identical across rebuilds — a device swap must not
   *  silently change rendition settings. */
  private buildVideo(track: MediaStreamTrack): void {
    if (!this.broadcast) return;
    // Participant-adaptive budget (P1.3, budget.ts): fixed for the whole
    // call — the camera encoder is never rebuilt, and a live retune is
    // catalog churn (see the NOTE below).
    const budget = videoBudget(this.rosterSize);
    this.cameraBudget = budget;
    // Fixed encode geometry for the whole call: the FIRST camera's size,
    // capped exactly the way the encoder caps any source (encodeSize —
    // maxPixels, 16-aligned). Every camera (the first included) is scaled
    // to it, so the encoder sees a constant size forever and never
    // re-probes/reconfigures — the catalog's codec/description stay
    // stable across device switches (scaledVideoSource for the why).
    // Falls back to passing the track raw when its settings are
    // unreadable (a resize never happened in that world either).
    const settings = track.getSettings();
    const size =
      settings.width && settings.height
        ? encodeSize(settings.width, settings.height, videoMaxPixels())
        : null;
    this.videoSize = size;
    const source = new Signal(
      size
        ? scaledVideoSource(
            new MediaStreamTrackProcessor({ track }).readable,
            size,
            budget.frameRate,
          )
        : (track as Publish.Video.StreamTrack),
    );
    this.videoSource = source;
    const capture = new Publish.Video.Capture({
      source,
    });
    this.videoCapture = capture;
    // Camera-off gate: `videoEnabled` false omits the `v` rendition from
    // the catalog, so a camera-off peer stops delivering video promptly
    // (the receiver's `v` subscription aborts) and re-enabling re-announces
    // the rendition. The manager drives this from the camera toggle; the
    // track's `enabled` is also synced for the local PiP preview.
    const videoEnabled = new Signal(true);
    this.videoEnabled = videoEnabled;
    this.videoEncoder = new Publish.Video.Encoder("v", {
      broadcast: this.broadcast,
      capture,
      enabled: videoEnabled,
      // The allocator divides the uplink estimate between the video
      // renditions; the encoder caps its resolved bitrate at the
      // granted slice (advisory: the transport sheds whatever excess
      // slips through).
      bandwidth: this.allocator ?? undefined,
      config: {
        // One rendition for everyone (loss-reordering §5.3, simplified
        // after the black-tile finding: the ladder's low rung never got
        // frame data through the shared capture). Tile-sized by design:
        // pixels × fps × bitrate is what the software pipeline scales
        // with (latency-optimization §9.2), and the 2 s keyframes halve
        // the per-second full-frame flights that stall the audio
        // streams. The e2e harness can override maxPixels (320x240).
        // frameRate/maxBitrate are the build-time budget tier (budget.ts):
        // the scaler above paces at the same fps.
        maxPixels: videoMaxPixels(),
        frameRate: budget.frameRate,
        maxBitrate: budget.camera,
        keyframeInterval: Net.Time.Milli(2000),
      },
    });
  }
  // NOTE (scaling, docs/dev/loss-reordering.md §5): call-size-dependent
  // encoder *retuning* was attempted twice and reverted twice. Any config
  // change that moves the bitrate rewrites the catalog → re-announce →
  // the SFU re-routes → every participant's subscriptions AND publish
  // streams abort and re-anchor. Firing that on join/leave (exactly when
  // N grows) churns all N clients simultaneously and wedged a 3-tab call.
  // A two-rung ladder (v + vl, subscriber-side switching) was tried next
  // and also rolled back: the low rung never got frames through the
  // shared capture (black tiles for every vl subscriber). What stands is
  // the simplification: ONE tile-sized rendition for everyone — that is
  // what bounds per-participant cost.

  /** Swap the camera mid-call WITHOUT touching the broadcast: the new
   *  track rides the existing capture's live source signal, so the
   *  rendition, its net track producer and the catalog all keep their
   *  identity — receivers keep their subscriptions and see the new
   *  camera within a frame or two. Rebuilding the encoder (the old
   *  behavior) mutated the hang's catalog and re-created every
   *  rendition's net track, aborting receivers' v/a subscriptions
   *  ("stream has been aborted by remote server"); video has no
   *  watchdog to recover from that. The new camera is also scaled onto
   *  the call's fixed encode geometry (`scaledVideoSource`): without
   *  that, a different-resolution/aspect camera moves the encoder's
   *  config, which rewrites the catalog's description and makes every
   *  receiver rebuild its decoder pipeline mid-call — the real-device
   *  half of the same bug. */
  /** Toggle the camera rendition's catalog presence (camera off → the `v`
   *  rendition is omitted, so receivers' `v` subscriptions abort and their
   *  decoded-frame count plateaus; camera on → it is re-announced). The
   *  screen rendition lives on its own hang and is untouched. */
  setVideoEnabled(on: boolean): void {
    this.videoEnabled?.set(on);
  }
  swapVideo(track: MediaStreamTrack): void {
    if (this.videoSource && this.videoCapture && this.cameraBudget) {
      // Scale the new camera onto the call's fixed encode geometry — the
      // encoder cannot tell a device switch happened (swap comment) — at
      // the call's built frame rate (the encoder's config, not today's
      // roster).
      const size = this.videoSize;
      this.videoSource.set(
        size
          ? scaledVideoSource(
              new MediaStreamTrackProcessor({ track }).readable,
              size,
              this.cameraBudget.frameRate,
            )
          : (track as Publish.Video.StreamTrack),
      );
    } else {
      // No uplink camera was built (a camera-less join): register the
      // rendition now. A catalog change on a live hang re-routes it and
      // receivers re-subscribe — the one-time cost of adding a camera.
      this.buildVideo(track);
    }
  }

  /** E2e (debug builds): replace the camera source with synthetic frames of
   *  `width × height` — a different native geometry than the live camera
   *  — routed through the same fixed-geometry scaler (`scaledVideoSource`).
   *  A real camera switch with different dimensions lands exactly like
   *  this: the catalog (codec + description + dimensions) must not move
   *  and the uplink streams must not abort. Returns false when there is
   *  no camera uplink to swap. A later `swapVideo` (switching back to a
   *  real camera) cancels the pump via the stream's cancel hook. */
  testSwapFrames(width: number, height: number): boolean {
    if (!this.videoSource || !this.videoSize || !this.cameraBudget) return false;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;
    let timer: number | undefined;
    let tickCount = 0;
    const pump = new ReadableStream<VideoFrame>({
      start: (controller) => {
        const tick = () => {
          tickCount++;
          ctx.fillStyle = `hsl(${tickCount % 360} 60% 40%)`;
          ctx.fillRect(0, 0, width, height);
          ctx.fillStyle = "#fff";
          ctx.fillRect((tickCount * 5) % width, height * 0.4, 10, 10);
          controller.enqueue(
            new VideoFrame(canvas, { timestamp: performance.now() * 1000 }),
          );
          timer = window.setTimeout(tick, 50);
        };
        tick();
      },
      cancel: () => window.clearTimeout(timer),
    });
    this.framePumpCancel?.();
    this.videoSource.set(
      scaledVideoSource(pump, this.videoSize, this.cameraBudget.frameRate),
    );
    this.framePumpCancel = () => window.clearTimeout(timer);
    return true;
  }

  /** Poll the transport's send-rate estimate into `estimate` at ~1 Hz
   *  (issues.md "videostreams should scale to throughput"). The transport
   *  has no event for the estimate, so it is sampled on a timer, skipping a
   *  tick while the previous snapshot is outstanding (the library's Reload
   *  does the same at 100 ms; 1 Hz is ample for a bitrate grant). Prefers
   *  the congestion controller's `estimatedSendRate`; when the browser
   *  omits it (Chrome gates `WebTransport.getStats()` behind the
   *  `WebTransportStats` runtime flag, Chromium 573538454) it falls back to
   *  measured `bytesSent` throughput — conservative: it reads below
   *  capacity while unsaturated, which keeps the grant tight, never loose.
   *  `getStats()` failures are swallowed by the library (empty snapshot);
   *  the estimate simply holds its last value. */
  private startStatsPoll(session: NonNullable<typeof this.session>): void {
    if (this.statTimer !== null) return;
    let pending = false;
    let samples = 0;
    let withRate = 0;
    let warned = false;
    const sample = async (): Promise<void> => {
      if (pending || this.session !== session) return;
      pending = true;
      try {
        const s = await session.stats();
        if (this.session !== session) return;
        const now = performance.now();
        let est: number | undefined = s.estimatedSendRate;
        if (est === undefined && s.bytesSent !== undefined) {
          if (this.lastBytesSent !== null && this.lastStatMs !== null) {
            const dtMs = now - this.lastStatMs;
            if (dtMs > 0 && s.bytesSent > this.lastBytesSent) {
              est = ((s.bytesSent - this.lastBytesSent) * 8 * 1000) / dtMs;
            }
          }
        }
        if (s.bytesSent !== undefined) this.lastBytesSent = s.bytesSent;
        this.lastStatMs = now;
        if (est !== undefined) this.estimate.set(est);
        samples++;
        if (s.estimatedSendRate !== undefined) withRate++;
        // Decide whether the fallback is in play: after ten samples without
        // the field, say so once (dev loop / e2e read this to confirm which
        // estimate source the test browser provides).
        if (!warned && samples >= 10 && withRate === 0) {
          warned = true;
          if (this.estimate.peek() !== undefined) {
            console.info(
              "campfire: WebTransport stats have no estimatedSendRate; uplink scaling uses measured bytesSent throughput",
            );
          }
        }
        if (__CAMPFIRE_DEBUG__) {
          setSessionHook("video", {
            stats: {
              estimatedSendRate: s.estimatedSendRate ?? null,
              bytesSent: s.bytesSent ?? null,
              estimate: est ?? null,
            },
            enc: {
              cam: this.videoEncoder?.out.stats.peek() ?? null,
              aud: null,
              audActive: null,
              scr: this.screenEncoder?.out.stats.peek() ?? null,
              scrActive: this.screenEncoder?.out.active.peek() ?? null,
            },
            cat: {
              v: this.videoEncoder?.out.catalog.peek() ?? null,
              a: null,
            },
          });
        }
        // Screen-freeze diagnostics (the "screenshare freezes" bug):
        // compare the browser's capture counter (the track's
        // `framesCaptured`/`framesSent`) with the encoder's output
        // counter, once per second. Frozen capture = the browser stopped
        // delivering screen frames (display change, capture device
        // wedged); frozen encoder output with capture alive = the
        // encode/publish pipeline is stuck. Both warn on the 3 s
        // transition and repeat every 10 s while the stall holds.
        this.pollScreenStall(session);
      } catch {
        // getStats() absent or failing: hold the last estimate.
      } finally {
        pending = false;
      }
    };
    void sample();
    this.statTimer = window.setInterval(() => void sample(), 1000);
  }

  /** One screen-freeze telemetry tick (called at ~1 Hz from the stats
   *  poll, sharing its 1 s cadence). Swallows every failure: the
   *  diagnostics must never take the call down. */
  private async pollScreenStall(session: NonNullable<typeof this.session>): Promise<void> {
    const track = this.screenTrack;
    const encoder = this.screenEncoder;
    if (!track || !encoder || this.session !== session) return;
    if (track.readyState === "ended") return;
    const encoded = encoder.out.stats.peek()?.frames ?? null;
    let captured: number | null = null;
    let st: {
      framesCaptured?: number;
      framesSent?: number;
      width?: number;
      height?: number;
    } | null = null;
    try {
      // TS's DOM lib omits MediaStreamTrack.getStats() (and its stats
      // type); both exist in every shipping browser (the capture-side
      // freeze telemetry relies on them). Read only the fields we need.
      st = (await (track as unknown as {
        getStats(): Promise<NonNullable<typeof st> | undefined>;
      }).getStats()) ?? null;
      if (this.session !== session || this.screenTrack !== track) return;
      captured = st?.framesCaptured ?? st?.framesSent ?? null;
    } catch {
      // getStats() unsupported/failing: encode-side telemetry only.
    }
    if (captured !== null) {
      this.screenCaptureStallSeconds =
        this.lastScreenCaptured !== null && captured === this.lastScreenCaptured
          ? this.screenCaptureStallSeconds + 1
          : 0;
      this.lastScreenCaptured = captured;
    }
    if (encoded !== null) {
      this.screenEncodeStallSeconds =
        this.lastScreenEncoded !== null && encoded === this.lastScreenEncoded
          ? this.screenEncodeStallSeconds + 1
          : 0;
      this.lastScreenEncoded = encoded;
    }
    const say = (n: number, msg: string): void => {
      // 3 s transition, then every 10 s while the stall holds.
      if (n >= 3 && (n === 3 || (n - 3) % 10 === 0)) {
        console.warn(`campfire: ${msg}`);
        this.onLog(msg);
      }
    };
    // Capture frozen: the browser is not delivering screen frames at
    // all (a display change or a wedged capture device).
    say(
      this.screenCaptureStallSeconds,
      `screen share: no captured frame for ${this.screenCaptureStallSeconds}s (framesCaptured=${captured ?? "?"}) — the browser stopped delivering screen frames`,
    );
    // Encoder frozen while capture is alive: the encode/publish pipeline
    // is stuck. Only meaningful while the encoder is demand-active —
    // with no subscriber attached it never encodes (demand gate), which
    // is normal in a one-participant call, not a stall.
    if (this.screenCaptureStallSeconds < 3 && encoder.out.active.peek()) {
      say(
        this.screenEncodeStallSeconds,
        `screen share: no encoded frame for ${this.screenEncodeStallSeconds}s (capture OK) — the encode/publish pipeline is stuck`,
      );
    }
    // Periodic info line (every 5 s, only while encoding for a viewer):
    // the EFFECTIVE encode — the encoder's resolved size + the measured
    // fps/Mbps — next to the capture's native size. The "looks low-res"
    // triage reads this in one place: a tiny capture size is the picker
    // (a window/tab chosen instead of the display, or the width cap not
    // landing); a small resolved size is the encoder's auto-sizing;
    // healthy size with low Mbps is the bitrate grant (bandwidth.ts / the
    // allocator slice).
    this.screenSampleCount++;
    const enc = encoder.out.stats.peek();
    if (enc && this.screenSampleCount % 5 === 0) {
      const cfg = encoder.out.resolved.peek();
      const fps =
        this.screenSampleFrames !== null ? (enc.frames - this.screenSampleFrames) / 5 : 0;
      const mbps =
        this.screenSampleBytes !== null ? ((enc.bytes - this.screenSampleBytes) * 8) / 5 / 1e6 : 0;
      // Skip the line while the demand gate is off (no viewer attached:
      // nothing to measure yet) — the first line comes with the first
      // encoded frame.
      if (fps > 0) {
        const cfgPart = cfg
          ? `encode ${cfg.width}×${cfg.height} @ ${((cfg.bitrate ?? 0) / 1e6).toFixed(1)} Mbps cfg`
          : "encode ?";
        console.info(
          `campfire: screen share: capture ${st?.width ?? "?"}×${st?.height ?? "?"} → ${cfgPart}, ${fps.toFixed(1)} fps, ${mbps.toFixed(2)} Mbps actual`,
        );
      }
      this.screenSampleFrames = enc.frames;
      this.screenSampleBytes = enc.bytes;
    }
  }

  /** Register the screen-share rendition `s` on its **own** hang
   *  (`<base>.screen.hang`, a separate broadcast). Keeping it off the
   *  camera hang is the fix: adding `s` to that hang's catalog would
   *  re-announce it, the SFU would re-route it, and the receivers'
   *  existing `v` subscription would die (issues.md "screenshare
   *  broken"). A distinct hang never mutates the main catalog. The
   *  receiver's screen gate (`scrEnabled`) follows the separate
   *  downlink broadcast. */
  startScreen(stream: MediaStream): void {
    if (this.screenEncoder || !this.origin || !this.baseName) return;
    const track = stream.getVideoTracks()[0];
    if (!track) return;
    const capture = new Publish.Video.Capture({
      source: track as Publish.Video.StreamTrack,
    });
    this.screenCapture = capture;
    // Freeze diagnostics: reset the stall counters and arm the track
    // telemetry (the ~1 Hz stats poll samples it).
    this.screenTrack = track;
    this.lastScreenCaptured = null;
    this.lastScreenEncoded = null;
    this.screenCaptureStallSeconds = 0;
    this.screenEncodeStallSeconds = 0;
    this.screenSampleFrames = null;
    this.screenSampleBytes = null;
    this.screenSampleCount = 0;
    const screen = new Publish.Broadcast({
      origin: this.origin,
      name: Net.Path.from(`${this.baseName}.screen.hang`),
      enabled: true,
      announce: true,
    });
    this.screenBroadcast = screen;
    this.screenEncoder = new Publish.Video.Encoder("s", {
      broadcast: screen,
      capture,
      enabled: true,
      // Shares the uplink estimate with the camera rendition (one
      // allocator, max-min fair split between the two video tracks).
      bandwidth: this.allocator ?? undefined,
      config: {
        // Screen content compresses well and its join is not the
        // camera's fast-start path (issues.md §10 T7 budget rides the
        // 1 s camera keyframe): 2 s keyframes halve the per-second
        // full-frame cost of what is usually a large, quiet surface.
        keyframeInterval: Net.Time.Milli(2000),
        // Screen capture is capped at 1920 wide / 30 fps (media.ts);
        // bound the encoder the same way so the auto-sizing and the
        // bandwidth grant have a ceiling and the frame source and the
        // config agree on the rate.
        frameRate: 30,
        maxPixels: 1920 * 1080,
        // Bitrate cap, same rationale as the camera's (a screen burst
        // must not eat the shared window the audio streams need); the
        // cap itself is the build-time budget tier (budget.ts).
        maxBitrate: videoBudget(this.rosterSize).screen,
      },
    });
    // Log what the encoder resolved (codec, size, rate) — the freeze
    // triage starts by knowing which path the screen actually takes
    // (a 1920×1080 hardware H.264/AV1 encode vs a software fallback
    // behave very differently when they stall).
    const logResolved = (r: VideoEncoderConfig | undefined): void => {
      if (!r) return;
      const msg = `screen encoder: ${r.codec} ${r.width}×${r.height}@${r.framerate} (max ${r.bitrate} bps)`;
      console.info(`campfire: ${msg}`);
      this.onLog(msg);
    };
    const resolved = this.screenEncoder.out.resolved;
    logResolved(resolved.peek());
    this.screenResolvedUnsub = resolved.subscribe(logResolved);
  }

  /** Unregister the screen rendition: close its hang so the SFU stops
   *  routing it and the receivers' screen gates go idle (no re-announce on
   *  the main hang). */
  stopScreen(): void {
    this.screenEncoder?.close();
    this.screenEncoder = null;
    this.screenCapture?.close();
    this.screenCapture = null;
    this.screenBroadcast?.close();
    this.screenBroadcast = null;
    this.screenTrack = null;
    this.lastScreenCaptured = null;
    this.lastScreenEncoded = null;
    this.screenCaptureStallSeconds = 0;
    this.screenEncodeStallSeconds = 0;
    this.screenSampleFrames = null;
    this.screenSampleBytes = null;
    this.screenSampleCount = 0;
    this.screenResolvedUnsub?.();
    this.screenResolvedUnsub = null;
  }

  /** Tear everything down and close the session. Idempotent. */
  stop(): void {
    this.cleanStop = true;
    this.downlinkMgr?.stop();
    this.downlinkMgr = null;
    this.stopScreen();
    this.videoEncoder?.close();
    this.videoEncoder = null;
    this.videoCapture?.close();
    this.videoCapture = null;
    this.videoSource = null;
    this.videoSize = null;
    this.framePumpCancel?.();
    this.framePumpCancel = null;
    this.broadcast?.close();
    this.broadcast = null;
    this.session?.close();
    this.session = null;
    this.origin?.close();
    this.origin = null;
    this.version = "";
    if (this.statTimer !== null) {
      window.clearInterval(this.statTimer);
      this.statTimer = null;
    }
    this.allocator?.close();
    this.allocator = null;
    this.estimate.set(undefined);
    this.lastBytesSent = null;
    this.lastStatMs = null;
    setSessionHook("video", { state: "stopped" });
  }

  /** Create (or reuse) the downlink pipeline for a participant (the
   *  downlink side, downlink.ts). */
  addParticipant(id: string): DownlinkView {
    this.rosterSize++;
    return this.downlinkMgr!.add(id);
  }

  /** The video side of the merged e2e downlink hook (the manager merges
   *  it with the audio session's snapshot; manager.ts
   *  `refreshMoqDownHook`). */
  snapshot(id: string): Partial<MoqDownHook> | null {
    return this.downlinkMgr?.snapshot(id) ?? null;
  }

  /** Remove a participant's downlink (they left the call). */
  removeParticipant(id: string): void {
    this.rosterSize = Math.max(1, this.rosterSize - 1);
    this.downlinkMgr!.remove(id);
  }

  /** Current state of a downlink, or null when none is wired. */
  view(id: string): DownlinkView | null {
    return this.downlinkMgr!.view(id);
  }

  /** The participant ids that currently have a downlink. */
  participantIds(): string[] {
    return this.downlinkMgr!.ids();
  }

  /** Whether a downlink is wired for the participant. */
  hasParticipant(id: string): boolean {
    return this.downlinkMgr!.has(id);
  }
}
