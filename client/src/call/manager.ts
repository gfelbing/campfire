//! Proximity-call state machine — "bubbles" (docs/arch/protocol.md).
//!
//! Media is two MoQ SFU sessions per call (docs/arch/moq-sfu.md, and the
//! audio/video connection split, docs/dev/latency-optimization.md §11):
//! a VIDEO session publishing our own `call/<room>/<user-id>.hang` (the
//! camera uplink, plus the screen hang while sharing) and one video
//! downlink per other participant, and an AUDIO session publishing our
//! `call/<room>/<user-id>.a.hang` (the mic) and one audio downlink per
//! other participant. The split exists because a browser cannot
//! prioritize streams inside a WebTransport session: each session owns
//! its own QUIC connection and congestion window, so a screen share can
//! never starve the audio. There is no mesh and no signaling — the
//! server's bubble engine computes the call, and every participant's
//! media transits the SFU (Phase 4 removed the WebRTC signaling
//! messages). Each session has its own single-use ticket (one session
//! per ticket): the video session rides the `call_start` ticket, the
//! audio session requests its own (`requestTicket` → `onTicket`).
//!
//! Call *state* (`call_start` / `call_leave` / `call_end`) is room-wide:
//! it powers the avatars' headphone badge, so a bystander hears it too.
//!
//! Joining is automatic: the server pulls nearby avatars into a bubble
//! and the client asks for the mic (`getUserMedia`) on the first
//! auto-join — walking close is the user's intent. A user can opt out
//! entirely with the bubble toggle (`sendBubble`).
import type { OwnStatus, UserBrief } from "../net/types";
import { MoqCall, type DownlinkStatus, type DownlinkView } from "./moq";
import { AudioCall } from "./audio";
import type { AudioDownView, MoqDownHook } from "./types";
import { getLocalMedia, getScreenMedia, loadMediaPrefs, saveMediaPrefs, type MediaPrefs } from "./media";

/** Participant count at which the call degrades to voice-only. The server
 *  admits at most CALL_CAP = 10, so this is "a full call goes voice": the
 *  biggest calls — where every receiver aggregates nine uplinks — bound
 *  egress by design (docs/arch/protocol.md "Limits"). The 📷 button
 *  overrides back to video. */
const VOICE_ONLY_AT = 10;

export type CallPhase =
  | { p: "idle" }
  /** Media is being acquired for an auto-join. */
  | { p: "joining" }
  | { p: "in-call"; participants: UserBrief[] };

/** A participant's downlink state (docs/arch/protocol.md: "subscribing…/live"). */
export type DownlinkState = DownlinkStatus;

/** One remote participant as the UI needs it (grid tile). */
export interface PeerView {
  id: string;
  name: string;
  /** The camera downlink's paint target (the SFU renders into it). */
  camera: HTMLCanvasElement | null;
  /** The screen-share downlink's paint target (only while they share). */
  screen: HTMLCanvasElement | null;
  state: DownlinkState;
  /** Downlink playback delay from the live edge, ms (0 while no downlink).
   *  Audio clock — the conversational metric. */
  delay: number;
  /** Same on the video clock (the two `Sync` instances drift freely by
   *  design — see moq.ts AUDIO_DELAY_MS / VIDEO_DELAY_MS). */
  delayVideo: number;
  /** Downlink jitter buffer depth, ms (0 while no downlink). */
  jitter: number;
  /** Decoded camera-frame resolution, px (0x0 until the first frame). */
  width: number;
  height: number;
  /** Decoded screen-frame resolution, px (0x0 until they share). */
  screenWidth: number;
  screenHeight: number;
  /** Presence from `call_mute` (default on). */
  audioOn: boolean;
  videoOn: boolean;
  /** Presence from `call_screen`: the peer is sharing their screen. */
  screenOn: boolean;
  /** The peer's avatar identity (the call roster's `UserBrief`); the
   *  camera-off tile renders their profile icon instead of black. */
  color?: string;
  skin?: number;
  mid?: number;
  bottom?: number;
  top?: number;
  /** Transport RTT (ms) of our signaling connection, or `null` when
   *  unsupported (SSE fallback, or no `WebTransport.getStats()`). Same
   *  value on every tile — it is our connection's RTT, a proxy for the
   *  path to the SFU, shown next to each downlink's e2e delay. */
  rtt: number | null;
}

/** What the manager tells the UI. */
export interface CallUiHooks {
  onPhase: (phase: CallPhase) => void;
  /** Local media acquired (for the PiP video) or released. */
  onLocalStream: (stream: MediaStream | null) => void;
  /** Our raw-mic level (0-255 average, 10 Hz; the local speaking pulse). */
  onLocalLevel: (level: number) => void;
  /** Full roster of remote participants (grid rebuild/update). */
  onPeers: (peers: PeerView[]) => void;
  /** A peer's audio level (0-255 average, 10 Hz; the "speaking" pulse). */
  onPeerLevel: (id: string, level: number) => void;
  /** Our own mute/camera state changed (button styling). */
  onLocalMute: (audio: boolean, video: boolean) => void;
  /** Our screen share started/stopped (button styling). */
  onLocalScreen: (on: boolean) => void;
  /** Our call's lock state changed (we toggled it or a peer did):
   *  while locked, the server stops pulling new joiners in. */
  onCallLock: (on: boolean) => void;
  /** Our raw screen capture for the LOCAL preview tile (local only — the
   *  published rendition is the uplink's own encoding), or `null` when
   *  the share ends. */
  onLocalScreenStream: (stream: MediaStream | null) => void;
  /** A local log/system line (errors, connection issues). */
  onLog: (text: string) => void;
  /** Bubble notification sound: `"enter"` on entering, `"leave"` on leaving. */
  onCallSound: (sound: "enter" | "leave") => void;
}

