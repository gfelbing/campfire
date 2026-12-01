# Testing

| Suite | Where | How to run |
|---|---|---|
| Unit | `crates/*` | `just test` (part of `cargo test --workspace`) |
| Integration | `crates/campfire-server/tests/` | `just test` |
| Headless E2E | `tools/e2e/` | `just e2e` (needs a server built by `just e2e-build`) — or `just ci-e2e`, the self-contained gate (builds everything, needs port 8443 free) |
| MoQ call E2E | `tools/e2e/moq.js` | `just moq-e2e` |
| MoQ N-way scale probe | `tools/e2e/moqn.js` | `just moqn` (default 3 tabs), `just moq10` (the 10-way probe, `--liveness audio`) |
| Load | `tools/loadtest/` | `just loadtest` (needs a running server) |

## Unit

Protocol codec round-trips, Tiled parsing, walkability, movement validation
(speed/walkability/bounds/staleness), bubble engine transitions, room/call
caps (full maps refuse joins; full calls re-admit the nearest bystander when
a seat frees — including twelve users landing on the same tile forming one
capped call plus a bystander bubble, not six parallel pairs), room-id
validation. The protocol crate has no IO, so its codec is exhaustively tested
in isolation.

## Integration (real QUIC/WebTransport clients on ephemeral ports)

- join/hello/leave (`wt.rs`), movement batching,
- bubble lifecycle: six-member huddle, mid-call drop/reconnect, walk-away
  (`huddle.rs`, `call.rs`),
- reconnect identity with zero flicker (`reconnect.rs`),
- chat under 5% packet loss,
- HTTP/3 API surface (`http3.rs`),
- the SSE+POST fallback carries the full catalogue (`sse.rs`),
- MoQ SFU wiring and ticket admission (`moq.rs`).

## Headless E2E (`tools/e2e`)

Headless Chromium with **fake media** over HTTP/3 (no permission prompts):
two pages join via URL, chat broadcasts, a bubble forms and tears down on
walk-away. `tools/e2e/moq.js` runs two real browser clients against the SFU
(publisher streaming live, subscriber rendering frames — a sanity bound, not a
pixel-perfect check). `tools/e2e/moqn.js` scales that: N tabs (default 3,
`just moq10` for the 10-way call cap) form one bubble call and the hold
asserts cap enforcement (client roster and the `campfire_call_participants`
gauge agree), the 240 ms adaptive-delay ceiling, and subscription liveness —
the media-quality steps stay pairwise in `moq.js`, the probe measures
fan-out load. At 10-way on a saturated machine it runs with `--liveness
audio` (video is reported, not gated: a tab permanently behind the live edge
drops every video frame by design). All three are local gates — the check
workflow runs `just ci` only.

## Load (`tools/loadtest`)

A ramped QUIC bot swarm: joins rooms, walks, forms bubbles, toggles mute.
Verified 50 users / 2 rooms / 2 live bubbles with mean tick 0.16 ms. Exposes
its own counters for the driver to scrape (`/metrics` shape).
