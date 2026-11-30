# Packet loss & reordering plan (audio artifacts)

Status: **in progress** (see §4 for what has landed and what remains). Symptom: calls have good latency, but under loss/reordering the audio
produces weird sounds (clicks, gaps, robotic fragments). Goal: make loss inaudible-ish
without giving back the latency budget.

## 1. Where the artifacts come from

- **Reliable/ordered transport + a 40 ms ring.** Audio frames go as groups over
  ordered reliable QUIC streams (`@moq/publish` → SFU → `@moq/watch`; the datagram
  path in `moq-net` is unused for media). A lost packet stalls the stream until
  retransmission lands; the audio ring (`AUDIO_DELAY_MS = 40`, backlog budget 4×,
  `client/src/call/moq.ts`) drains out during the stall and then receives a burst —
  underrun + catch-up = the "weird sound".
- **FEC already on, but unverified.** `useinbandfec: true, packetlossperc: 10` at
  48 kbps / 20 ms frames (moq.ts uplink encoder). FEC only reconstructs the *next*
  frame after a loss; a burst of ≥2 lost frames, or loss inside the first 60 ms group
  after a keyframe-style stall, is not covered. We have never measured reconstruction
  vs. pass-through gaps.
- **Reordering → silent drops.** `@moq/watch` audio `Order` (`order.d.ts`): after the
  initial hold, any frame older than the last decoded frame is *not admitted*. On the
  wire QUIC streams are ordered, so true reorder should be rare — but the SFU fanout
  (`crates/campfire-server/src/moq/fanout.rs`) serves each rendition per subscriber
  across streams, and subscription resets / re-anchor storms (see the
  decode-stall watchdog in moq.ts) can present the decoder with out-of-order or
  reset timelines. Each dropped-by-`admit` frame is a 20 ms gap.
- **No PLC fallback.** A frame that never arrives is simply absent from the ring:
  silence/gap, no Opus packet-loss concealment is inserted decoder-side.

## 2. Plan

Ordered by measurement-first discipline; each step is independently testable with the
existing e2e hooks (`__campfire_moq_down`: `jitter`, `bufferedMs`, `audClock`,
`audBuf`) plus a loss emulator.

### Step 0 — Reproduce and instrument (no behavior change)

- Add a loss/reorder emulator to the e2e path: `tc netem` on the server pod, or a
  user-space shim in `tools/e2e` — parametrize loss % (1/5/10/20) and reorder depth.
- Extend the audio decoder stats (e2e hook): count `Order.admit` rejections,
  ring underruns/overruns, and (if reachable from `Stats`) FEC-reconstructed frames.
- Baseline: record mouth-to-ear audio via the existing `__campfire_audio_capture`
  recorder at each loss setting; grade with PESQ/STOI or a simple gap-length
  histogram.

**Acceptance:** a reproducible artifact signature (underrun vs. admit-drop vs. gap)
for each loss pattern; numbers before any fix.

### Step 1 — Adaptive audio delay (client) — retried, underrun-driven

**First attempt: reverted.** The 1 Hz tick drove `audDelaySig`/
`audBufferSig` toward `clamp(jitter × 2, 40, 320)` from the `Sync` clock's
jitter output. Two fatal problems, both observed in a local two-tab setup
(audio delay ballooned to ~2.5 s):

1. **The signal lies on clean paths.** `Sync.out.jitter` read ~100–200 ms
   in every environment we measured, including a healthy 3-tab local
   call — the estimate is arrival-shape based and never settles near the
   true network jitter, so the target pinned at the cap permanently.
2. **Each push is churn.** Pushing the delay signal re-ran the watch
   library's subscribe effects (the same re-anchor churn as a
   re-announce): re-subscribe → ring re-anchor → gap → jitter estimate
   rises → push again. A feedback loop, capped only by the ceiling.

**Retry (shipped): both failure modes are removed at the source.**

