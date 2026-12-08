//! Wire protocol for Campfire's realtime channel.
//!
//! This crate is **pure data + codec** — no IO, no async. It defines the JSON
//! message types that travel over the WebTransport reliable stream (presence,
//! chat) and over QUIC datagrams (movement). Keeping it free of side effects
//! makes it trivially unit-testable and lets the server, the test clients, and
//! (later) load-test tools share one definition of the protocol.
//!
//! See docs/arch/protocol.md (Realtime protocol) for the message catalogue.
//!
//! Wire encoding: **newline-delimited JSON** on the reliable stream; one JSON
//! object per datagram.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Direction an avatar faces.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Dir {
    #[serde(rename = "n")]
    North,
    #[serde(rename = "s")]
    South,
    #[serde(rename = "e")]
    East,
    #[serde(rename = "w")]
    West,
}

/// A user's presence status (the profile menu): `online` (normal calls with
/// mic + camera), `busy` (auto-set when the window loses focus; calls
/// auto-join muted), `brb` (manual "be right back"; calls auto-join muted)
/// or `dnd` (no call starts). The legacy wire value `away` (before the
/// busy/brb split) reads as `busy`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    #[default]
    Online,
    #[serde(alias = "away")]
    Busy,
    Brb,
    Dnd,
}

/// Visual customization chosen by the user.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Avatar {
    pub color: String,
    /// The chosen base sprite row (a `client/public/metrocity/body.png`
    /// skin row); `None` means "derived from the name" (older clients
    /// and users who never opened the profile menu).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skin: Option<u8>,
    /// The chosen upper-body garment (a `client/public/metrocity/mid.png`
    /// row).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mid: Option<u8>,
    /// The chosen lower-body garment (a `client/public/metrocity/bottom.png`
    /// row).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bottom: Option<u8>,
    /// The chosen head layer (a `client/public/metrocity/top.png` row:
    /// hair styles first, then caps; hair is tinted with the color).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top: Option<u8>,
}

/// Another user, by id, name and (optional) chosen color (presence events).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserBrief {
    pub id: String,
    pub name: String,
    /// The user's chosen avatar color (`#rrggbb`); present when they set one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// The user's chosen pixel-art look: base row, garments and head
    /// layer (`client/public/metrocity/` sheet rows); absent means
    /// "derived from the name" (the client's stable hash).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skin: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mid: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bottom: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top: Option<u8>,
    /// The user's presence status; `None` means `online` (the default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<Status>,
}

/// Full state of a user as seen in a room snapshot (`hello`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UserState {
    pub id: String,
    pub name: String,
    pub x: f32,
    pub y: f32,
    pub d: Dir,
    /// `sz`: the user stands inside a silentZone (README roadmap "Map
    /// enhancements"). Only sent when true.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sz: bool,
    /// The user's chosen avatar color (`#rrggbb`); present when they set one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// The user's chosen pixel-art look: base row, garments and head
    /// layer (`client/public/metrocity/` sheet rows); absent means
    /// "derived from the name" (the client's stable hash).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skin: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mid: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bottom: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top: Option<u8>,
    /// The user's presence status; `None` means `online` (the default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<Status>,
}

/// Which chat a message belongs to (issues.md #2): the room-wide chat or
/// the bubble-local one (visible only while in a call).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatScope {
    #[default]
    Room,
    Call,
}

/// A chat message (live events; campfire keeps no chat history — messages
/// are delivered to whoever is present and gone with the session).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMsg {
    pub from: String,
    pub name: String,
    pub text: String,
    /// Unix timestamp (seconds).
    pub ts: u64,
    /// Room chat or bubble chat; absent on pre-0.0.9 senders means `room`.
    #[serde(default)]
    pub scope: ChatScope,
}

/// Why the server rejected something (docs/arch/protocol.md `error`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// Malformed or not allowed in the current state.
    BadMessage,
    /// Per-session rate limit exceeded.
    RateLimited,
    /// Room is at its user cap.
    RoomFull,
    /// Nickname exceeds the length limit.
    NameTooLong,
    /// Chat text exceeds the length limit.
    ChatTooLong,
    /// Room id is not a known map.
    UnknownRoom,
    /// Call signaling state violation: not in the room together, sender
    /// not a participant, or a call is already in progress (docs/arch/protocol.md).
    CallNotAllowed,
}

