//! The audio session: the participant's dedicated WebTransport/QUIC
//! connection carrying **audio only** — the uplink mic hang
//! `call/<room>/<id>.a.hang` (rendition `a`) and, per participant, one
//! downlink audio pipeline (Broadcast → Audio Source/Decoder → a
//! WebAudio graph into the speakers).
//!
//! The split (docs/dev/latency-optimization.md §11): a browser cannot
//! prioritize streams inside a WebTransport session (the spec has no
//! per-stream priority for open streams and Chrome's `sendOrder` is a
//! no-op), and the SFU cannot re-prioritize open QUIC streams (h3 0.0.8,
//! crates/campfire-server/src/moq/h3wt.rs). The only hard priority a
//! browser can express is a **separate QUIC connection**: each connection
//! owns its own congestion window, so the audio connection is immune to
//! the screen-share uplink that used to crowd the same session's audio
//! (the delay degradation from a sharing participant).
//!
//! The hang is separate (a new `.a.hang`, not the `a` rendition moved
//! out of the existing hang) so the camera hang's catalog stays static
//! for the peer's whole call: starting/stopping a share, swapping
//! devices, toggling the camera never re-announces the audio hang —
//! catalog churn is the trap (§5: config change → re-announce → SFU
//! re-route → every subscription aborts).
//!
//! Both directions ride the same session (one audio connection per
//! participant). Timestamps use the same `performance.now()` epoch as
//! the video session (the hang root catalog's `clock` mapping is derived
//! from `performance.timeOrigin` per page), so the receiver's separate
//! audio/video playout clocks stay comparable — the a/v offset is
//! measured on the shared wall clock, not the transport.
//!
//! The audio downlink keeps the same watchdogs the combined downlink had
//! (downlink.ts before the split): delivery-frozen pulse, decode-frozen
//! rebuild, adaptive delay raise (loss-reordering §2 step 1), the e2e
//! recorder and the 1 Hz hook refresh (C14: debug builds only). The hook
//! fields merge into `window.__campfire_moq_down` via the manager
//! (manager.ts `refreshMoqDownHook`), which is the single writer so the
//! merged `status` cannot race between the two sessions.

import * as Net from "@moq/net";
import * as Publish from "@moq/publish";
import * as Watch from "@moq/watch";
import { Signal } from "@moq/signals";
import { setSessionHook } from "./hook";
import { playoutDelay } from "./downlink";
import type {
  AudioCallOpts,
  AudioDownView,
  DownlinkStatus,
  MoqDownHook,
  MoqSession,
} from "./types";

/** Audio playback delay behind the live edge, ms — the instant-mode
 *  floor (docs/dev/latency-optimization.md §6–§9; the long comment on
 *  the constant lived in downlink.ts before the split and still applies:
 *  40 ms rides out a 20 ms arrival burst with a gentle drain ratio, the
 *  ring has 4× its depth to absorb longer ones). */
const AUDIO_DELAY_MS = 40;
/** Adaptive audio delay ceiling (loss-reordering §2 step 1): the floor
 *  is raised toward this and never back. 240 ms is the VoIP ceiling
 *  where conversation stays natural. */
const AUD_DELAY_MAX_MS = 240;
/** Hysteresis for the adaptive raise: at most one raise per this
 *  window. Each raise re-runs the library's decode effect (a bounded
 *  re-anchor), so the raise RATE bounds the churn. */
const AUD_DELAY_RAISE_COOLDOWN_MS = 5_000;
/** Backlog budget as a multiple of the delay: 4× matches the ring's 4×
 *  capacity (latency-optimization §8 finding 1), so the writer never
 *  has to drop either. */
const AUDIO_BACKLOG_FACTOR = 4;

/** Base64 of an ArrayBuffer without the call-stack limits of
 *  `btoa(String.fromCharCode(...bytes))` (chunked, binary safe). */
function btoaArrayBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  }
  return btoa(parts.join(""));
}

/** One participant's audio downlink pipeline (all handles for
 *  teardown). */
