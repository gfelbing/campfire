//! MoQ call session (docs/arch/moq-sfu.md): one session per call,
//! both directions.
//!
//! One `@moq/net` connection on `/moq/{ticket}` carries the uplink (our
//! `call/<room>/<user-id>.hang` broadcast: renditions `v` = camera, `a` =
//! mic, `s` = screen while sharing) and every downlink. This file owns the
//! session and the uplink (capture/encode, the bandwidth allocator, the
//! ~1 Hz stats poll); the downlinks (one `@moq/watch` pipeline per
//! participant: Broadcast → Video Source/Decoder/Renderer → canvas, and
//! Audio Source/Decoder → a WebAudio graph into the speakers, tapped into
//! a MediaStream for the level meter) plus their watchdogs live in
//! `downlink.ts` (a `DownlinkManager` per call); shared types in
//! `types.ts`.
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
import { videoBudget, type VideoBudget } from "./budget";

import type {
  MoqCallOpts,
  MoqDebugInfo,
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

/** Write a patch into the e2e debug hook. No-op in the production bundle
 *  (C14): the hook only exists in the `build:e2e` client. */
function setHook(patch: Partial<MoqDebugInfo>): void {
  if (!__CAMPFIRE_DEBUG__) return;
  window.__campfire_moq = {
    url: "",
    name: "",
    version: null,
    state: "stopped",
    error: null,
    ...window.__campfire_moq,
    ...patch,
  };
}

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
  /** Uplink camera rendition gate (camera off → omitted from the catalog). */
  private videoEnabled: Signal<boolean> | null = null;
  private audioCapture: Publish.Audio.Capture | null = null;
  private audioEncoder: Publish.Audio.Encoder | null = null;
  /** Live-switchable mic source (see `videoSource`): swapping the device
   *  must not re-create the audio net track — every receiver's audio
   *  subscription would abort with it. The capture pins its output format
   *  (see `buildAudio`) so a real mic swap cannot move the audio catalog
   *  either. */
  private audioSource: Signal<Publish.Audio.StreamTrack> | null = null;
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

  private constructor(onEnded?: () => void) {
    this.onEnded = onEnded;
  }

  /** Open the session and start the uplink. Rejects if the session cannot
   *  be established or the stream has no usable track. */
  static async start(opts: MoqCallOpts): Promise<MoqCall> {
    const call = new MoqCall(opts.onEnded);
    setHook({ url: opts.url, name: opts.name, version: null, state: "starting", error: null });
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
        opts.onLevel,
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
      const audio = opts.stream.getAudioTracks()[0];
      if (video) {
        call.buildVideo(video);
      }
      if (audio) {
        call.buildAudio(audio);
      }
      if (!call.videoEncoder && !call.audioEncoder) {
        throw new Error("no video or audio track to publish");
      }

      setHook({ version: session.version, state: "live", error: null });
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
      setHook({ state: "failed", error: msg });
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
    const enabled = new Signal(true);
    this.videoEnabled = enabled;
    this.videoEncoder = new Publish.Video.Encoder("v", {
      broadcast: this.broadcast,
      capture,
      enabled,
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

  /** Build the mic capture + encoder for `track` (see `buildVideo`). */
  private buildAudio(track: MediaStreamTrack): void {
    if (!this.broadcast) return;
    const source = new Signal(track as Publish.Audio.StreamTrack);
    this.audioSource = source;
    const capture = new Publish.Audio.Capture({
      source,
      enabled: true,
      // Pin the capture format: a real mic swap creates a new
      // AudioContext whose rate defaults to the new device's reported
      // rate (e.g. 44.1 kHz), and the channel count defaults to the
      // mic's. Either moving changes the audio catalog (sampleRate /
      // numberOfChannels) → receivers rebuild their audio pipeline →
      // SFU churn mid-call. 48 kHz mono is the call standard (the
      // library resamples anyway; the worklet downmixes to the pinned
      // channel count with explicit channelCountMode).
      sampleRate: 48000,
      channelCount: 1,
    });
    this.audioCapture = capture;
    this.audioEncoder = new Publish.Audio.Encoder("a", {
      broadcast: this.broadcast,
      capture,
      enabled: true,
      // 60 ms of frames per group (3 × 20 ms). The stock default
      // (groupDuration 0) closes a group after every frame, and the
      // SFU opens one QUIC unidirectional stream per group — one
      // stream open + FIN per frame. Batching cuts that 3x. Frames
      // still stream out of the open group as they encode
      // (`readFrame()` on the watch side), so batching adds no
      // delivery wait; it only coarsens catch-up granularity (a
      // mid-group join replays up to 60 ms).
      // (docs/dev/latency-optimization.md §7 finding 2)
      groupDuration: Net.Time.Milli(60),
      // In-band FEC: the audio latency budget (AUDIO_DELAY_MS on the
      // downlink) has no room for retransmission, so a lost frame is
      // lost — FEC lets the decoder reconstruct it from the redundancy
      // of the following frames instead (docs/dev/latency-optimization.md
      // §2 step 1). Costs bitrate; worth it on lossy paths.
      codec: {
        mime: "opus",
        // 20 ms frames: two frames per 40 ms ring floor, gentle drain
        // ratio (excess/floor = 0.5), fewer encode/insert/publish
        // events; a lost frame is a 20 ms gap, reconstructed by FEC
        // (docs/dev/latency-optimization.md §8 finding 4).
        frameDuration: Net.Time.Milli(20),
        // 48 kbps: the stock 32 kbps starved the in-band FEC layer —
        // LBRR redundancy barely fits at 10 ms frames, so "lost"
        // frames were never reconstructed. 48 k gives the redundancy
        // room (docs/dev/latency-optimization.md §8 finding 2).
        bitrate: 48_000,
        useinbandfec: true,
        packetlossperc: 10,
      },
    });
  }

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
  swapVideo(track: MediaStreamTrack, on: boolean): void {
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
    // Re-apply the camera toggle so an off camera stays off across the
    // swap (the gate signal persists across device changes).
    this.videoEnabled?.set(on);
  }

  /** Swap the microphone mid-call (see `swapVideo`). */
  swapAudio(track: MediaStreamTrack): void {
    if (this.audioSource && this.audioCapture) {
      this.audioSource.set(track as Publish.Audio.StreamTrack);
    } else {
      this.buildAudio(track);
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
          setHook({
            stats: {
              estimatedSendRate: s.estimatedSendRate ?? null,
              bytesSent: s.bytesSent ?? null,
              estimate: est ?? null,
            },
            enc: {
              cam: this.videoEncoder?.out.stats.peek() ?? null,
              aud: this.audioEncoder?.out.stats.peek() ?? null,
              audActive: this.audioEncoder?.out.active.peek() ?? null,
            },
            cat: {
              v: this.videoEncoder?.out.catalog.peek() ?? null,
              a: this.audioEncoder?.out.catalog.peek() ?? null,
            },
          });
        }
      } catch {
        // getStats() absent or failing: hold the last estimate.
      } finally {
        pending = false;
      }
    };
    void sample();
    this.statTimer = window.setInterval(() => void sample(), 1000);
  }

  /** Gate the uplink camera rendition (camera off / auto voice-only: the
   *  rendition is omitted from the catalog, so subscribers stop receiving
   *  video instead of black frames). */
  setVideoEnabled(on: boolean): void {
    this.videoEnabled?.set(on);
  }

  /** Register the screen-share rendition `s` on its **own** hang
   *  (`<base>.screen.hang`, a separate broadcast). Keeping it off the
   *  camera/mic hang is the fix: adding `s` to that hang's catalog would
   *  re-announce it, the SFU would re-route it, and the receivers' existing
   *  `v`/`a` subscriptions would die (issues.md "screenshare broken"). A
   *  distinct hang never mutates the main catalog. The receiver's screen
   *  gate (`scrEnabled`) follows the separate downlink broadcast. */
  startScreen(stream: MediaStream): void {
    if (this.screenEncoder || !this.origin || !this.baseName) return;
    const track = stream.getVideoTracks()[0];
    if (!track) return;
    const capture = new Publish.Video.Capture({
      source: track as Publish.Video.StreamTrack,
    });
    this.screenCapture = capture;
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
        // Screen capture targets 15 fps (media.ts); bound it so the
        // auto-sizing and the bandwidth grant have a ceiling.
        frameRate: 15,
        // Bitrate cap, same rationale as the camera's (a screen burst
        // must not eat the shared window the audio streams need); the
        // cap itself is the build-time budget tier (budget.ts).
        maxBitrate: videoBudget(this.rosterSize).screen,
      },
    });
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
  }

  /** Tear everything down and close the session. Idempotent. */
  stop(): void {
    this.cleanStop = true;
    this.downlinkMgr?.stop();
    this.downlinkMgr = null;
    this.screenEncoder?.close();
    this.screenEncoder = null;
    this.screenCapture?.close();
    this.screenCapture = null;
    this.screenBroadcast?.close();
    this.screenBroadcast = null;
    this.videoEncoder?.close();
    this.videoEncoder = null;
    this.videoCapture?.close();
    this.videoCapture = null;
    this.videoSource = null;
    this.videoSize = null;
    this.framePumpCancel?.();
    this.framePumpCancel = null;
    this.audioEncoder?.close();
    this.audioEncoder = null;
    this.audioCapture?.close();
    this.audioCapture = null;
    this.audioSource = null;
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
    setHook({ state: "stopped" });
  }

  /** Create (or reuse) the downlink pipeline for a participant (the
   *  downlink side, downlink.ts). */
  addParticipant(id: string): DownlinkView {
    this.rosterSize++;
    return this.downlinkMgr!.add(id);
  }

  /** Remove a participant's downlink (they left the call). */
  removeParticipant(id: string): void {
    this.rosterSize = Math.max(1, this.rosterSize - 1);
    this.downlinkMgr!.remove(id);
  }

  /** Silent zone (README roadmap "Map enhancements"): mute this
   *  participant's downlink audio (their video keeps rendering). */
  setMuted(id: string, on: boolean): void {
    this.downlinkMgr!.setMuted(id, on);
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