- **Driver = the underrun edge.** The 1 Hz stall watchdog
  (`moq.ts::checkStalls`) watches the ring's `stalled` flag per downlink:
  a false→true edge means the playhead parked — the user just heard
  silence. That quantity is *zero on clean paths*, which is the
  requirement this step has carried since the revert. (The other
  candidate, probe RTT, measures the network; the user's artifacts came
  from a loaded *main thread* — the OpenH264 decode path and the
  paced-insert loop competing for the same thread — and only the local
  ring knows about that.)
- **No churn per push.** The `#f` effect of the audio decoder read
  `sync.in.delay` (for the `"instant"` mode), which subscribed it to the
  delay signal and re-ran the whole decode-graph rebuild on every push.
  A `@moq/watch` patch (11th main-bundle edit, `third_party/moq-watch`)
  removes that read — campfire never uses `"instant"` — so a push now
  reaches the ring via `#d` (`setLatency`) alone: headroom, drain floor
  and capacity follow, no re-subscribe, no re-anchor.
- **Hysteresis per the original note.** At most one raise per 5 s
  (`AUD_DELAY_RAISE_COOLDOWN_MS`), doubling with a hard cap
  (`AUD_DELAY_MAX_MS = 240`: 40 → 80 → 160 → 240), and **no decay** — a
  full downlink rebuild (the existing stall recovery) resets the floor to
  the base budget. The raises self-limit: the deeper floor (steady-state
  ring depth ≈ 1.5× the floor — the paced wait's headroom is one floor)
  absorbs the stall that caused the underrun, so the underruns stop and
  with them the raises.

**Cost model.** A raise parks the ring until it refills to the new floor
(≤ one floor-step of silence) — and it fires *on* an underrun edge, so
silence is already in progress. An extreme stall can still trip the
bounded-recovery reset (the `#g` grace, §2 step 5 territory): that is the
stall's own cost, logged by e2e 5c, not the raise's.

**E2e.** `tools/e2e/moq.js` step 5c starves the *receiver's* main thread
(3×400 ms spins) and reads the down-hook: underrun edges > 0 must produce
a raise (baseline-relative — the e2e env overrides the floor to 200 ms —
capped at 240). Step 5a samples `audioDelayTarget` every 250 ms for 30 s
and asserts the floor never exceeds the 240 ms cap (the runaway detector
for the old failure mode). `E2E_AUDIO_ADAPTIVE=0` runs the fixed-floor
A/B (the raise is disabled in-page; 5c asserts the target never moves).
In this headless environment the floor rises 200 → 240 ms within the join
transient on every run; on the 8 s join-window recording the adaptive run
scored 90.8 % source correlation vs 35.6 % for the fixed floor (single
run, noisy environment — direction, not proof; the live check is the
call on the loaded laptop).

### Step 2 — Make FEC effective for bursts (client uplink)

- Verify reconstruction actually fires (step 0 stats). Then:
  - Raise `packetlossperc` to match the *measured* loss floor (it sizes the LBRR
    redundancy; 10 % may over- or under-provision).
  - Evaluate `frameDuration` 20 → 10 ms under bursty loss: FEC covers the
    immediately-following frame, so shorter frames shrink the uncovered burst window.
    Re-check the ring drain ratio (latency-optimization §8 finding 4) after changing.
- Optional DTX check: if DTX is on, FEC across discontinuities is inert — confirm.

**Acceptance:** at 10 % random loss, ≥80 % of single lost frames are reconstructed
(not gaps), audibly verified via the recorder.

### Step 3 — Decouple audio from video bursts (server + wire)

Losses that matter are bursty: a video keyframe flight (1 s GOP, camera + screen)
fills the shared congestion window, audio waits, retransmits pile up, ring drains.
This is latency-optimization §2 step 4, restated for quality:

- Serve audio tracks as **QUIC datagrams** (best-effort, unordered, never blocks a
  group) end-to-end: `moq-net` has the transport plumbing (`poll_send_datagram`); the
  publish/watch libs don't consume it for audio yet — patch `@moq/publish` (audio
  encoder → datagram delivery) and `@moq/watch` (audio source accepts datagram
  groups) like the existing `third_party/moq-publish` patch. An Opus frame at 48 kbps
  / 20 ms ≈ 120 bytes — trivially fits the 1200-byte budget.