/** The signaling surface the manager needs (implemented by `Connection`). */
export interface CallSignaling {
  /** Opt out of bubbles (or back in with false). */
  sendBubble(off: boolean): void;
  sendCallMute(audio: boolean, video: boolean): void;
  sendCallScreen(on: boolean): void;
  sendCallLock(on: boolean): void;
  sendCallLeave(): void;
  /** Ask the server for a fresh media ticket (docs/arch/moq-sfu.md): the
   *  reply arrives as `onTicket`. The media session asks when it dies
   *  mid-call — its original ticket is single-use and a stable roster
   *  sends no new `call_start`. */
  requestTicket(): void;
  /** Transport RTT in ms (the `/wt` QUIC connection), `null` when the
   *  transport can't measure it (SSE fallback, or no `getStats()`). */
  getRtt(): Promise<number | null>;
}

export class CallManager {
  phase: CallPhase = { p: "idle" };
  /** Our mute/camera state. These are user preferences (the top-bar 🎤/📷
   *  buttons work outside a call too): they persist across calls, are
   *  applied to freshly acquired media, and are announced to the call on
   *  entry via `call_mute`. */
  audioOn = true;
  videoOn = true;
  /** True while `videoOn` is false because of the auto voice-only
   *  degradation (not the user's 📷 button): leaving the call restores
   *  video, an explicit camera-off does not. */
  private autoVoicedOff = false;
  /** True while the camera video track carries our screen. */
  screenOn = false;
  /** The call is locked against new joiners (docs/arch/protocol.md
   *  `call_lock`): the server enforces it, we track it for the 🔒 button.
   *  Any participant may toggle it; a fresh call starts unlocked. */
  locked = false;

  private selfId = "";
  /** Per-participant `call_mute`/`call_screen` presence. */
  private presence = new Map<string, { audio: boolean; video: boolean; screen: boolean }>();
  /** Our screen share (when `screenOn`). */
  private screenStream: MediaStream | null = null;
  /** The persisted media preferences (device selection; the topbar
   *  dropdowns). */
  private mediaPrefs = loadMediaPrefs();
  /** `sz` (README roadmap "Map enhancements"): peers inside a silentZone. */
  private silent = new Set<string>();
  /** The call roster including ourselves (from `call_start`/`call_join`). */
  private roster: UserBrief[] = [];
  /** B4: the latest `call_start` re-sync that arrived while the auto-join
   *  media prompt was open ("joining") — the in-flight join applies this
   *  (fresh roster + fresh single-use ticket) instead of the stale one it
   *  was started with. `reset()` clears it. */
  private pendingResync: { participants: UserBrief[]; ticket?: string; locked: boolean } | null = null;
  private localStream: MediaStream | null = null;
  /** The mic track as published (the raw capture): mute toggles and
   *  `getSettings().deviceId` read it. */
  private micRaw: MediaStreamTrack | null = null;
  /** One mic graph per call, backing the raw-mic level tap. Reusing it
   *  across device changes avoids device-graph clicks and camera-only
   *  stream updates never rebuild it. */
  private micContext: AudioContext | null = null;
  private micMeterSource: MediaStreamAudioSourceNode | null = null;
  private micMeter: AnalyserNode | null = null;
  private micMeterData: Uint8Array<ArrayBuffer> | null = null;
  private localLevelTimer: number | null = null;
  /** The video MoQ session for the current call (uplink + downlinks). */
  private moq: MoqCall | null = null;
  /** The audio MoQ session (the audio/video connection split, §11). */
  private audio: AudioCall | null = null;
  /** In-flight session starts (a ticket must not be spent on a session
   *  that is already being started). */
  private videoStarting = false;
  private audioStarting = false;
  /** A ticket request for the audio session is outstanding (one at a
   *  time; a stale `onTicket` finds the session already up). */
  private audioTicketPending = false;
  /** Monotonic generation guard for in-flight session starts (a reset must
   *  not let a late start attach). Bumped ONLY by `stopSession()`, which
   *  invalidates every in-flight start at once. `startVideo`/`startAudio`
   *  capture the current generation (`this.sessionSeq`) but never bump it —
   *  bumping there would invalidate the sibling session's in-flight start
   *  the moment it resolves (the video was orphaned the instant the audio
   *  started). */
  private sessionSeq = 0;
  /** 1 s refresh of the tiles' latency labels while in the call (the
   *  downlink delay and the transport RTT move on their own, not with
   *  roster events). */
  private statsTimer: number | null = null;
  /** Last measured transport RTT (ms), or `null` when unsupported. */
  private rtt: number | null = null;
  /** Room name (broadcast path `call/<room>/<user-id>.hang`). */
  private room: string;

  constructor(
    private send: CallSignaling,
    private hooks: CallUiHooks,
    room: string,
  ) {
    this.room = room;
    // Graceful close (README): on a hard page close (tab closed / navigated
    // away, not a bfcache hide) stop the MoQ media sessions so their QUIC
    // connections end with a clean close. The `/moq` connections are
    // sockets the OS drops without a QUIC close on tab close, so without
    // this the server only notices the sessions ended via their idle
    // timeout. The room-level `leave` is sent by `Connection`'s own
    // pagehide hook; this covers the media connections.
    window.addEventListener("pagehide", (e) => {
      if (!(e as PageTransitionEvent).persisted) this.stopMediaSession();
    });
  }

  /** Our own user id (from `hello`). */
  setSelfId(id: string): void {
    this.selfId = id;
  }

  /** Whether we are currently in a call. */
  inCall(): boolean {
    return this.phase.p === "in-call";
  }

  /** Stop the MoQ media sessions (idempotent). Exposed for the pagehide
   *  graceful-close hook: a clean session close beats waiting out the
   *  server's idle timeout on dropped QUIC sockets. */
  stopMediaSession(): void {
    this.stopSession();
  }

  // --- user actions ---------------------------------------------------------

  /** Opt out of proximity bubbles (docs/arch/protocol.md): the server drops us from
   *  the current bubble at once and never pulls us back in. */
  setBubble(off: boolean): void {
    this.send.sendBubble(off);
  }