interface AudioDown {
  id: string;
  broadcast: Watch.Broadcast;
  source: Watch.Audio.Source;
  decoder: Watch.Audio.Decoder;
  /** Audio playback clock (trails AUDIO_DELAY_MS; deliberately separate
   *  from the video session's video clock — the two media drift freely,
   *  a/v sync is secondary by design). */
  sync: Watch.Sync;
  /** Decoder `enabled` gate, owned here so the watchdog can pulse it
   *  off→on to force a re-subscribe (the re-announce guard, §10): a
   *  re-announce re-routes the hang and kills the subscription; the
   *  off→on edge re-runs the decoder's subscribe effect. */
  enabled: Signal<boolean>;
  /** Playback floor signals (the adaptive raise pushes both). */
  delaySig: Signal<Net.Time.Milli>;
  bufferSig: Signal<Net.Time.Milli>;
  /** Audio graph nodes owned by this downlink (recreated on rewiring). */
  nodes: AudioNode[];
  gain: GainNode | null;
  /** Level meter tap (the decoder's own audio context; see wireAudio). */
  analyser: AnalyserNode | null;
  levelData: Uint8Array<ArrayBuffer> | null;
  /** E2e recorder tap (build:e2e only; re-attached by wireAudio). */
  recorderProc: ScriptProcessorNode | null;
  /** Silent zone: output muted (the meter keeps showing). */
  muted: boolean;
  /** Last status reported to `onDownlinkChange` (transition guard). */
  lastStatus: DownlinkStatus;
  /** Debounce timer for the watchdog pulse; null when none pending. */
  pulseTimer: number | null;
  unsubs: Array<() => void>;
  // --- watchdog state (the two freezes, two escalations) -------------
  /** Delivery-frozen: last decoded-audio total and seconds frozen. */
  stallSeconds: number;
  lastAudioBytes: number;
  /** Consecutive failed pulse cycles (two in a row → rebuild). */
  stallCycles: number;
  /** Decode-frozen: last ring playhead (ms) and seconds frozen. */
  lastClockMs: number | null;
  clockStallSeconds: number;
  /** Rebuild count + last rebuild wall time (the flap guard). */
  rebuilds: number;
  lastRebuildAt: number;
  /** Previous tick's ring-underrun state: the adaptive delay driver is
   *  the underrun EDGE (zero on clean paths). */
  audUnderLast: boolean;
  /** Wall-clock ms of the last adaptive delay raise (hysteresis). */
  lastAudDelayRaiseAt: number;
  // --- e2e loss diagnostics (cumulative; the 1 Hz snapshot diffs them) -
  diagGaps: number;
  diagGapMs: number;
  diagReanchors: number;
  diagUnderruns: number;
  diagLastClock: number | null;
  diagLastStalled: boolean;
  /** Hole intervals (ms, media timeline) already counted, so a
   *  persistent hole is not re-counted every tick. */
  diagHoles: { start: number; end: number }[];
}

/** One participant's audio direction: its own QUIC connection, the
 *  uplink mic hang and every downlink audio pipeline. Built by the
 *  manager next to the video session; `stop()` tears it down with the
 *  call. */
export class AudioCall {
  /** The negotiated wire version ("" until the session is established). */
  version = "";

  private session: MoqSession | null = null;
  private origin: Net.Origin.Producer | null = null;
  /** Uplink mic broadcast (`call/<room>/<id>.a.hang`, one `a`
   *  rendition). */
  private up: Publish.Broadcast | null = null;
  private capture: Publish.Audio.Capture | null = null;
  private encoder: Publish.Audio.Encoder | null = null;
  /** Live-switchable mic source (see MoqCall.videoSource): swapping the
   *  device must not re-create the audio net track — every receiver's
   *  audio subscription would abort with it. */
  private audioSource: Signal<Publish.Audio.StreamTrack> | null = null;
  /** Callbacks (log, level meter, downlink transitions). */
  private opts: AudioCallOpts;
  private downlinks = new Map<string, AudioDown>();
  /** 10 Hz level-meter poll (the call UI's speaking pulse). */
  private levelTimer: number | null = null;
  /** Watchdog tick (1 s, all downlinks). */
  private stallTimer: number | null = null;
  /** ~1 Hz session stats poll (hook diagnostics only — audio reserves no
   *  bandwidth budget). */
  private statTimer: number | null = null;
  private onEnded?: () => void;
  private cleanStop = false;

  private constructor(opts: AudioCallOpts) {
    this.opts = opts;
    this.onEnded = opts.onEnded;
  }