/// Client → server, reliable stream.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ClientMsg {
    Join {
        room: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        avatar: Option<Avatar>,
        /// Reconnect token from a previous `hello` (docs/arch/protocol.md): restores the
        /// old identity within the server's reconnect window instead of
        /// creating a new user.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        token: Option<String>,
        /// The joiner's presence status (the profile menu); `None` means
        /// `online` (the default).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<Status>,
    },
    Chat {
        text: String,
        /// Room chat or bubble chat (issues.md #2); absent means `room`.
        #[serde(default)]
        scope: ChatScope,
    },
    Typing {
        on: bool,
    },
    /// The sender's presence status changed (the profile menu): `dnd` opts
    /// out of proximity calls, `busy`/`brb` auto-joins them muted. Broadcast to
    /// the room as `ServerMsg::Status` (the user list shows it).
    Status {
        status: Status,
    },
    /// Leave the current room immediately (no reconnect grace period). The
    /// server tears the session down; the client reconnects elsewhere if it
    /// wants to be somewhere (room switcher).
    Leave,
    /// Presence toggle for proximity calls (docs/arch/protocol.md): `off` disables
    /// auto-joining (and leaves the current call). Bubbles are computed by
    /// the server from positions; this only opts in or out.
    Bubble {
        off: bool,
    },
    /// Presence: the sender's mute/camera state flipped (track.enabled).
    /// Broadcast to every other call participant.
    CallMute {
        audio: bool,
        video: bool,
    },
    /// Presence: the sender started/stopped screen sharing (the camera
    /// video track is replaced by the screen). Broadcast to every other
    /// call participant.
    CallScreen {
        on: bool,
    },
    /// Lock (or unlock) the sender's call: while locked, the bubble
    /// engine no longer draws new joiners into it (existing members and
    /// leavers are unaffected). Any participant may toggle it. Broadcast
    /// to every other call participant; also rides in `call_start` and
    /// `hello` as catch-up state.
    CallLock {
        on: bool,
    },
    /// Leave the current call (1:1 or huddle).
    CallLeave,
    /// Request a fresh media ticket (docs/arch/moq-sfu.md): the sender's
    /// current call membership is re-checked and a new ticket minted. The
    /// client asks when its MoQ session died mid-call — the original
    /// ticket is single-use and a stable roster sends no new
    /// `call_start`, so without this the media stays dead until the
    /// roster next changes. Refused (`call_not_allowed`) when the sender
    /// is not in a call.
    Ticket,
    /// Keepalive (docs/arch/protocol.md): the server ignores it. The stream activity
    /// alone resets the server's idle timeout, so a stationary user (no
    /// movement, no chat) keeps their session — and with it their identity
    /// and position — alive.
    Ping,
}