- Interim fallback (no wire change): cap video encoders' `maxBitrate` and halve the
  camera keyframe rate during multi-party calls so the shared window is not exhausted
  (§2 step 4 lever 1).

**Acceptance:** at 5 % loss during an active screen share, audio `jitter` stops
tracking video bursts; gap histogram returns to the no-screenshare baseline.

### Step 4 — Conceal what still gets lost (client decode path)

- Where the ring/playout loop detects a missing frame (timestamp gap before insert),
  feed the *previous* Opus frame back through the decoder (Opus PLC) or synthesize a
  faded micro-crossfade patch instead of leaving silence. Keep it in the ring's media
  timeline so the clock never re-anchors.
- Guard the `Order.admit` reset paths: a late frame after a stall should be admitted
  (with PLC for the gap) rather than silently dropped when it is within the backlog
  budget.

**Acceptance:** residual single-frame gaps at 10 % loss are inaudible in the recorded
sample (no clicks); `audClock` never re-anchors due to loss alone.

### Step 5 — Re-anchor storm hygiene (client watchdog)

The decode-stall watchdog (frozen `lastClockMs` → full downlink rebuild) can be
triggered *by* loss-induced stalls, and a rebuild resets the ring (audible pop).

- **Implemented** (`moq.ts::checkStalls` escalation 2a): before the rebuild, one
  `audDecoder.reset()` per stall episode re-anchors the decode pipeline in place;
  the rebuild only fires if the playhead is *still* frozen after a 4 s verify
  window (the existing exponential backoff still applies). The soft reset is also
  cleared whenever the playhead moves again.
- Not yet done: the delivery-stall path (escalation 1) still pulses on the same
  schedule; evaluate soft reset there too.

**Acceptance:** watchdog rebuild rate per call-hour drops at 5 % loss with no
increase in flatline incidents.

## 3. Measurement matrix

| Setting | 0 % loss | 5 % random | 10 % random | 5 % bursty + screenshare |
|---|---|---|---|---|
| Median delay (ms) | | | | |
| p95 arrival jitter | | | | |
| Gap histogram (20/40/60+ ms) | | | | |
| Ring underruns / admit drops | | | | |
| FEC reconstructions | | | | |

Run before step 1, after each step, and at the end.

## 5. Scaling plan: why it breaks at 4 tabs, and what linear costs

Symptom (user report): 2 participants fine, delay grows with a 3rd, breaks at a
4th. "Scale linearly" = the per-participant cost stays constant as N grows.

### 5.1 The four walls (measured or documented)

1. **Per-client decode/bandwidth is O(N).** Every participant downloads
   N−1 camera renditions and software-decodes them (WebCodecs + OpenH264,
   both ends). At N=4 that is 3 concurrent software decodes + 3 video
   render loops on the main thread, next to the audio graph. Evidence:
   the 4-tab e2e shows `sync[video]: N late frame(s), max 1.3–5.2 s
   behind` on every page — video decode falling behind real time — and
   the paced audio decode loop starves on the same main thread, so the
   audio ring drains before late inserts land (delay grows without any
   network loss).
2. **Keyframe-burst correlation is O(N).** With N cameras on one shared
   congestion window, the probability that several keyframe flights
   coincide grows with N; each flight saturates the window momentarily
   and everything FIFO behind it waits (the transport `set_priority` is
   a no-op on h3 0.0.8, `crates/.../moq/h3wt.rs`).
3. **Server demux serializes per datagram** (latency-optimization §1.4):
   per-datagram `Vec` copies through a shared `Mutex<VecDeque>` handoff,
   one datagram per `poll_recv`, no batching. Datagram rate is O(N²)
   for a full-mesh call (every participant receives from every other via
   the SFU); at 4+ clients this hop is measurable jitter budget.
   (latency-optimization §2 step 6 — never implemented.)
4. **Server egress is O(N²)** for a full mesh. Linear *per client*
   ((N−1) renditions); the total is inherent to SFU fan-out and only
   matters beyond the deployment's access uplink.

### 5.2 What was attempted and reverted (twice)