  /** Open the session, publish the mic hang, wire the downlinks.
   *  Rejects if the session cannot be established or the stream has no
   *  audio track. */
  static async start(opts: AudioCallOpts): Promise<AudioCall> {
    const audio = opts.stream.getAudioTracks()[0];
    if (!audio) throw new Error("no audio track to publish");
    const call = new AudioCall(opts);
    setSessionHook("audio", {
      url: opts.url,
      name: opts.name,
      version: null,
      state: "starting",
      error: null,
    });
    try {
      const origin = new Net.Origin.Producer();
      const table = origin.consume();
      // The same connection constraints as the video session (moq.ts):
      // the h3 stack cannot parse a WebTransport protocol list.
      const webtransport = {
        protocols: undefined,
      } as Net.Connection.ConnectProps["webtransport"];
      const session = await Net.Connection.connect({
        url: new URL(opts.url),
        webtransport,
        websocket: { enabled: false },
        // The SFU announces the call's hangs on the shared per-call
        // origin; this session sees the peers' `.a.hang` announcements.
        discovery: true,
        publish: table,
        consume: origin,
      });
      call.session = session;
      call.origin = origin;
      call.version = session.version;

      const up = new Publish.Broadcast({
        origin,
        name: Net.Path.from(opts.name),
        enabled: true,
        announce: true,
      });
      call.up = up;
      call.buildAudio(up, audio);

      setSessionHook("audio", {
        version: session.version,
        state: "live",
        error: null,
      });
      opts.onLog(`moq audio session live (${session.version} → ${opts.name})`);
      // Surface an unexpected session death (network drop, server
      // close); a clean stop() is expected and says nothing.
      void session.closed.then((err) => {
        if (err && call.session === session && !call.cleanStop) {
          opts.onLog(`moq audio session closed: ${err.message}`);
          call.onEnded?.();
        }
      });
      call.startLevelPoll();
      call.stallTimer = window.setInterval(() => call.checkStalls(), 1000);
      call.startStatsPoll(session);
      if (__CAMPFIRE_DEBUG__) {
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
      return call;
    } catch (err) {
      call.stop();
      const msg = String(err);
      setSessionHook("audio", { state: "failed", error: msg });
      throw new Error(`moq audio session failed: ${msg}`, { cause: err });
    }
  }

  /** Build the mic capture + encoder (identical config to the
   *  pre-split MoqCall.buildAudio — the split moved the session, not
   *  the codec: 20 ms Opus frames, 48 kbps, in-band FEC, 60 ms groups). */
  private buildAudio(
    up: Publish.Broadcast,
    track: MediaStreamTrack,
  ): void {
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
      // churn mid-call. 48 kHz mono is the call standard (the library
      // resamples anyway).
      sampleRate: 48000,
      channelCount: 1,
    });
    this.capture = capture;
    this.encoder = new Publish.Audio.Encoder("a", {
      broadcast: up,
      capture,
      enabled: true,
      // 60 ms of frames per group (3 × 20 ms): the SFU opens one QUIC
      // unidirectional stream per group; batching cuts stream opens
      // 3× with no delivery wait (frames stream out of the open group
      // as they encode).
      groupDuration: Net.Time.Milli(60),
      // In-band FEC: the audio latency budget (AUDIO_DELAY_MS) has no
      // room for retransmission — FEC reconstructs a lost frame from
      // the redundancy of the following frames (§2 step 1).
      codec: {
        mime: "opus",
        frameDuration: Net.Time.Milli(20),
        bitrate: 48_000,
        useinbandfec: true,
        packetlossperc: 10,
      },
    });
  }

  /** Swap the microphone mid-call (see MoqCall.swapVideo): the new
   *  track rides the existing capture's live source signal, so the
   *  rendition, its net track producer and the catalog keep their
   *  identity — receivers keep their subscriptions. */
  swapAudio(track: MediaStreamTrack): void {
    if (this.audioSource) {
      this.audioSource.set(track as Publish.Audio.StreamTrack);
    } else if (this.up) {
      this.buildAudio(this.up, track);
    }
  }

  /** Create (or reuse) the audio downlink pipeline for a participant. */
  add(id: string): AudioDownView {
    const existing = this.downlinks.get(id);
    if (existing) return this.viewOf(existing);
    const origin = this.origin;
    const session = this.session;
    if (!origin || !session) throw new Error("audio session not connected");
    const broadcast = new Watch.Broadcast({
      origin,
      name: Net.Path.from(`call/${this.opts.room}/${id}.a.hang`),
      enabled: true,
      // Wait for the call origin's announcement of this hang before
      // subscribing (blind when the relay does not announce). A peer
      // without an audio session (mic rejected) never announces: the
      // source simply never resolves.
      announced: true,
    });
    // The e2e audio-quality harness overrides the audio budget
    // (build:e2e only): its environment delivers audio with
    // ~150–200 ms of transport lag — beyond the production 40 ms
    // target, live playback correctly drops frames older than maxAge,
    // and a fidelity recording under that budget would just document
    // the dropping (tools/e2e/moq.js step 5b).
    const audioDelayTarget =
      (__CAMPFIRE_DEBUG__ && window.__campfire_audio_ms) || AUDIO_DELAY_MS;
    const delaySig = new Signal<Net.Time.Milli>(
      Net.Time.Milli(audioDelayTarget),
    );
    const bufferSig = new Signal<Net.Time.Milli>(
      Net.Time.Milli(audioDelayTarget * AUDIO_BACKLOG_FACTOR),
    );
    const sync = new Watch.Sync({
      delay: delaySig,
      buffer: bufferSig,
      probe: session.probe,
    });
    const source = new Watch.Audio.Source({
      broadcast,
      target: { name: "a" },
      supported: Watch.Audio.Decoder.supported,
    });
    // The decoder runs on its own enable signal (not a literal true) so
    // the watchdog can pulse it: toggling `enabled` off→on re-runs the
    // decoder's subscribe effect, re-subscribing the track on the
    // broadcast's current consumer (the re-announce guard).
    const enabled = new Signal(true);
    const decoder = new Watch.Audio.Decoder({
      enabled,
      source,
      sync,
    });
    const d: AudioDown = {
      id,
      broadcast,
      source,
      decoder,
      sync,
      enabled,
      delaySig,
      bufferSig,
      nodes: [],
      gain: null,
      analyser: null,
      levelData: null,
      recorderProc: null,
      muted: false,
      lastStatus: "subscribing",
      pulseTimer: null,
      unsubs: [],
      stallSeconds: 0,
      lastAudioBytes: 0,
      stallCycles: 0,
      lastClockMs: null,
      clockStallSeconds: 0,
      rebuilds: 0,
      lastRebuildAt: 0,
      audUnderLast: false,
      lastAudDelayRaiseAt: 0,
      diagGaps: 0,
      diagGapMs: 0,
      diagReanchors: 0,
      diagUnderruns: 0,
      diagLastClock: null,
      diagLastStalled: false,
      diagHoles: [],
    };
    // The decoder's context/root are created when the audio rendition
    // resolves; wire them to the speakers (through the silent-zone
    // gain) and a tap the level meter reads. `subscribe` fires on every
    // change; the initial call covers a root that is already present.
    d.unsubs.push(d.decoder.out.root.subscribe(() => this.wireAudio(d)));
    this.wireAudio(d);
    // Status transitions drive the UI tile's state label directly from
    // the broadcast's status signal (instant, no polling).
    d.unsubs.push(
      d.broadcast.out.status.subscribe((s) => {
        const next =
          s === "live" ? "live" : s === "offline" ? "offline" : "subscribing";
        if (next === d.lastStatus) return;
        d.lastStatus = next;
        this.opts.onDownlinkChange?.(id, next);
      }),
    );
    this.downlinks.set(id, d);
    return this.viewOf(d);
  }

  /** Remove a participant's audio downlink (they left the call). */
  remove(id: string): void {
    const d = this.downlinks.get(id);
    if (!d) return;
    this.downlinks.delete(id);
    this.teardown(d);
  }

  /** Silent zone: mute this participant's output locally; the level
   *  meter keeps showing. */
  setMuted(id: string, on: boolean): void {
    const d = this.downlinks.get(id);
    if (!d) return;
    d.muted = on;
    if (d.gain) d.gain.gain.value = on ? 0 : 1;
  }

  /** UI-relevant state of an audio downlink, or null when none is
   *  wired. */
  view(id: string): AudioDownView | null {
    const d = this.downlinks.get(id);
    return d ? this.viewOf(d) : null;
  }

  /** The participant ids that currently have an audio downlink. */
  ids(): string[] {
    return [...this.downlinks.keys()];
  }

  /** Whether an audio downlink is wired for the participant. */
  has(id: string): boolean {
    return this.downlinks.has(id);
  }

  /** The audio side of the merged e2e downlink hook (the
   *  `build:e2e` client only, C14). The manager is the single writer of
   *  `window.__campfire_moq_down` and merges this with the video
   *  session's snapshot. The diagnostic diff (gaps / reanchors /
   *  underruns) runs here — the 1 Hz snapshot is the sole caller. */
  snapshot(id: string): Partial<MoqDownHook> | null {
    const d = this.downlinks.get(id);
    if (!d) return null;
    const v = this.viewOf(d);
    return {
      status: v.status,
      audioBytes: v.audioBytes,
      delay: v.delay,
      jitter: v.jitter,
      bufferedMs: this.bufferedMsOf(d),
      audTrack: d.source.out.track.peek(),
      audEnabled: d.enabled.peek(),
      audStalled: d.decoder.out.stalled.peek(),
      audRoot: d.decoder.out.root.peek() !== undefined,
      audCtx: d.decoder.out.context.peek()?.state ?? null,
      audCtxTime: d.decoder.out.context.peek()?.currentTime ?? null,
      audClock: d.decoder.out.timestamp.peek() ?? null,
      audBuf: d.decoder.out.buffered.peek() ?? null,
      syncTs: d.decoder.sync.out.timestamp.peek() ?? null,
      syncMaxAge: d.decoder.sync.out.maxAge.peek() ?? null,
      audStatus: d.broadcast.out.status.peek(),
      ...this.diagOf(d),
    };
  }

  /** Tear the audio session down: every downlink, the uplink, the
   *  session. Idempotent. */
  stop(): void {
    this.cleanStop = true;
    for (const d of [...this.downlinks.values()]) {
      this.downlinks.delete(d.id);
      this.teardown(d);
    }
    this.encoder?.close();
    this.encoder = null;
    this.capture?.close();
    this.capture = null;
    this.audioSource = null;
    this.up?.close();
    this.up = null;
    this.session?.close();
    this.session = null;
    this.origin?.close();
    this.origin = null;
    this.version = "";
    for (const t of [this.levelTimer, this.stallTimer, this.statTimer]) {
      if (t !== null) window.clearInterval(t);
    }
    this.levelTimer = null;
    this.stallTimer = null;
    this.statTimer = null;
    setSessionHook("audio", { state: "stopped" });
  }

  /** (Re)wire the downlink's audio graph to the current decoder context:
   *  speakers (through the silent-zone gain) plus an analyser tap for
   *  the level meter. The tap sits before the gain, so a silent zone
   *  mutes the output while the meter keeps showing.
   *  Note: the library creates one `AudioContext` per audio decoder;
   *  past the browser's context limit new ones start suspended — the
   *  `resume` below reactivates them, which the join gesture permits. */
  private wireAudio(d: AudioDown): void {
    const ctx = d.decoder.out.context.peek();
    const root = d.decoder.out.root.peek();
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
   *  `wireAudio`; accumulated samples live in the page hook, so they
   *  survive a downlink teardown. Inert in the production bundle. */
  private attachRecorder(
    d: AudioDown,
    ctx: AudioContext,
    root: AudioNode,
  ): void {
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
   *  analyser's frequency bins) to the UI at 10 Hz. */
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
        this.opts.onLevel?.(id, sum / data.length);
      }
    }, 100);
  }

  /** ~1 Hz session stats into the audio hook (diagnostics only — the
   *  audio uplink is fixed-bitrate and reserves no budget). */
  private startStatsPoll(session: NonNullable<typeof this.session>): void {
    this.statTimer = window.setInterval(async () => {
      if (this.session !== session || !__CAMPFIRE_DEBUG__) return;
      try {
        const s = await session.stats();
        if (this.session !== session) return;
        setSessionHook("audio", {
          stats: {
            estimatedSendRate: s.estimatedSendRate ?? null,
            bytesSent: s.bytesSent ?? null,
            estimate: s.estimatedSendRate ?? null,
          },
          enc: {
            cam: null,
            aud: this.encoder?.out.stats.peek() ?? null,
            audActive: this.encoder?.out.active.peek() ?? null,
            // The audio session never publishes video renditions.
            scr: null,
            scrActive: null,
          },
          cat: {
            v: null,
            a: this.encoder?.out.catalog.peek() ?? null,
          },
        });
      } catch {
        // getStats() absent or failing: hold the last snapshot.
      }
    }, 1000);
  }

  /** The watchdog tick (1 s). The same two freezes, two escalations the
   *  combined downlink had — now on the audio connection only:
   *
   *  1. **Delivery frozen** (no decoded-audio bytes while the broadcast
   *     is live): a re-announce re-route killed the subscription →
   *     pulse the off→on gate once (cooldown after); two failed cycles
   *     escalate to a full rebuild.
   *  2. **Decode frozen** (bytes keep arriving, the ring playhead does
   *     not move): the decode pipeline is stuck past its re-anchor →
   *     rebuild the whole downlink (fresh broadcast, subscription,
   *     decoder graph, audio context and ring). Backed off
   *     exponentially per rebuild (5 s, 10 s cap) so a stubborn case
   *     retries without flapping.
   *
   *  Plus the adaptive delay raise on an underrun edge (the ring
   *  drained faster than delivery — the user just heard silence): the
   *  deeper floor absorbs the next main-thread stall. */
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
      // can be in both states in one tick.
      const clock = d.decoder.out.timestamp.peek() ?? null;
      if (clock !== null && clock === d.lastClockMs) {
        d.clockStallSeconds++;
        // One decode-stall second of grace: the ring parks briefly on a
        // latency rise or a join anchor; only a parked playhead that
        // outlives the pulse path escalates to a rebuild.
        if (d.clockStallSeconds >= 2) {
          const now = Date.now();
          const backoff = Math.min(5_000 << Math.min(d.rebuilds, 1), 10_000);
          if (now - d.lastRebuildAt >= backoff) {
            d.rebuilds++;
            d.lastRebuildAt = now;
            d.clockStallSeconds = 0;
            d.lastClockMs = null;
            d.stallSeconds = -2; // also cool the delivery watchdog
            this.rebuildDownlink(id);
            continue;
          }
        }
      } else {
        d.clockStallSeconds = 0;
      }
      d.lastClockMs = clock;
      // Escalation 1: delivery frozen → pulse once; two failed cycles →
      // rebuild (a dead subscription is a dead pipeline no matter where
      // it wedged). A cycle is one 2 s frozen stretch that fired a
      // pulse (its ~4 s cooldown rides the negative count).
      const bytes = d.decoder.out.stats.peek()?.bytesReceived ?? 0;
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
            this.rebuildDownlink(id);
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
      // Adaptive delay raise on the underrun edge (see the class
      // comment on `audUnderLast`).
      const under = d.decoder.out.stalled.peek();
      if (under && !d.audUnderLast) this.raiseAudDelay(d, id);
      d.audUnderLast = under;
    }
  }

  /** Raise this downlink's audio delay floor on an underrun edge:
   *  double, capped at `AUD_DELAY_MAX_MS`, at most once per cooldown.
   *  Pushing the delay signals is the runtime knob the library supports
   *  end-to-end (`Sync.in.delay` → `ring.setLatency`); the deeper floor
   *  then stops the underruns, so the raises self-limit. No decay. */
  private raiseAudDelay(d: AudioDown, id: string): void {
    if (__CAMPFIRE_DEBUG__ && window.__campfire_audio_adaptive === false) {
      return; // e2e A/B: fixed-floor behavior
    }
    const now = Date.now();
    if (now - d.lastAudDelayRaiseAt < AUD_DELAY_RAISE_COOLDOWN_MS) return;
    const cur = Number(d.delaySig.peek());
    if (cur >= AUD_DELAY_MAX_MS) return;
    const next = Math.min(AUD_DELAY_MAX_MS, cur * 2);
    d.delaySig.set(Net.Time.Milli(next));
    d.bufferSig.set(Net.Time.Milli(next * AUDIO_BACKLOG_FACTOR));
    d.lastAudDelayRaiseAt = now;
    if (__CAMPFIRE_DEBUG__) {
      console.info(
        `[campfire] audio delay floor raised ${cur} → ${next} ms (underrun, downlink ${id})`,
      );
    }
  }

  /** Tear a downlink down and build it back from scratch (the
   *  decode-stall recovery): a fresh Watch.Broadcast, subscription,
   *  decoder, audio context and ring. The silent-zone mute carries
   *  over. */
  private rebuildDownlink(id: string): void {
    const d = this.downlinks.get(id);
    if (!d) return;
    const muted = d.muted;
    const rebuilds = d.rebuilds;
    this.remove(id);
    this.add(id);
    this.setMuted(id, muted);
    if (__CAMPFIRE_DEBUG__) {
      console.info(
        `campfire: rebuilt audio downlink for ${id} (decode stall, rebuild #${rebuilds})`,
      );
    }
  }

  /** Debounce the watchdog pulse: a re-route surfaces as several
   *  catalog/consumer changes in a short window; one pulse is enough. */
  private schedulePulse(d: AudioDown): void {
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

  /** Force the audio subscription to re-open on the broadcast's current
   *  consumer (the re-announce guard): toggle the decoder `enabled`
   *  gate off, then restore it on the next macrotask — the off→on edge
   *  re-runs the decoder's subscribe effect, which closes the (dead)
   *  subscription and re-subscribes the same track. The off window is
   *  covered by the playback buffer (audio keeps playing). */
  private pulseDownlink(d: AudioDown): void {
    if (this.downlinks.get(d.id) !== d) return; // torn down meanwhile
    d.enabled.set(false);
    window.setTimeout(() => {
      if (this.downlinks.get(d.id) !== d) return;
      d.enabled.set(true);
    }, 100);
  }

  private teardown(d: AudioDown): void {
    if (d.pulseTimer !== null) {
      window.clearTimeout(d.pulseTimer);
      d.pulseTimer = null;
    }
    for (const u of d.unsubs) u();
    d.unsubs = [];
    d.decoder.close();
    d.source.close();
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
    d.broadcast.close();
  }

  private viewOf(d: AudioDown): AudioDownView {
    return {
      status: this.statusOf(d),
      audioBytes: d.decoder.out.stats.peek()?.bytesReceived ?? 0,
      delay: playoutDelay(
        d.broadcast,
        d.sync,
        d.decoder.out.timestamp.peek(),
      ),
      jitter: Number(d.sync.out.jitter.peek()),
    };
  }

  private statusOf(d: AudioDown): DownlinkStatus {
    switch (d.broadcast.out.status.peek()) {
      case "live":
        return "live";
      case "offline":
        return "offline";
      default:
        return "subscribing";
    }
  }

  /** The audio ring's backlog in ms: the total span of buffered media
   *  (e2e/diagnostic only — the catch-up test asserts it drains back to
   *  the delay floor after a spike). */
  private bufferedMsOf(d: AudioDown): number {
    let ms = 0;
    for (const r of d.decoder.out.buffered.peek() ?? []) ms += r.end - r.start;
    return ms;
  }

  /** Per-tick loss/diagnostic diff for one downlink (e2e hook only —
   *  the 1 Hz snapshot is the sole caller). Detects, cumulatively: new
   *  holes in the decoded-audio timeline (dropped groups), backwards
   *  playhead jumps (re-anchors), and stalled-flag rises while live
   *  (underruns). A hole is counted once; the interval list keeps the
   *  same hole from re-counting on later ticks. */
  private diagOf(d: AudioDown): Pick<
    MoqDownHook,
    "gaps" | "gapMs" | "reanchors" | "underruns" | "audioDelayTarget"
  > {
    const clock = d.decoder.out.timestamp.peek() ?? null;
    if (clock !== null && d.diagLastClock !== null) {
      if (clock < d.diagLastClock - 50) d.diagReanchors++;
    }
    d.diagLastClock = clock;
    const stalled = d.decoder.out.stalled.peek();
    if (stalled && !d.diagLastStalled && this.statusOf(d) === "live") {
      d.diagUnderruns++;
    }
    d.diagLastStalled = stalled;
    // Holes: a gap between consecutive buffered ranges that was not
    // there last tick. Counted once (the interval persists until the
    // ranges on one side are consumed).
    const ranges = d.decoder.out.buffered.peek() ?? [];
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
      audioDelayTarget: Number(d.delaySig.peek()),
    };
  }
}
