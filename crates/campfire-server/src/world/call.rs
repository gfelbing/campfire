//! Per-room call state (docs/arch/protocol.md): proximity bubbles and zone calls.
//!
//! One `Option<Call>` per room, plus one per occupied `jitsiRoom` zone. The
//! server *computes* the call from avatar positions in the 50 ms tick
//! ([`crate::world::World::tick`]) — walking within the join radius of a
//! participant pulls you in; walking (or toggling) out drops you immediately.
//! The server never touches media (it rides the MoQ SFU, docs/arch/moq-sfu.md); it
//! only tracks who is in which call and each participant's
//! mute/camera/screen presence.
//!
//! Call *state* is room-wide (it powers the avatars' headphone badge and the
//! zone-rectangle highlight).

use std::collections::HashMap;

use campfire_protocol::{Avatar, UserBrief};

use crate::world::UserId;

/// Per-participant presence flags (docs/arch/protocol.md: `call_mute` is presence
/// only — the client flips `track.enabled`, no renegotiation).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ParticipantFlags {
    /// `true` = audio on (speaking), `false` = muted.
    pub audio: bool,
    /// `true` = camera on, `false` = off.
    pub video: bool,
    /// `true` = the camera video track carries the screen share.
    pub screen: bool,
}

/// One call participant: their name, their avatar (from the room roster —
/// the call UI renders the profile icon on camera-off tiles) and their
/// presence flags.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Participant {
    pub name: String,
    /// The user's chosen avatar at join time; `None` means "derived from
    /// the name" on the client.
    pub avatar: Option<Avatar>,
    pub flags: ParticipantFlags,
}

/// An in-flight proximity call in one room.
#[derive(Debug, Clone, Default)]
pub struct Call {
    /// Call id: assigned by the world (monotonic per process). Names the
    /// call's media origin (docs/arch/moq-sfu.md) and rides in media tickets.
    pub id: u64,
    /// Participants: id → participant (name, avatar, flags).
    pub participants: HashMap<UserId, Participant>,
    /// `jitsiRoom` zone call (README roadmap "Map enhancements"): the call
    /// is bounded by the zone's rectangle instead of the one-tile bubble
    /// radius. `None` = ordinary proximity bubble.
    pub zone: Option<String>,
    /// Locked against new joiners (docs/arch/protocol.md `call_lock`):
    /// `bubble_joins` skips the call and `create_proximity_call` treats it
    /// as closed (a nearby pair forms their own bubble, the same way an
    /// over-cap call is bypassed). Existing members and leavers are
    /// unaffected; a new call starts unlocked.
    pub locked: bool,
}

impl Call {
    /// A call with its first participants (id → (name, avatar)). They are
    /// already in the call — there is no offer/answer: media rides the MoQ SFU
    /// (docs/arch/moq-sfu.md), so no peer is ever an "offerer".
    pub fn new(id: u64, entries: impl Iterator<Item = (UserId, String, Option<Avatar>)>) -> Self {
        let mut call = Call {
            id,
            ..Self::default()
        };
        for (id, name, avatar) in entries {
            call.participants.insert(
                id,
                Participant {
                    name,
                    avatar,
                    flags: ParticipantFlags {
                        audio: true,
                        video: true,
                        screen: false,
                    },
                },
            );
        }
        call
    }

    /// Whether `id` is a participant of this call.
    pub fn contains(&self, id: &str) -> bool {
        self.participants.contains_key(id)
    }

    /// All participants as presence briefs (name and avatar), id-sorted
    /// for stable ordering.
    pub fn participant_list(&self) -> Vec<UserBrief> {
        let mut out: Vec<UserBrief> = self
            .participants
            .iter()
            .map(|(id, p)| UserBrief {
                id: id.clone(),
                name: p.name.clone(),
                // The call tracks the avatar too: the client's call UI
                // renders the profile icon on camera-off tiles from it.
                color: p.avatar.as_ref().map(|a| a.color.clone()),
                skin: p.avatar.as_ref().and_then(|a| a.skin),
                mid: p.avatar.as_ref().and_then(|a| a.mid),
                bottom: p.avatar.as_ref().and_then(|a| a.bottom),
                top: p.avatar.as_ref().and_then(|a| a.top),
                status: None,
            })
            .collect();
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_call() -> Call {
        Call::new(
            1,
            [
                (
                    "u_aaa".to_owned(),
                    "alice".to_owned(),
                    Some(Avatar {
                        color: "#ff0000".to_owned(),
                        skin: Some(1),
                        mid: Some(2),
                        bottom: Some(3),
                        top: Some(4),
                    }),
                ),
                ("u_bbb".to_owned(), "bob".to_owned(), None),
            ]
            .into_iter(),
        )
    }

    #[test]
    fn participant_list_is_sorted_and_complete() {
        let call = sample_call();
        assert_eq!(
            call.participant_list(),
            vec![
                UserBrief {
                    id: "u_aaa".into(),
                    name: "alice".into(),
                    color: Some("#ff0000".into()),
                    skin: Some(1),
                    mid: Some(2),
                    bottom: Some(3),
                    top: Some(4),
                    status: None,
                },
                UserBrief {
                    id: "u_bbb".into(),
                    name: "bob".into(),
                    color: None,
                    skin: None,
                    mid: None,
                    bottom: None,
                    top: None,
                    status: None,
                },
            ]
        );
    }
}
