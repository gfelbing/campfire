//! Wire protocol types, mirroring `campfire-protocol` on the server.
//!
//! Reliable stream: newline-delimited JSON. Datagrams: one MovementBatch
//! JSON object per datagram (docs/arch/protocol.md).

export type Dir = "n" | "s" | "e" | "w";

/** Presence status (the profile menu): `online` = normal calls with mic +
 *  camera; `busy` = auto-set when the window loses focus, calls auto-join
 *  muted; `brb` = manual "be right back", calls auto-join muted; `dnd` =
 *  no call starts. Wire-compat: the legacy `away` value reads as `busy`. */
export type OwnStatus = "online" | "busy" | "brb" | "dnd";

export interface UserState {
  id: string;
  name: string;
  x: number;
  y: number;
  d: Dir;
  /** `sz`: the user stands inside a silentZone (README roadmap "Map
   *  enhancements"). Only sent when true. */
  sz?: boolean;
  /** The user's chosen color (`#rrggbb`); present when they set one. */
  color?: string;
  /** The user's chosen look (metrocity sheet rows): skin, garments,
   *  head layer. Absent means "derived from the name" (the client's
   *  stable hash). */
  skin?: number;
  mid?: number;
  bottom?: number;
  top?: number;
  /** The user's presence status; absent means `online`. */
  status?: OwnStatus;
}

export interface UserBrief {
  id: string;
  name: string;
  /** The user's chosen avatar color (`#rrggbb`); present when they set one. */
  color?: string;
  /** The user's chosen look (metrocity sheet rows): skin, garments,
   *  head layer. Absent means "derived from the name" (the client's
   *  stable hash). */
  skin?: number;
  mid?: number;
  bottom?: number;
  top?: number;
  /** The user's presence status; absent means `online`. */
  status?: OwnStatus;
}

/** Which chat a message belongs to (issues.md #2): the room-wide chat or
 *  the bubble-local one (visible only while in a call). */
export type ChatScope = "room" | "call";

export interface ChatMsg {
  from: string;
  name: string;
  text: string;
  ts: number;
  /** Room chat or bubble chat; absent means `room` (pre-0.0.9 sender). */
  scope?: ChatScope;
}

export type ErrorCode =
  | "bad_message"
  | "rate_limited"
  | "room_full"
  | "name_too_long"
  | "chat_too_long"
  | "unknown_room"
  | "call_not_allowed";

// --- server → client -------------------------------------------------------

export type ServerMsg =
  | {
      t: "hello";
      you: string;
      room: string;
      /** Reconnect token (docs/arch/protocol.md): resend it in `join` to restore this
       *  identity after a dropped connection. */
      token: string;
      users: UserState[];
      /** The room's current call participants (empty when no call) — the
       *  authoritative catch-up so a reconnected client knows whether the
       *  call survived the drop. */
      call: UserBrief[];
      /** The user's media ticket when they are in an active call
       *  (reconnect catch-up, docs/arch/moq-sfu.md). Present only then. */
      ticket?: string;
      /** The user's call is locked against new joiners (reconnect catch-up
       *  for `call_lock`). Only present when true. */
      call_locked?: boolean;
      /** The version of the client bundle this server serves (the `version`
       *  file the client build writes into `client/dist`, docs/arch/protocol.md).
       *  When it differs from the page's own build version, the page offers a
       *  refresh. Absent on servers without the file. */
      client_version?: string;
    }
  | { t: "joined"; user: UserBrief }
  | { t: "left"; id: string }
  | { t: "chat"; from: string; name: string; text: string; ts: number; scope?: ChatScope }
  | { t: "typing"; id: string; on: boolean }
  /** `id`'s presence status changed (profile menu); not sent to the sender. */
  | { t: "status"; id: string; status: OwnStatus }
  | {
      t: "call_start";
      room: string;
      participants: UserBrief[];
      /** Zone call: the `jitsiRoom` name of the bounding zone (README roadmap
       *  "Map enhancements"); only present for zone calls. */
      zone?: string;
      /** The recipient's media ticket when they are a participant of this
       *  call (docs/arch/moq-sfu.md); bystanders get the roster but no ticket. */
      ticket?: string;
      /** The call is locked against new joiners (docs/arch/protocol.md
       *  `call_lock`); only present when true. */
      locked?: boolean;
    }
  | { t: "call_leave"; id: string; zone?: string }
  | { t: "call_end"; reason: string; zone?: string }
  | { t: "call_mute"; id: string; audio: boolean; video: boolean }
  | { t: "call_screen"; id: string; on: boolean }
  /** `from` locked/unlocked the call they are in (docs/arch/protocol.md
   *  `call_lock`); room-wide, sender included (as confirmation). */
  | { t: "call_lock"; from: string; on: boolean }
  | {
      /** A fresh media ticket (docs/arch/moq-sfu.md): the reply to `ticket`,
       *  sent only to the requester. */
      t: "ticket";
      ticket: string;
    }
  | {
      /** Stepped onto an `exitUrl` zone: the server resolved the URL to a
       *  map id (README roadmap "Map enhancements"); navigate there with
       *  the same name + color. */
      t: "navigate";
      map: string;
    }
  | { t: "error"; code: ErrorCode };

// --- client → server -------------------------------------------------------

export type ClientMsg =
  | {
      t: "join";
      room: string;
      name: string;
      avatar?: { color: string; skin?: number; top?: number; mid?: number; bottom?: number };
      /** Reconnect token (docs/arch/protocol.md): restore the previous identity. */
      token?: string;
      /** The joiner's presence status; absent means `online`. */
      status?: OwnStatus;
    }
  | { t: "chat"; text: string; scope?: ChatScope }
  | { t: "typing"; on: boolean }
  /** Presence status changed (the profile menu): `dnd` opts out of
   *  proximity calls, `busy`/`brb` auto-joins them muted. */
  | { t: "status"; status: OwnStatus }
  /** Leave the room immediately (docs/arch/protocol.md): used for room switching, the
   *  server tears the session down right away. */
  | { t: "leave" }
  /** Opt out of proximity bubbles (docs/arch/protocol.md): leaves the current bubble
   *  at once and prevents joining; `off: false` opts back in. */
  | { t: "bubble"; off: boolean }
  | { t: "call_mute"; audio: boolean; video: boolean }
  /** Presence: we started/stopped screen sharing (camera track replaced). */
  | { t: "call_screen"; on: boolean }
  /** Lock (or unlock) our call against new joiners (docs/arch/protocol.md
   *  `call_lock`); any participant may toggle it. */
  | { t: "call_lock"; on: boolean }
  | { t: "call_leave" }
  /** Ask for a fresh media ticket (docs/arch/moq-sfu.md): the sender's
   *  current call membership is re-checked; the reply is `ticket`. */
  | { t: "ticket" }
  /** Keepalive (docs/arch/protocol.md): the server ignores it; the stream activity
   *  alone resets the server's idle timeout, so a stationary user keeps
   *  their session (and identity + position) alive. */
  | { t: "ping" };

// --- datagrams -------------------------------------------------------------

export interface MovementEntry {
  id: string;
  x: number;
  y: number;
  d: Dir;
  /** 0 = idle, 1 = moving. */
  mv: number;
  /** Monotonic sequence number; the client keeps the newest. */
  s: number;
  /** `sz` (README roadmap "Map enhancements"): the sender stands inside a
   *  `silentZone` — remote audio from them is muted. Only sent when true. */
  sz?: boolean;
}

export interface MovementBatch {
  m: MovementEntry[];
}

export function encodeLine(msg: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(msg) + "\n");
}