  /** Presence status changed (the profile menu, or auto-busy):
   *  `busy`/`brb` = calls auto-join muted (mic + camera off); `online` =
   *  normal calls (mic + camera on); `dnd` = opt out of bubbles entirely.
   *  The live tracks follow where applicable, and an in-call mute is
   *  re-announced. The 🎤/📷 button prefs are restored by `online`. */
  setStatus(status: OwnStatus): void {
    if (status === "dnd") {
      this.send.sendBubble(true);
      return;
    }
    this.send.sendBubble(false);
    const want = status === "online";
    if (this.audioOn !== want || this.videoOn !== want) {
      this.audioOn = want;
      this.videoOn = want;
      this.autoVoicedOff = false;
      // Mute rides the RAW mic track: the processed track comes from an
      // AudioContext destination and ignores `enabled`.
      if (this.micRaw) this.micRaw.enabled = want;
      for (const t of this.localStream?.getVideoTracks() ?? []) t.enabled = want;
      this.moq?.setVideoEnabled(want);
      if (this.phase.p === "in-call") this.send.sendCallMute(want, want);
      this.hooks.onLocalMute(want, want);
    }
  }

  /** Hang up: leave the current bubble (the server dissolves it when ≤ 1
   *  participant remains). */
  hangup(): void {
    this.send.sendCallLeave();
    this.reset();
  }

  toggleMute(): void {
    this.audioOn = !this.audioOn;
    // Disable the local track: the uplink encodes silence and the PiP
    // reflects it too. No stream yet (the top-bar button outside a call):
    // acquireMedia applies the preference when a call starts. Mute rides
    // the mic track's `enabled` — the capture goes silent end to end.
    if (this.micRaw) this.micRaw.enabled = this.audioOn;
    if (this.phase.p === "in-call") this.send.sendCallMute(this.audioOn, this.videoOn);
    this.hooks.onLocalMute(this.audioOn, this.videoOn);
  }

  toggleCamera(): void {
    this.videoOn = !this.videoOn;
    this.autoVoicedOff = false;
    // Camera off: the `videoEnabled` gate omits the `v` rendition from
    // the catalog (moq.ts), so receivers' `v` subscriptions abort and
    // video delivery stops promptly. The screen rendition rides its own
    // hang and is untouched. The track's `enabled` is also synced for
    // the local PiP preview.
    for (const t of this.localStream?.getVideoTracks() ?? []) t.enabled = this.videoOn;
    this.moq?.setVideoEnabled(this.videoOn);
    if (this.phase.p === "in-call") this.send.sendCallMute(this.audioOn, this.videoOn);
    this.hooks.onLocalMute(this.audioOn, this.videoOn);
  }