**Call-size-dependent encoder retuning** (multi/crowd tiers via the live-
editable `Encoder.config`, fired on join/leave). Reverted: any bitrate-
visible config change rewrites the catalog → re-announce → the SFU
re-routes → every participant's subscriptions and publish streams abort
and re-anchor. Firing that exactly when N grows churns all N clients
simultaneously (a 3-tab call wedged; each participant's audio publish
stream aborted during the join burst). Even a tier-gated version pays
that at every tier flip, which is the worst possible moment. Scaling must
not rewrite the catalog at join time — see §5.3 item 1 (rendition
laddering: both renditions are in the catalog from the start, subscribers
switch without the publisher re-encoding or re-announcing).

Baseline caps that stand today: camera 0.5 Mbps / 2 s keyframes /
320×240@20, screen 0.8 Mbps / 2 s / 15 fps (both `maxBitrate` hard caps;
calls of 6+ participants build at half fps and bitrate — see step 3).

### 5.3 The fix plan, ordered by impact/effort

1. **Rendition laddering — attempted, then simplified away.** The full
   ladder (publish `v` + `vl`, subscriber picks by pixel budget) was
   built and worked on the wire (both rungs in the catalog, subscriber
   switching wired) but the low rung never delivered frames through the
   shared capture — every `vl` subscriber saw black tiles. Rolled back
   to the simplification: **one tile-sized rendition for everyone**
   (320×240@20, 0.5 Mbps, 2 s keyframes) — the same bound the ladder's
   low rung would have imposed, without a second encoder or a selection
   policy. Ladder theory stays here for a future retry; the shared-
   capture frame routing needs fixing first.
2. **Demux batching (server, latency-optimization §2 step 6).** Drain the
   handoff queue into quinn's `IoSliceMut` batch API (N datagrams per
   `poll_recv`), drop the per-datagram `Vec` copy. Bounds wall 3.
3. **Transport priority (server, bigger).** The publisher's priority queue
   (`third_party/moq-net/src/lite/priority.rs`) orders group *stream
   opens*, but h3 0.0.8 cannot re-prioritize open streams, so a video
   flight in flight blocks audio. Upgrade the vendored h3/h3-quinn (or
   move audio to QUIC datagrams — loss-reordering §2 step 3) so audio
   groups never wait behind video bytes.
4. **Decode off the main thread (client, medium).** The audio graph
   already runs in its own context; video decode + canvas rendering do
   not. A Worker-owned `VideoDecoder` (WebCodecs is available in
   workers) per rendition keeps audio pacing immune to video decode
   spikes.

Acceptance for "linear": in a 6-tab call, per-participant `delay` and
`jitter` (e2e hooks) stay within ~1.5× of the 2-tab baseline, and the
marginal CPU cost per added tab is bounded by the crowd-tier rendition —
measure with `tools/e2e/moq3.js --pages N` on a machine that does not
crash the 4th tab (this box cannot; a GPU-less runner with more cores or
fewer pixels can).

## 4. Status

| Step | State |
|---|---|
| 0 — loss/reorder emulator | **done**, no root: `tools/e2e/lossproxy.js` — a user-space TCP+UDP proxy in front of the server. `just moq-lossy <loss%> [reorder%] [delay-ms]` (or pass `--loss/--reorder/--delay` to `tools/e2e/moq.js`); the harness spawns it in-process and points the browser at it. Dual-stack (v4+v6 — a QUIC write to a closed address family fails outright, so the proxy must listen on both). Clean run through the proxy passes the 3-tab e2e unchanged |
| 0 — instrumentation | **done**: `MoqDownHook.gaps/gapMs/reanchors/underruns/audioDelayTarget` (cumulative, 1 Hz diffs in `moq.ts::diagOf`); surfaced in `moq3.js` status lines as `[loss: gaps=n/ms reanch=n under=n tgt=ms]`. Verified live |
| 1 — adaptive audio delay | **done (retry)**: underrun-edge driven (zero on clean paths — the `Sync` jitter estimate is explicitly not used), hysteresis-cooled (one raise per 5 s, doubling, 240 ms cap, no decay), and churn-free (the `#f` delay-read removed by the 11th `@moq/watch` main-bundle edit, so a push reaches the ring via `setLatency` alone). See step 1 |
| 2 — FEC verification | **pending**: run `just moq-lossy 5` + the moq.js fidelity recording to measure reconstruction before tuning `packetlossperc`/`frameDuration` |
| 3 — datagrams / video caps | **simplified + tiered**: one tile-sized rendition for everyone (320×240@20, 0.5 Mbps, 2 s keyframes) — the per-participant bound without a ladder; the budget is additionally participant-adaptive at encoder **build time** (`client/src/call/budget.ts`: 6+ participants → 15 fps, 0.4 Mbps camera + screen, so a full call bounds per-sender egress by design; the 10-participant call goes voice-only). Never retuned live — see the multi-party note below. The datagram epic (publish/watch patches) remains open |