/// Server → client, reliable stream.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ServerMsg {
    Hello {
        you: String,
        room: String,
        /// This session's reconnect token: send it back in `join` after a
        /// dropped connection to restore this identity (docs/arch/protocol.md).
        token: String,
        users: Vec<UserState>,
        /// The room's current call participants (empty when no call is
        /// running): the authoritative catch-up for badges and mid-call
        /// rejoin (docs/arch/protocol.md).
        call: Vec<UserBrief>,
        /// The user's media ticket when they are in an active call
        /// (reconnect catch-up; docs/arch/moq-sfu.md). Present only then.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ticket: Option<String>,
        /// The user's call is locked against new joiners (reconnect catch-up
        /// for `call_lock`). Only sent when true.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        call_locked: bool,
        /// The version of the client bundle this server serves (the
        /// `version` file the client build writes into `client/dist`,
        /// docs/arch/protocol.md): an outdated page compares it with its
        /// own build version and offers a refresh. Absent when the server
        /// has no version file (very old builds, incomplete dev dist).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_version: Option<String>,
    },
    Joined {
        user: UserBrief,
    },
    Left {
        id: String,
    },
    Chat {
        from: String,
        name: String,
        text: String,
        ts: u64,
        /// Room chat or bubble chat (issues.md #2).
        #[serde(default)]
        scope: ChatScope,
    },
    Typing {
        id: String,
        on: bool,
    },
    /// `id`'s presence status changed (profile menu); not sent to the sender
    /// (their UI already updated itself).
    Status {
        id: String,
        status: Status,
    },
    /// A call (re)started or someone joined: everyone in the room gets the
    /// full participant list (the authoritative catch-up for badges and
    /// mid-call rejoin, docs/arch/protocol.md).
    CallStart {
        room: String,
        participants: Vec<UserBrief>,
        /// Zone-call marker: the `jitsiRoom` name of the zone the call is
        /// bounded by (client highlights the rectangle instead of the
        /// proximity-bubble circle). Only sent when set.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        zone: Option<String>,
        /// The recipient's media ticket when the recipient is a
        /// participant of this call (docs/arch/moq-sfu.md). Bystanders get
        /// the roster for the badge but no ticket. Present only for
        /// participants.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ticket: Option<String>,
        /// The call is locked against new joiners (docs/arch/protocol.md
        /// `call_lock`). Only sent when true.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        locked: bool,
    },
    /// A participant left an ongoing call. `zone` marks the call (only
    /// sent when it is a zone call).
    CallLeave {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        zone: Option<String>,
    },
    /// The call is over (no participants left). `reason` is `last_left`
    /// (docs/arch/protocol.md). `zone` marks the call (only sent when it is a zone
    /// call); rooms can carry several concurrent calls.
    CallEnd {
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        zone: Option<String>,
    },
    /// `id`'s mute/camera state changed.
    CallMute {
        id: String,
        audio: bool,
        video: bool,
    },
    /// `id` started/stopped screen sharing.
    CallScreen {
        id: String,
        on: bool,
    },
    /// `id` locked/unlocked the call they are in (docs/arch/protocol.md
    /// `call_lock`). Broadcast to the call's other participants; not sent
    /// to the sender (their UI already updated itself).
    CallLock {
        from: String,
        on: bool,
    },
    /// The user stepped onto an `exitUrl` zone: the server resolved the URL
    /// to a target map id (README roadmap "Map enhancements"; the server is
    /// the rule owner) and the client navigates there with the same name
    /// and color.
    Navigate {
        map: String,
    },
    /// A fresh media ticket for the requesting user's current call
    /// (docs/arch/moq-sfu.md): the reply to `ticket`. Sent only to the
    /// requester.
    Ticket {
        ticket: String,
    },
    Error {
        code: ErrorCode,
    },
}

/// One movement delta — datagram space, coordinates in 0.1-tile resolution.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MovementEntry {
    pub id: String,
    pub x: f32,
    pub y: f32,
    pub d: Dir,
    /// Moving flag (`mv` on the wire): 0 = idle, 1 = moving.
    #[serde(rename = "mv")]
    pub moving: u8,
    /// Monotonic sequence number (`s`); the client keeps the newest entry.
    #[serde(rename = "s")]
    pub seq: u64,
    /// `true` = the sender stands inside a `silentZone` (README roadmap
    /// "Map enhancements"): remote audio from them is muted. Only sent
    /// when true.
    #[serde(rename = "sz", default, skip_serializing_if = "std::ops::Not::not")]
    pub silent: bool,
}

/// Batch of movement deltas — one datagram per room per server tick.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MovementBatch {
    pub m: Vec<MovementEntry>,
}