  /** Screen share (README roadmap "UI redesign"): the screen rides as a
   *  third uplink rendition (`s`) — the camera keeps flowing, so others
   *  see BOTH streams. The 🖥 badge on the other side comes from the
   *  `call_screen` presence, which reveals their screen downlink canvas. */
  toggleScreen(): void {
    if (this.phase.p !== "in-call") return;
    if (this.screenOn) {
      this.stopScreenShare();
      return;
    }
    void (async () => {
      let stream: MediaStream;
      try {
        stream = await getScreenMedia();
      } catch {
        // user dismissed the picker (or it is unavailable): no share
        return;
      }
      if (this.phase.p !== "in-call") {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.screenStream = stream;
      const track = stream.getVideoTracks()[0];
      // The browser's own "stop sharing" button ends the track: share off.
      track?.addEventListener("ended", () => {
        if (this.screenOn) this.stopScreenShare();
      });
      this.moq?.startScreen(stream);
      this.screenOn = true;
      this.send.sendCallScreen(true);
      this.hooks.onLocalScreen(true);
      this.hooks.onLocalScreenStream(stream);
      this.hooks.onLog("screen share started");
    })();
  }

  /** Lock (or unlock) the call against new joiners (docs/arch/protocol.md
   *  `call_lock`): any participant may toggle it. The server is the rule
   *  owner — we optimistically flip the local state and button; the peers
   *  hear it via the `call_lock` broadcast. */
  toggleLock(): void {
    if (this.phase.p !== "in-call") return;
    this.locked = !this.locked;
    this.send.sendCallLock(this.locked);
    this.hooks.onCallLock(this.locked);
    this.hooks.onLog(this.locked ? "call locked — new joiners are held out" : "call unlocked");
  }

  /** Unregister the uplink's screen rendition and release the capture. */
  private stopScreenShare(): void {
    if (!this.screenOn) return;
    this.screenOn = false;
    this.moq?.stopScreen();
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.screenStream = null;
    this.send.sendCallScreen(false);
    this.hooks.onLocalScreen(false);
    this.hooks.onLocalScreenStream(null);
    this.hooks.onLog("screen share stopped");
  }

  // --- server messages (docs/arch/protocol.md) ------------------------------------------

  /** Room-wide (headphone badge) and, when we are in the roster, our
   *  authoritative bubble state: created or joined (auto-join on approach,
   *  docs/arch/protocol.md), or a roster re-sync while we are already in. */
  onCallStart(participants: UserBrief[], ticket?: string, locked = false): void {
    const selfIn = participants.some((u) => u.id === this.selfId);
    if (!selfIn) {
      // Bystander: badge only (the avatar layer reads the roster from
      // main.ts's `onCallStart`); nothing to do here.
      return;
    }
    // The roster re-broadcast carries the call's current lock state
    // (catch-up for joiners and reconnects alike).
    if (this.locked !== locked) {
      this.locked = locked;
      this.hooks.onCallLock(locked);
    }
    if (this.phase.p === "in-call") {
      // Re-sync: a newcomer joined. Open a downlink for anyone we do not
      // have one to once the session is up.
      this.roster = participants;
      this.syncDownlinks();
      this.maybeAutoVoiceOnly();
      // The roster re-broadcast carries a fresh media ticket. If our
      // sessions are not up — they were never started (a ticketless
      // catch-up `call_start` entered the call), or they died (the
      // uplink aborted, a dropped QUIC connection that outlived the 30 s
      // reconnect grace, the reload race) — (re)start them with the
      // fresh ticket (the audio session tops itself up with its own
      // request). A live session is kept: restarting it would tear down
      // every peer's downlink to us for nothing.
      this.startMediaFromResync(ticket);
      this.pushPeers();
      return;
    }
    if (this.phase.p === "joining") {
      // B4: a re-sync while the media prompt is open (a newcomer joined:
      // fresh roster + fresh single-use ticket) must not be dropped —
      // the in-flight auto-join would otherwise enter with the stale
      // roster/ticket it was started with. Stash it; the join's
      // resolution applies it (below).
      this.pendingResync = { participants, ticket, locked };
      return;
    }
    if (this.phase.p !== "idle") return;
    // Auto-join: the server pulled us into a bubble. `getUserMedia` here —
    // walking close is the user's intent (docs/arch/protocol.md relaxed prompt).
    this.setPhase({ p: "joining" });
    void (async () => {
      const stream = await this.acquireMedia();
      if (!stream) {
        // No media, no call: leave so the server does not keep our seat
        // open with a silent ghost (docs/arch/protocol.md).
        this.send.sendCallLeave();
        this.reset();
        return;
      }
      // The call may have ended — or we may have hung up — while the
      // prompt was open: a reset left "joining", and entering a call that
      // no longer exists with a stale roster/ticket is worse than no
      // call. Release the freshly acquired media instead.
      if (this.phase.p !== "joining") {
        this.reset();
        return;
      }
      // B4: apply the newest re-sync that arrived while the prompt was
      // open — its roster supersedes the one this join was started with
      // (a newcomer), and its ticket the single-use one the original
      // `call_start` carried.
      const resync = this.pendingResync;
      this.pendingResync = null;
      this.enterCall(
        resync?.participants ?? participants,
        resync?.ticket ?? ticket,
        resync?.locked ?? false,
      );
    })();
  }

  /** A participant left (room-wide; includes us, for our own badge). */
  onCallLeave(id: string): void {
    if (this.phase.p !== "in-call") return;
    if (id === this.selfId) {
      this.hooks.onCallSound("leave");
      this.reset("you left the call");
      return;
    }
    this.roster = this.roster.filter((u) => u.id !== id);
    this.presence.delete(id);
    this.silent.delete(id);
    this.syncDownlinks();
    this.pushPeers();
    // If we are the last one left the server sends `call_end`.
  }

  /** The room's call ended (room-wide). */
  onCallEnd(reason: string): void {
    if (this.phase.p === "idle") return;
    // Leave sound only if we had actually entered: an in-flight rejoin
    // ("joining") never did, and a self `call_leave` that reached us
    // first already played its own (its reset made us "idle").
    if (this.phase.p === "in-call") this.hooks.onCallSound("leave");
    this.reset(`call ended (${reason})`);
  }

  /** Reconnect-with-token (docs/arch/protocol.md): the `hello` after a dropped
   *  connection (or a tab refresh) says the room's call survived and we
   *  are still in it. The media sessions died with the old connection, so
   *  they are torn down and re-established with the fresh ticket (video
   *  rides it; audio requests its own). A refresh
   *  loses `localStream`, so the media is re-acquired (the mic permission
   *  was granted on the original join, so no new prompt). */
  async rejoinCall(participants: UserBrief[], ticket?: string, locked = false): Promise<void> {
    if (this.phase.p === "joining") {
      // An auto-join is already in flight (media prompt open): let it
      // finish with its own ticket (tickets are valid for 30 s).
      this.roster = participants;
      return;
    }
    if (!this.localStream) {
      // "joining" also blocks a `call_start` catch-up from starting a
      // second auto-join (and a second prompt) while this one is open.
      this.setPhase({ p: "joining" });
      const stream = await this.acquireMedia();
      if (!stream) {
        this.hooks.onLog("call ended while you were disconnected");
        this.reset();
        return;
      }
    }
    this.roster = participants;
    // The hello's catch-up carries the call's lock state (rejoin path).
    if (this.locked !== locked) {
      this.locked = locked;
      this.hooks.onCallLock(locked);
    }
    const others = participants.filter((u) => u.id !== this.selfId);
    this.setPhase({ p: "in-call", participants: others });
    this.maybeAutoVoiceOnly();
    // Re-announce our mute/camera state on the fresh connection.
    this.send.sendCallMute(this.audioOn, this.videoOn);
    this.pushPeers();
    this.hooks.onLog("rejoined the call");
    this.startMedia(ticket);
  }

  /** Presence only (call-scoped; the server does not echo it to us). */
  onCallMute(id: string, audio: boolean, video: boolean): void {
    if (id === this.selfId) return;
    const cur = this.presence.get(id) ?? { audio: true, video: true, screen: false };
    this.presence.set(id, { ...cur, audio, video });
    this.pushPeers();
  }

  /** Presence only (call-scoped): a peer started/stopped screen sharing.
   *  Reveals (or hides) that peer's screen downlink canvas in the UI. */
  onCallScreen(id: string, on: boolean): void {
    if (id === this.selfId) return;
    const cur = this.presence.get(id) ?? { audio: true, video: true, screen: false };
    this.presence.set(id, { ...cur, screen: on });
    this.pushPeers();
  }

  /** A peer locked/unlocked the call we are in (`call_lock`); the echo of
   *  our own toggle arrives too (it is room-wide) but is ignored — we
   *  already updated optimistically. */
  onCallLock(id: string, on: boolean): void {
    if (id === this.selfId) return;
    if (this.locked !== on) {
      this.locked = on;
      this.hooks.onCallLock(on);
    }
  }

  /** A validation error: a signaling message was refused. */
  onError(code: string): void {
    if (code !== "call_not_allowed") return;
    if (this.phase.p === "joining") {
      this.hooks.onLog("call refused by the server");
      this.reset();
    }
  }

  /** Movement datagram (README roadmap "Map enhancements"): `sz` flags —
   *  a peer inside a `silentZone` is muted locally. */
  setSilent(id: string, on: boolean): void {
    if (id === this.selfId) return;
    const changed = on ? this.silent.add(id) : this.silent.delete(id);
    if (!changed) return;
    this.audio?.setMuted(id, on);
    this.pushPeers();
  }

  // --- internals ------------------------------------------------------------

  /** Tap the raw mic for the local speaking pulse. The analyser has no
   *  output connection, and mute still reads as silence because it
   *  disables the track. Reconnect only when the mic itself changes. */
  private wireMicMeter(raw: MediaStreamTrack): void {
    let ctx = this.micContext;
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: "interactive", sampleRate: 48_000 });
      this.micContext = ctx;
    }
    this.micMeterSource?.disconnect();
    this.micMeter?.disconnect();
    const source = ctx.createMediaStreamSource(new MediaStream([raw]));
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    this.micMeterSource = source;
    this.micMeter = analyser;
    this.micMeterData = new Uint8Array(analyser.frequencyBinCount);
    void ctx.resume().catch(() => {});
    if (this.localLevelTimer !== null) return;
    this.localLevelTimer = window.setInterval(() => {
      const meter = this.micMeter;
      const data = this.micMeterData;
      if (!meter || !data) return;
      meter.getByteFrequencyData(data);
      let sum = 0;
      for (const value of data) sum += value;
      this.hooks.onLocalLevel(sum / data.length);
    }, 100);
  }

  /** Stop the level tap and close the mic graph. */
  private stopMicMeter(): void {
    if (this.localLevelTimer !== null) {
      window.clearInterval(this.localLevelTimer);
      this.localLevelTimer = null;
    }
    try {
      this.micMeterSource?.disconnect();
      this.micMeter?.disconnect();
    } catch {
      // the context is already closing
    }
    this.micMeterSource = null;
    this.micMeter = null;
    this.micMeterData = null;
    this.hooks.onLocalLevel(0);
  }

  /** Acquire local media; log and return null on refusal. The 🎤/📷
   *  preferences (they may have been set before the call) gate the fresh
   *  tracks right away. */
  private async acquireMedia(): Promise<MediaStream | null> {
    let stream: MediaStream;
    try {
      stream = await getLocalMedia(this.mediaPrefs);
    } catch (err) {
      this.hooks.onLog(`cannot access microphone/camera: ${String(err)}`);
      return null;
    }
    // The mic: kept apart as `micRaw` so mute (`enabled`) and the
    // device-id settings read the published track directly.
    const [raw] = stream.getAudioTracks();
    if (raw) {
      this.micRaw = raw;
      this.wireMicMeter(raw);
    }
    this.localStream = stream;
    // A stored device id is an `ideal` constraint: a vanished device
    // falls back to the OS default. Clear the stale id so the dropdown
    // does not keep advertising it.
    this.validateDevicePrefs();
    if (this.micRaw) this.micRaw.enabled = this.audioOn;
    for (const t of this.localStream.getVideoTracks()) t.enabled = this.videoOn;
    this.moq?.setVideoEnabled(this.videoOn);
    this.hooks.onLocalStream(this.localStream);
    return this.localStream;
  }

  /** After acquisition: a stored id that the browser did not honor (the
   *  device vanished, or `ideal` fell back) is cleared from the prefs. */
  private validateDevicePrefs(): void {
    if (!this.localStream) return;
    let dirty = false;
    const audio = this.micRaw;
    const [video] = this.localStream.getVideoTracks();
    if (this.mediaPrefs.micId && audio?.getSettings().deviceId !== this.mediaPrefs.micId) {
      this.mediaPrefs.micId = undefined;
      dirty = true;
    }
    if (this.mediaPrefs.cameraId && video?.getSettings().deviceId !== this.mediaPrefs.cameraId) {
      this.mediaPrefs.cameraId = undefined;
      dirty = true;
    }
    if (dirty) saveMediaPrefs(this.mediaPrefs);
  }

  /** Enumerate the media devices for the topbar dropdowns. Labels are
   *  only populated once capture permission is granted — the menus
   *  exist while in a call, which implies it. */
  async listMediaDevices(): Promise<{
    mics: MediaDeviceInfo[];
    cams: MediaDeviceInfo[];
    micId?: string;
    camId?: string;
  }> {
    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    return {
      mics: devices.filter((d) => d.kind === "audioinput"),
      cams: devices.filter((d) => d.kind === "videoinput"),
      micId: this.currentMicId(),
      camId: this.currentCamId(),
    };
  }

  /** The *active* mic/camera id: the stored preference if the acquired
   *  track honored it, else the track's actual device (the OS default
   *  the menu should then mark). */
  private currentMicId(): string | undefined {
    return this.micRaw?.getSettings().deviceId ?? this.mediaPrefs.micId;
  }

  private currentCamId(): string | undefined {
    const [video] = this.localStream?.getVideoTracks() ?? [];
    return video?.getSettings().deviceId ?? this.mediaPrefs.cameraId;
  }

  /** Switch the microphone mid-call: fresh track, swapped into the
   *  stream and the publish pipeline. The mute state survives. */
  async selectMic(deviceId: string, label?: string): Promise<void> {
    let track = await this.acquireTrack("audio", deviceId);
    if (!track && deviceId !== "default") {
      const retry = await this.retryFreshId("audio", label, deviceId);
      if (retry) {
        track = retry.track;
        deviceId = retry.deviceId;
      }
    }
    if (!track) return;
    // Defense in depth: with `exact` a mismatch means the browser did
    // something unexpected — never swap to a different device than the
    // one picked (the dropdown would lie). `default` is a virtual alias:
    // settings report the resolved real device, so it can't be checked.
    if (deviceId !== "default" && track.getSettings().deviceId !== deviceId) {
      track.stop();
      this.hooks.onLog(`microphone unavailable — kept the current one`);
      return;
    }
    this.mediaPrefs.micId = deviceId;
    saveMediaPrefs(this.mediaPrefs);
    // Swap the publish pipeline BEFORE stopping the old device: the
    // capture's reader still holds the old track until the swap lands
    // (a live source-signal set re-runs only the capture's pipeline —
    // the broadcast's rendition and its net track keep their identity,
    // so receivers' subscriptions never abort). The mic rides the AUDIO
    // session (the split, §11).
    this.audio?.swapAudio(track);
    const [old] = this.localStream?.getAudioTracks() ?? [];
    for (const t of this.localStream?.getAudioTracks() ?? []) t.stop();
    this.localStream?.removeTrack(old);
    this.localStream?.addTrack(track);
    track.enabled = this.audioOn;
    this.wireMicMeter(track);
    this.micRaw = track;
    this.hooks.onLocalStream(this.localStream!);
    this.hooks.onLog(`microphone switched: ${track.label || deviceId}`);
  }

  /** Switch the camera mid-call (see `selectMic`). The camera-off state
   *  survives the swap (the uplink's gate is re-applied with the
   *  preference). */
  async selectCamera(deviceId: string, label?: string): Promise<void> {
    let track = await this.acquireTrack("video", deviceId);
    if (!track && deviceId !== "default") {
      const retry = await this.retryFreshId("video", label, deviceId);
      if (retry) {
        track = retry.track;
        deviceId = retry.deviceId;
      }
    }
    if (!track) return;
    // Defense in depth (see `selectMic`): never swap to a device the
    // browser didn't actually open. `default` uncheckable (alias).
    if (deviceId !== "default" && track.getSettings().deviceId !== deviceId) {
      track.stop();
      this.hooks.onLog(`camera unavailable — kept the current one`);
      return;
    }
    this.mediaPrefs.cameraId = deviceId;
    saveMediaPrefs(this.mediaPrefs);
    // Publish BEFORE stopping the old device (see selectMic): the new
    // camera feeds the same uplink rendition — no catalog change, no
    // re-announce, receivers' v subscriptions never abort.
    this.moq?.swapVideo(track);
    const [old] = this.localStream?.getVideoTracks() ?? [];
    for (const t of this.localStream?.getVideoTracks() ?? []) t.stop();
    this.localStream?.removeTrack(old);
    this.localStream?.addTrack(track);
    track.enabled = this.videoOn;
    this.moq?.setVideoEnabled(this.videoOn);
    this.hooks.onLocalStream(this.localStream!);
    this.hooks.onLog(`camera switched: ${track.label || deviceId}`);
  }

  /** E2e (debug builds): replace the camera uplink with synthetic frames
   *  of `width × height` (a different native geometry), routed through
   *  the same fixed-geometry scaler (see moq.testSwapFrames). */
  testSwapFrames(width: number, height: number): void {
    this.moq?.testSwapFrames(width, height);
  }

  /** Acquire a single replacement track of `kind` from `deviceId`
   *  (`ideal`: a vanished device falls back to the default rather than
   *  failing the switch). */
  private async acquireTrack(
    kind: "audio" | "video",
    deviceId: string,
  ): Promise<MediaStreamTrack | null> {
    try {
      // `exact` for concrete devices: with `ideal`, a stale or busy device
      // id makes gUM silently hand back the default camera — the user picks
      // "the Android cam" and the laptop one keeps broadcasting. Fail loudly
      // instead (a stale id is re-resolved by `retryFreshId`); `default`
      // stays `ideal` (it's a virtual alias, not a real device).
      // Sizes are `ideal` only, no `max`: some cameras (phone cams over
      // ADB-UVC) expose no small modes, and a hard cap would fail the whole
      // acquisition — the call's fixed-geometry scaler caps any size.
      const device =
        deviceId === "default" ? { ideal: "default" } : { exact: deviceId };
      const stream = await navigator.mediaDevices.getUserMedia({
        [kind]: kind === "audio"
          ? {
              echoCancellation: true,
              autoGainControl: true,
              deviceId: device,
            }
          : {
              width: { ideal: 800 },
              height: { ideal: 600 },
              frameRate: { ideal: 30 },
              deviceId: device,
            },
      });
      return kind === "audio"
        ? stream.getAudioTracks()[0]
        : stream.getVideoTracks()[0];
    } catch (err) {
      this.hooks.onLog(`cannot switch ${kind}: ${String(err)}`);
      return null;
    }
  }

  /**
   * Menu ids come from a `listMediaDevices` snapshot; if the device
   * re-enumerated since (replug, ADB-cam restart), the picked id is stale
   * and the `exact` acquisition fails. Match the same device by label in a
   * fresh enumeration and retry under its current id. Returns the track +
   * the id that actually opened, or null.
   */
  private async retryFreshId(
    kind: "audio" | "video",
    label: string | undefined,
    deviceId: string,
  ): Promise<{ track: MediaStreamTrack; deviceId: string } | null> {
    if (!label) return null;
    const fresh = await this.listMediaDevices();
    const pool = kind === "audio" ? fresh.mics : fresh.cams;
    const now = pool.find((d) => d.label === label);
    if (!now || now.deviceId === deviceId) return null;
    this.hooks.onLog(`${kind} device re-enumerated — using its new id`);
    const track = await this.acquireTrack(kind, now.deviceId);
    return track ? { track, deviceId: now.deviceId } : null;
  }

  /** The current preferences snapshot (the dropdown menus' state). */
  mediaState(): MediaPrefs {
    return { ...this.mediaPrefs };
  }

  /** We are in the bubble with `participants` (including us): enter the
   *  call and open the media sessions. */
  private enterCall(participants: UserBrief[], ticket?: string, locked = false): void {
    this.roster = participants;
    if (locked) {
      this.locked = true;
      this.hooks.onCallLock(true);
    }
    const others = participants.filter((u) => u.id !== this.selfId);
    this.setPhase({ p: "in-call", participants: others });
    this.maybeAutoVoiceOnly();
    // Announce our mute/camera preference (it may predate the call).
    this.send.sendCallMute(this.audioOn, this.videoOn);
    this.pushPeers();
    this.hooks.onCallSound("enter");
    this.startMedia(ticket);
  }

  /** (Re)start the media sessions with the call's fresh ticket. No
   *  ticket (server predates the MoQ SFU) means media is off. The video
   *  session rides the ticket; the audio session requests its own
   *  (tickets are single-use, one session per ticket — the split, §11).
   *  Called on entry and on rejoin; re-syncs route their ticket through
   *  `startMediaFromResync` instead. */
  private startMedia(ticket?: string): void {
    this.stopSession();
    if (!ticket || !this.localStream) return;
    this.startVideo(ticket);
    this.ensureAudio();
  }

  /** A re-sync `call_start` / `rejoin` carries a fresh ticket while a
   *  session may be live: start the video session with it only when the
   *  video session is down (restarting a live one would tear down every
   *  peer's downlink to us for nothing), and top up the audio session
   *  while we are at it. */
  private startMediaFromResync(ticket?: string): void {
    if (!ticket) return;
    if (!this.moq && !this.videoStarting) this.startVideo(ticket);
    this.ensureAudio();
  }

  /** Start the VIDEO session with `ticket` (moq.ts). */
  private startVideo(ticket: string): void {
    if (!this.localStream) return;
    // Capture the current generation but never bump it: the sibling audio
    // session starts in the same generation (see `sessionSeq`).
    const seq = this.sessionSeq;
    this.videoStarting = true;
    // The ticket is single-use and rides the path, never a query string
    // (docs/arch/moq-sfu.md).
    const url = `${location.origin}/moq/${ticket}`;
    const name = `call/${this.room}/${this.selfId}.hang`;
    void MoqCall.start({
      url,
      name,
      room: this.room,
      stream: this.localStream,
      // The uplink budget tier is picked from this at encoder build time
      // (P1.3, budget.ts) — the call will not retune it live.
      participants: this.roster.length,
      onLog: (t) => this.hooks.onLog(t),
      onDownlinkChange: () => this.pushPeers(),
      // The session died unexpectedly (network drop, server close): while
      // we are still in the call, ask the server for a fresh ticket and
      // restart. A clean stop() (leaving the call) notifies nothing.
      onEnded: () => this.onVideoEnded(seq),
    })
      .then((c) => {
        this.videoStarting = false;
        // A reset raced the async start: drop the orphaned session.
        if (seq !== this.sessionSeq) {
          c.stop();
          return;
        }
        this.moq = c;
        // Sync the camera gate to the current preference (the signal
        // defaults to `true`; the camera may have been off pre-call).
        c.setVideoEnabled(this.videoOn);
        // A screen share started in flight rides the fresh session.
        if (this.screenStream) c.startScreen(this.screenStream);
        this.syncDownlinks();
        this.pushPeers();
      })
      .catch((err) => {
        this.videoStarting = false;
        this.hooks.onLog(String(err));
      });
  }

  /** Start the AUDIO session with `ticket` (audio.ts — the dedicated
   *  audio connection, docs/dev/latency-optimization.md §11). */
  private startAudio(ticket: string): void {
    if (!this.localStream) return;
    // Capture the current generation but never bump it (see `sessionSeq`).
    const seq = this.sessionSeq;
    this.audioStarting = true;
    const url = `${location.origin}/moq/${ticket}`;
    const name = `call/${this.room}/${this.selfId}.a.hang`;
    void AudioCall.start({
      url,
      name,
      room: this.room,
      stream: this.localStream,
      onLog: (t) => this.hooks.onLog(t),
      onLevel: (id, level) => this.hooks.onPeerLevel(id, level),
      onDownlinkChange: () => this.pushPeers(),
      onEnded: () => this.onAudioEnded(seq),
    })
      .then((c) => {
        this.audioStarting = false;
        if (seq !== this.sessionSeq) {
          c.stop();
          return;
        }
        this.audio = c;
        this.syncDownlinks();
        this.pushPeers();
      })
      .catch((err) => {
        this.audioStarting = false;
        this.hooks.onLog(String(err));
      });
  }

  /** Make sure the audio session is up (or on its way): it needs its
   *  own ticket (one session per ticket), requested through the same
   *  flow the video session uses for recovery. One request at a time;
   *  a stale `onTicket` finds the session already up and ignores it. */
  private ensureAudio(): void {
    if (this.phase.p !== "in-call") return;
    if (this.audio || this.audioStarting || this.audioTicketPending) return;
    if (!this.localStream) return;
    this.audioTicketPending = true;
    this.send.requestTicket();
  }

  /** The video session died while we are still in the call (network
   *  drop, server close, the SFU aborting the session). The ticket it
   *  carried is single-use and a stable roster sends no new
   *  `call_start`, so the only way back is a fresh ticket
   *  (`docs/arch/moq-sfu.md` `ticket` request). A short backoff keeps a
   *  rapidly dying session from spinning the request; leaving the call
   *  cancels the retry via `sessionSeq`. */
  private onVideoEnded(seq: number): void {
    if (seq !== this.sessionSeq) return; // stale session, already replaced
    if (this.phase.p !== "in-call") return;
    if (!this.moq) return;
    this.moq = null;
    window.setTimeout(() => {
      if (this.phase.p !== "in-call") return;
      this.send.requestTicket();
    }, 1000);
  }

  /** The audio session died (see `onVideoEnded`). */
  private onAudioEnded(seq: number): void {
    if (seq !== this.sessionSeq) return; // stale session, already replaced
    if (this.phase.p !== "in-call") return;
    if (!this.audio) return;
    this.audio = null;
    this.audioTicketPending = false;
    window.setTimeout(() => {
      if (this.phase.p !== "in-call") return;
      this.send.requestTicket();
    }, 1000);
  }

  /** A fresh media ticket arrived (docs/arch/moq-sfu.md): spend it on
   *  whichever session is down. The video session goes first (the call
   *  is defined by the camera hangs; the audio session is the priority
   *  add-on), so a ticket requested while BOTH are down repairs the
   *  video, and the audio gets its own from the next request. */
  onTicket(ticket: string): void {
    if (this.phase.p !== "in-call") return;
    if (!this.moq && !this.videoStarting) {
      this.startVideo(ticket);
      return;
    }
    if (!this.audio && !this.audioStarting) {
      this.audioTicketPending = false;
      this.startAudio(ticket);
      return;
    }
    // Both sessions up (or in flight): the ticket is stale — let it
    // expire (30 s TTL).
  }

  /** Stop the media sessions (idempotent). */
  private stopSession(): void {
    this.sessionSeq++;
    this.videoStarting = false;
    this.audioStarting = false;
    this.audioTicketPending = false;
    this.moq?.stop();
    this.moq = null;
    this.audio?.stop();
    this.audio = null;
  }

  /** Ensure both sessions have exactly one downlink per other
   *  participant: add the missing, drop the stale. */
  private syncDownlinks(): void {
    const wanted = new Set(
      this.roster.filter((u) => u.id !== this.selfId).map((u) => u.id),
    );
    const moq = this.moq;
    if (moq) {
      for (const id of [...moq.participantIds()]) {
        if (!wanted.has(id)) moq.removeParticipant(id);
      }
      for (const id of wanted) {
        if (!moq.hasParticipant(id)) moq.addParticipant(id);
      }
    }
    const audio = this.audio;
    if (audio) {
      for (const id of [...audio.ids()]) {
        if (!wanted.has(id)) audio.remove(id);
      }
      for (const id of wanted) {
        if (!audio.has(id)) audio.add(id);
      }
    }
  }

  /** At a full call (10 participants) degrade to voice-only (camera off).
   *  The 📷 button overrides back to video. */
  private maybeAutoVoiceOnly(): void {
    const total = this.roster.length; // includes us
    if (total >= VOICE_ONLY_AT && this.videoOn && this.localStream) {
      this.videoOn = false;
      this.autoVoicedOff = true;
      for (const t of this.localStream.getVideoTracks()) t.enabled = false;
      this.send.sendCallMute(this.audioOn, this.videoOn);
      this.hooks.onLocalMute(this.audioOn, this.videoOn);
      this.hooks.onLog(
        `auto voice-only: ${total} people in the call (camera off — tap 📷 to re-enable)`,
      );
    }
  }

  /** Push the remote roster (state, downlink canvases, presence) to the UI. */
  private pushPeers(): void {
    const views: PeerView[] = this.roster
      .filter((u) => u.id !== this.selfId)
      .map((u) => {
        const dl: DownlinkView | null = this.moq?.view(u.id) ?? null;
        const adl: AudioDownView | null = this.audio?.view(u.id) ?? null;
        const pres = this.presence.get(u.id) ?? { audio: true, video: true, screen: false };
        // Tile state from either session: a peer with only one of the two
        // connections up (its audio or video hang) is still live.
        const state: DownlinkState =
          dl?.status === "live" || adl?.status === "live"
            ? "live"
            : dl?.status === "subscribing" || adl?.status === "subscribing"
              ? "subscribing"
              : "offline";
        return {
          id: u.id,
          name: u.name,
          camera: dl?.canvas ?? null,
          screen: pres.screen ? (dl?.screenCanvas ?? null) : null,
          state,
          delay: adl?.delay ?? 0,
          delayVideo: dl?.videoDelay ?? 0,
          jitter: adl?.jitter ?? 0,
          width: dl?.width ?? 0,
          height: dl?.height ?? 0,
          screenWidth: dl?.screenWidth ?? 0,
          screenHeight: dl?.screenHeight ?? 0,
          audioOn: pres.audio,
          videoOn: pres.video,
          screenOn: pres.screen,
          rtt: this.rtt,
          color: u.color,
          skin: u.skin,
          mid: u.mid,
          bottom: u.bottom,
          top: u.top,
        };
      });
    this.hooks.onPeers(views);
  }

  /** Merge both sessions' per-participant e2e downlink snapshots into
   *  `window.__campfire_moq_down` (the `build:e2e` client only, C14).
   *  The manager is the SINGLE writer of the hook: the video and audio
   *  snapshots are partials (each session fills only its own fields),
   *  and the merged `status` is computed here (live wins) so the two
   *  sessions can never race the shared field. Run on the 1 s roster
   *  tick (the delay/jitter numbers move on their own). */
  private refreshMoqDownHook(): void {
    if (!__CAMPFIRE_DEBUG__) return;
    const hook: Record<string, MoqDownHook> = {};
    const ids = new Set<string>([
      ...(this.moq?.participantIds() ?? []),
      ...(this.audio?.ids() ?? []),
    ]);
    for (const id of ids) {
      const v = this.moq?.snapshot(id) ?? null;
      const a = this.audio?.snapshot(id) ?? null;
      if (!v && !a) continue;
      const status: DownlinkStatus =
        v?.status === "live" || a?.status === "live"
          ? "live"
          : v?.status === "subscribing" || a?.status === "subscribing"
            ? "subscribing"
            : "offline";
      hook[id] = { ...v, ...a, status } as MoqDownHook;
    }
    window.__campfire_moq_down = hook;
  }

  private setPhase(phase: CallPhase): void {
    this.phase = phase;
    // The tiles' latency labels refresh on a 1 s tick while in the call:
    // the downlink delay/jitter move on their own, not with roster or
    // presence events, so a periodic re-push keeps them current.
    if (phase.p === "in-call" && this.statsTimer === null) {
      // One getStats in flight at a time: a slow WebTransport.getStats()
      // must not stack calls that each end in a roster push.
      let rttPending = false;
      this.statsTimer = window.setInterval(() => {
        // Refresh the transport RTT, then push the roster with the fresh
        // value. `getRtt()` resolves immediately on the SSE fallback
        // (null) and rejects-to-null when `getStats()` is unavailable.
        if (rttPending) return;
        rttPending = true;
        void this.send
          .getRtt()
          .catch(() => null)
          .then((v) => {
            rttPending = false;
            this.rtt = v;
            this.pushPeers();
            this.refreshMoqDownHook();
          });
      }, 1000);
    } else if (phase.p !== "in-call" && this.statsTimer !== null) {
      window.clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.hooks.onPhase(phase);
  }

  /** Tear everything down with zero leftovers (docs/dev/testing.md: "no
   *  leaked peer connections" — the session closes, every track stopped). */
  private reset(reason?: string): void {
    this.stopSession();
    this.presence.clear();
    this.silent.clear();
    this.roster = [];
    this.pendingResync = null;
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.localStream = null;
    // Stopping the mic track releases the device; closing the graph
    // releases its AudioContext.
    this.stopMicMeter();
    if (this.micContext) void this.micContext.close().catch(() => {});
    this.micContext = null;
    this.micRaw?.stop();
    this.micRaw = null;
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.screenStream = null;
    this.screenOn = false;
    this.hooks.onLocalScreen(false);
    this.hooks.onLocalScreenStream(null);
    this.locked = false;
    this.hooks.onCallLock(false);
    this.hooks.onLocalStream(null);
    this.hooks.onPeers([]);
    // Leaving the call: the 🎤/📷 preferences persist (the top-bar buttons
    // are global); only the auto voice-only degradation is undone.
    if (this.autoVoicedOff) {
      this.videoOn = true;
      this.autoVoicedOff = false;
    }
    this.hooks.onLocalMute(this.audioOn, this.videoOn);
    if (reason) this.hooks.onLog(reason);
    this.setPhase({ p: "idle" });
  }
}