**Multi-party video tiering — live retuning reverted twice; build-time tier stands.** The first attempt retuned the live `Encoder.config` on roster growth (halve camera cap, double keyframe interval) with a tier-change guard; the second tried a two-rung ladder (v + vl, subscriber-side switching) — the low rung never got frames through the shared capture (black tiles). Both are gone. What stands is the build-time tier (`budget.ts`): the roster at encoder-build time (call start, screen-share start) picks the fps/bitrate tier, and the tier is fixed for the life of that encoder — a config change rewrites the catalog → re-announce → SFU re-route → every participant's subscriptions AND publish streams abort, so firing any of it on join/leave churns all N clients exactly when N grew (the 3-tab wedge). Rationale for the shape: each participant adds a camera rendition to *every* downlink sharing one congestion window, so per-sender egress must shrink as N grows; the wire already prioritizes audio over video (`Catalog.PRIORITY.audio = 80 > video = 60`), but the h3wt bridge's `set_priority` is a no-op (h3 0.0.8), so burst *avoidance* remains the working lever. |
| 4 — PLC / concealment | **open**: needs the bundle-patch route (the ring zero-fills gaps and `Order.admit` drops live in the minified player chunk) |
| 5 — re-anchor storm hygiene | **soft reset removed** (A/B: `Decoder.reset()` wedged the pipeline — clock=0 with ~1 s buffered, not draining — and the verify window + backoff let the delay ratchet; the full rebuild re-anchors reliably). **Rebuild backoff capped at 10 s** (was 60 s): a wedged downlink is silence with a ratcheting delay, so never park the recovery for a minute. Both 4-tab findings |

### 4.1 The 4-tab wedge chain (the remaining bottleneck)

At 4 tabs each client runs 3 downlinks; per downlink the e2e counters show
~25 dropped audio groups per 30 s (`gaps`) and 2–5 re-anchors, and the
wedge signature (`audClock=0`, `audCtxTime` advancing, ~1 s in `audBuf`,
`gaps` inside it): the server's fan-out delivers audio groups late (the
O(N²) datagram path over connections whose write scheduling is FIFO —
h3 0.0.8 cannot prioritize open streams), the client skips them
("skipping slow groups"), holes accumulate, and the decode pacing loop
wedges past a re-anchor. Recovery (rebuild) works per downlink, but at 4
tabs the wedge rate approaches the recovery rate — that is the
delay-climbing report. The remaining levers, in order: demux
single-lock + `recvmmsg` batching (§1.4, step 6's remaining half), SFU
write scheduling (serve a session's audio groups before its video ones
when flow control blocks), audio-over-datagrams (§2 step 3).

### Step-0 finding (drives step 3)

The first lossy runs (2 % loss, 0 % reorder, 5 ms delay, 3-tab e2e) already show
the starvation signature the plan predicted: under loss, one downlink after
another freezes its audio-byte count for whole seconds (the 1 Hz
`AUDIO STALLED` samples) *while video frames keep flowing*, and `gaps`
accumulates monotonically. On a lossy path the shared congestion window
collapses and audio starves behind video keyframes — the uplink twin of
latency-optimization §1.2. The moq3 pass/fail assertions are not meaningful
in the lossy + marginal headless environment; the counters and the
`moq.js` fidelity recording are the measurement. This is the data behind
step 3's priority ordering: shrink video's window contribution or move
audio out of the shared ordered path.