#[derive(Debug, Error)]
#[error("invalid JSON message: {0}")]
pub struct CodecError(#[from] serde_json::Error);

/// Encode one message as a JSON line (including the trailing newline).
pub fn to_line<T: Serialize>(msg: &T) -> String {
    // JSON strings never contain raw newlines, so the line cannot split.
    let mut s = serde_json::to_string(msg).expect("protocol messages always serialize");
    s.push('\n');
    s
}

/// Decode one JSON line into a message.
pub fn from_line<T: DeserializeOwned>(line: &str) -> Result<T, CodecError> {
    Ok(serde_json::from_str(line)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_join_roundtrip() {
        let msg = ClientMsg::Join {
            room: "office-1".into(),
            name: "georg".into(),
            avatar: Some(Avatar {
                color: "#e05f38".into(),
                skin: None,
                mid: None,
                bottom: None,
                top: None,
            }),
            token: None,
            status: None,
        };
        let line = to_line(&msg);
        assert!(line.starts_with(r#"{"t":"join""#));
        assert!(line.ends_with('\n'));
        assert_eq!(from_line::<ClientMsg>(&line).unwrap(), msg);
    }

    #[test]
    fn server_hello_roundtrip() {
        let msg = ServerMsg::Hello {
            you: "u_1f3a9c02".into(),
            room: "office-1".into(),
            token: "9f3ab1c2".into(),
            users: vec![UserState {
                id: "u_77ab".into(),
                name: "jules".into(),
                x: 40.0,
                y: 12.0,
                d: Dir::South,
                sz: false,
                color: Some("#e05f38".into()),
                skin: Some(3),
                mid: Some(1),
                bottom: Some(4),
                top: Some(2),
                status: Some(Status::Busy),
            }],
            call: vec![UserBrief {
                id: "u_77ab".into(),
                name: "jules".into(),
                color: None,
                skin: None,
                mid: None,
                bottom: None,
                top: None,
                status: None,
            }],
            // A minted media ticket (docs/arch/moq-sfu.md): 32 random bytes,
            // hex-encoded.
            ticket: Some("9f3ab1c2de4708ab".repeat(4)),
            call_locked: false,
            client_version: None,
        };
        let line = to_line(&msg);
        // Absent when None: old clients ignore the field anyway, and the
        // omission keeps the hello compact on the common path.
        assert!(!line.contains("client_version"));
        assert_eq!(from_line::<ServerMsg>(&line).unwrap(), msg);
        // Present when known: round-trips.
        let with_version = r#"{"t":"hello","you":"u_1","room":"r","token":"t","users":[],"call":[],"client_version":"0.0.34"}"#;
        let msg: ServerMsg = from_line(with_version).unwrap();
        if let ServerMsg::Hello { client_version, .. } = msg {
            assert_eq!(client_version.as_deref(), Some("0.0.34"));
        } else {
            panic!("expected hello");
        }
    }

    #[test]
    fn unknown_message_type_is_rejected() {
        assert!(from_line::<ClientMsg>(r#"{"t":"bogus"}"#).is_err());
    }

    #[test]
    fn client_ping_roundtrip() {
        let line = to_line(&ClientMsg::Ping);
        assert_eq!(line, "{\"t\":\"ping\"}\n");
        assert_eq!(from_line::<ClientMsg>(&line).unwrap(), ClientMsg::Ping);
    }

    #[test]
    fn status_roundtrip() {
        let msg = ClientMsg::Status {
            status: Status::Dnd,
        };
        let line = to_line(&msg);
        assert!(line.contains(r#""status":"dnd""#));
        assert_eq!(from_line::<ClientMsg>(&line).unwrap(), msg);
        let srv = ServerMsg::Status {
            id: "u_1".into(),
            status: Status::Brb,
        };
        let line = to_line(&srv);
        assert!(line.contains(r#""status":"brb""#));
        assert_eq!(from_line::<ServerMsg>(&line).unwrap(), srv);
    }

    #[test]
    fn legacy_away_status_reads_as_busy() {
        // Pre-split clients send `away`; it reads as `busy` (issues #3), so
        // an old client never looks offline or unknown.
        let srv: ServerMsg = from_line(r#"{"t":"status","id":"u_1","status":"away"}"#).unwrap();
        assert_eq!(
            srv,
            ServerMsg::Status {
                id: "u_1".into(),
                status: Status::Busy
            }
        );
    }

    #[test]
    fn status_defaults_to_online_when_absent() {
        let brief: UserBrief = serde_json::from_str(r#"{"id":"u_1","name":"n"}"#).unwrap();
        assert_eq!(brief.status, None);
    }

    #[test]
    fn movement_batch_roundtrip() {
        let msg = MovementBatch {
            m: vec![MovementEntry {
                id: "u_1".into(),
                x: 41.5,
                y: 12.75,
                d: Dir::East,
                moving: 1,
                seq: 4821,
                silent: false,
            }],
        };
        let line = to_line(&msg);
        assert!(line.contains(r#""mv":1"#) && line.contains(r#""s":4821"#));
        assert_eq!(from_line::<MovementBatch>(&line).unwrap(), msg);
    }

    #[test]
    fn avatar_is_optional_on_join() {
        let no_avatar = ClientMsg::Join {
            room: "r".into(),
            name: "n".into(),
            avatar: None,
            token: None,
            status: None,
        };
        assert_eq!(
            from_line::<ClientMsg>(&to_line(&no_avatar)).unwrap(),
            no_avatar
        );
        assert_eq!(
            from_line::<ClientMsg>(r#"{"t":"join","room":"r","name":"n"}"#).unwrap(),
            no_avatar
        );
    }
}
