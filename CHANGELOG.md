# Changelog

All notable releases of campfire. Versions follow calendar-agnostic
semver; releases are cut by tagging `vX.Y.Z` (the Docker image is built
and pushed to GHCR on each tag).

## [0.0.37] — 2026-12-09

The straighten-it-out release: the tile seam fix's 2x bake was missing
the one number that tells the renderer the texture is 2x, so the map
drew at double size while everything positioned in tile units — zone
overlays, walk path, proximity bubble, avatars, collision — sat at
single size on top of it. One attribute later, the map and every
layer on it line up again.

### Fixed

- Map overlays shifted by the tile seam fix (issues #5 follow-up):
  the canvas-baked tile texture (0.0.36) was created from its 2x bake
  canvas without the source's `resolution`, so the texture's size was
  the canvas's pixel size and the map drew at 2x scale. The tiles
  looked fine on their own (internally seamless), but zones, the walk
  path, the proximity bubble, avatars and the collision logic all sit
  in tile units and appeared at half size on the enlarged map. The
  source now carries the bake's resolution: the texture's logical size
  is the map size in tile units again, with the 2x headroom intact.
  Verified in headless Chrome: probe tiles and both zone overlays are
  pixel-exact on their tile coordinates, and the seam-free property
  holds across DPR/zoom/camera configs.

## [0.0.36] — 2026-12-08

The real-presence release: a camera-off call tile no longer sits black
but shows that person's profile icon — the same avatar they use in the
world map, hair tinted their color, and the one they actually picked
(the server was dropping it from the call roster, so everyone else saw
a name-derived generic face) — the room finally tells a left-running
machine (auto busy) from a person who stepped away (manual
be-right-back), right-click walks with the route drawn, the wheel zooms
in proportion to what you scroll, and the tile map renders without
seams at any zoom, DPR or fractional camera position.

### Added

- Profile icon on camera-off call tiles: when a participant's video is
  off, their tile — and your own local PiP — show the same character
  composite the map avatars and the profile button use (their look,
  hair tinted their color), centered where the stream would be and
  upscaled crisp (pixelated). The icon is drawn from the call roster
  (`UserBrief` color + look) with the same name/id-hash fallbacks as
  the map avatars; while the character sheets are not loaded yet a
  colored initial circle stands in, and the stream covers the icon the
  moment the video turns back on.
- Status split (issues #3): `away` covered two different things — the
  automatic window-blur status and the manual "I'll be right back".
  The protocol now has `busy` (yellow, auto-set on blur,
  auto-restored on focus) and `brb` (blue, manual); both keep the old
  away call semantics (muted auto-join), and the legacy wire value
  `away` reads as `busy`, so pre-split clients stay compatible.
- Right-click walk with path indicator (issues #4): click-to-walk now
  runs on the right button (left stays free for UI, the context menu
  is suppressed on the canvas), and the remaining path draws as a
  faint polyline with a ring on the goal tile. The indicator shrinks
  from the head as waypoints are consumed, is cleared by keyboard
  input, and redraws only on path changes (no per-frame cost).

### Changed

- Wheel zoom (issues #2): a fixed 1.1× per wheel event made
  intermediate scales unreachable at high scroll speeds and felt
  coarse on trackpads. The target multiplier now follows the actual
  scroll delta (one classic notch ≈ the old 1.1× step, micro-deltas
  zoom finely; `deltaMode` normalized across pixels/lines/pages) and
  the easing is slower (K 12 → 9) for a workadventu.re-like approach.
- The dependency line moved within its pins: the crates.io tree picks
  up combine 4.6.10, hyper 1.13.1, rcgen 0.14.12, schannel 0.1.31 and
  simd_cesu8 1.2.1, and the client picks up typescript-eslint 8.75.0
  and vite 8.4.2. TypeScript stays at 6.0.3 — the newest 6.x;
  typescript-eslint 8.75 still pins typescript <6.1.0, so 7.0.2 is out
  of reach for now — and the @moq/* client packages stay on theirs:
  0.22.x is the lite-03…07 wire redesign, and the server speaks the
  0.3.x wire through the moq-net fork, so the two sides must bump
  together. The forks were re-verified: moq-net 0.3.24 is still the
  newest 0.3.x release and the 0.22.1 changelog still carries no
  ANNOUNCE_INIT/`live` fix (and the new `Server` builder replaces the
  `web-transport-trait` accept the SFU bridges to — a transport
  rewrite, not a fork update), h3-quinn master still carries the panic
  fix but crates.io is still at 0.0.10, and the @moq/watch /
  @moq/publish postinstall patches re-apply cleanly. CI runtimes are
  already current (node 26, rust 1.100.1). One over-long assert in
  campfire-protocol that had drifted under the pinned rustfmt is
  reflowed (main was red on fmt).

### Fixed

- The avatars others see in a call (the server half of the tile icon
  above): the call roster (`call_start` / catch-up `UserBrief`s)
  deliberately dropped the avatar fields — "the call tracks only
  presence, not the avatar" — and with every field absent each remote
  tile fell back to the name-derived look and id-hashed color. Every
  user's own local tile looked right; the avatar shown *to* others
  was wrong. Call participants now store the user's avatar from the
  room roster at join time, and `participant_list()` emits it.
- Silent zone on room re-entry (issues #1): a reload re-join restores
  the parked position, which may already sit inside a silentZone, but
  the zone's dnd transition was only edge-triggered from the game
  loop, so a standing avatar never tripped it and the user sat green
  in the zone. The zone is now evaluated once at hello, after every
  snapshot application (the transition is extracted into
  `applySilentZone`, called from `onHello` and the tick alike).
- Tile seams (issues #5): the 2× map bake went through
  `renderer.generateTexture`, which re-rasterises the per-tile sprite
  quads at the 2× transform and leaks a blended texel row across every
  tile boundary (a ~25% mix of the two tiles) — a thin 1px line
  between tiles. The bake now draws each tile into an exact integer 2×
  rectangle on a 2D canvas with nearest scaling: pixel-exact (0 bad
  texels out of 4.1M on the island map vs ~120k on the GPU bake) with
  the lines gone at every zoom, DPR and fractional camera position.
  Verified against the real `createWorld` in headless Chrome across 64
  DPR/zoom/camera configurations.

## [0.0.35] — 2026-12-07

The locked-bubble release: any participant can close a proximity
bubble to new joiners — the whole room sees it turn red, and a pair
standing in the locked footprint forms their own call instead of
stalling — a fresh tab now sees the calls already running the moment
it joins, and a page older than the server's build gets a blocking
refresh prompt instead of a silent protocol drift.

### Added

- Bubble lock: any participant of a proximity call can lock it against
  new joiners (theater header button, `call_lock`). While locked the
  server pulls in no one — existing members and leavers are
  unaffected — and a pair standing inside the locked bubble's area
  forms their own bubble instead of stalling behind it. The lock is
  room-wide: the toggle broadcasts to every user in the room (sender
  included), and the client draws the proximity bubble for everyone,
  red while locked, green while open. Lock state rides the catch-up
  messages (`call_start.locked`, `hello.call_locked`), so reconnects
  and late joiners see it.
- Stale-client check: the client build writes its version into
  `dist/version`, the server reads it at startup and echoes it as
  `hello.client_version`; a page whose own build differs opens a
  blocking modal whose only exit is a refresh button — at most once
  per page load. Absent on older servers or dev builds, where the
  check degrades away.

### Changed

- The dependency line moved within its pins: the crates.io tree picks
  up serde_json 1.0.157, crypto-bigint 0.7.12, getrandom 0.4.4,
  memchr 2.8.4 and small patch bumps, and the client's
  typescript-eslint tree re-resolved. The forks were re-verified:
  h3-quinn master still carries the fixes but crates.io is still at
  0.0.10, moq-net 0.3.24 is still the newest 0.3.x release (upstream's
  0.22.0 is the new-lite-wire redesign — a separate migration, not a
  fork update), and the @moq/watch / @moq/publish postinstall patches
  re-apply cleanly. CI runtimes are already current (node 26, rust
  1.100.1).

### Fixed

- Running calls are visible in a fresh tab: the join catch-up
  `call_start`s now ride in the join result and are sent *after* the
  hello by both transports — the client's hello handler resets its
  call state, so an earlier catch-up was wiped (badges and the bubble
  circle appeared only on the next membership change).

## [0.0.34] — 2026-12-05

The crisp release: the world renders sharp at any zoom and draws only
when something actually moved (an idle room costs zero GPU), screen
shares arrive at 1080p instead of looking as soft as the camera tiles,
and maps finally speak Workadventu.re — `start` layers and
folder-named rooms — so existing WA-style maps drop in as rooms.

### Added

- Workadventu.re-style spawn points: a tile layer named `start` takes
  priority, its first tile marking the spawn; then a `start`-marked
  object area, then the map center. A blocked candidate snaps to the
  nearest walkable tile in an expanding ring — server and client share
  the formula, so the first local position matches the server's
  authoritative spawn.
- Folder-named rooms: a map file named after its folder
  (`office/office.tmj`) is the room `office`; siblings keep their path
  ids. Asset serving resolves the longest matching map id first, so
  `office/sibling/tiles.png` belongs to the `office/sibling` map, not
  its parent (`Maps::asset_for`).
- An About modal (version, license, third-party BOM, repo link —
  `client/src/ui/about.ts`), opened from the profile layer's footer and
  stacked above it (in setup mode the join is awaiting the profile, so
  it stays open beneath). It closes on Escape or backdrop click, and
  the profile layer's own Escape is ignored while it is covered.
- Screen-share freeze telemetry to triage the intermittent freeze:
  sender-side stall warnings that distinguish capture-stop from
  encode/publish stop plus a 5 s capture→encode fps/Mbps line,
  receiver-side decode-frozen and delivery-frozen logs with per-track
  byte breakdowns, and SFU origin create/drop/sweep logs.

### Changed

- The tile layer bakes into one texture at 2× (single draw call, no
  sub-pixel seams, and the bake keeps the map crisp at high zoom —
  nearest filtering at zoom ≥ 1, linear below), and rendering is now
  on demand: the Pixi ticker is stopped and the rAF loop redraws only
  when the scene actually changed (local walking, remote-avatar
  interpolation, camera/zoom movement, bubble/zone rebuilds, badge
  updates). Battery and idle GPU usage drop to zero in an idle room.
- Zoom is eased: the wheel sets a target in a 0.5–3× range and the
  loop approaches it exponentially (frame-rate independent, snapping
  exactly at the end so the dirtying stops) instead of jumping in 1.1×
  steps (`client/src/world/zoom.ts`, unit-tested).
- Screen shares now cap at 1920 wide (1920×1080 pixel budget) @ 30 fps
  with a 3 Mbps / 2 Mbps (large call) screen bitrate, up from 1280 / 800
  kbps — the case where shared content looked as soft as the camera
  tiles. The screen tile also renders full-height above the sharer's
  camera tile with its own (screen, not camera) resolution label. The
  camera uplink is unchanged.
- The dependency line moved again within its pins: the client picks up
  vite 8.4.1 and globals 17.15.0, the crates.io tree its current set
  (cc 1.13.0, rcgen 0.14.11, ring 2.1.4, …) with rustls 0.23.48 — which
  deprecates the ring provider constructor, so it gets one home,
  `campfire_server::tls::ring_provider()`, shared by the http3/sse/auth
  test clients. The client stays on TypeScript 6.0.3 (the latest
  typescript-eslint rejects TS 7.0; support lands with TS ≥ 7.1), and
  the four vendored forks were re-checked: all four upstream lines are
  still the newest releases, and the h3-quinn master fixes (#331, #357)
  ride only with the unreleased h3 0-RTT trait, so the forks stand as
  vendored.

## [0.0.33] — 2026-12-03

The two-connection release: audio in calls rides its own QUIC
connection, so the sharer's screen upload can no longer crowd their
mic — the case where the sharer's audio arrived late and jittery at
every receiver while they shared.

### Changed

- The audio/video connection split: each participant now opens a
  second MoQ/WebTransport session (`client/src/call/audio.ts`) that
  carries the mic uplink and all audio downlinks. A browser cannot
  prioritize streams inside a WebTransport session — Chrome ignores
  `sendOrder` on WebTransport send streams and the SFU cannot
  re-prioritize already-open QUIC streams — so the sharer's ~48 kbps
  audio frames were FIFO-scheduled behind a screen rendition that can
  push up to 800 kbps plus full-frame keyframe bursts. Every WebTransport
  session is its own congestion window, so a connection carrying only
  audio can never wait behind video; this is the only hard priority a
  browser can express. `moq.ts`/`downlink.ts` keep the video session
  (camera + screen + their downlinks). No server or wire change: the
  `ticket` request/reply already existed, and admission is ticket→origin
  with no path check.
- The mic publishes a new `.a.hang` (rendition `a`) instead of moving
  the `a` rendition out of the camera hang, so the camera hang's
  catalog stays static for the peer's whole call: starting/stopping a
  share, swapping devices or toggling the camera never re-announces
  the audio hang — catalog churn is the trap (config change →
  re-announce → SFU re-route → every subscription aborts).
- The audio downlinks carry their watchdogs with the split (delivery-
  frozen pulse, decode-frozen rebuild, adaptive delay raise), and the
  playout `delay`/`jitter` numbers keep their pre-split semantics. Both
  sessions stamp timestamps from the shared `performance.now()` epoch
  (the hang root catalog's `clock` mapping is derived from
  `performance.timeOrigin` per page), so the a/v offset is still
  measured on one wall clock, not the transport.
- If the audio session drops mid-call (network, server close), the
  manager requests a fresh ticket and restarts it; a clean `stop()`
  does not trigger the restart.
- The debug hooks split per session — `window.__campfire_moq` (video)
  and the new `window.__campfire_moq_audio` (audio) — and the manager
  is the single writer of the merged `window.__campfire_moq_down`, so
  the per-peer `status` cannot race between the two sessions.
- The e2e MoQ suite (`tools/e2e/moq.js`) waits for both audio sessions
  to go live, merges `cat.v`/`cat.a` for the uplink-catalog churn
  assertion, and gains the §11 acceptance gate: the sharer's audio
  delay/jitter at the receiver must sit at the no-share baseline while
  the screen upload runs.
- Docs: `docs/dev/latency-optimization.md` records §11 (the ranked
  root causes — from the missing uplink priority to main-thread
  starvation and the screen encoder's reconfigure churn — and the
  connection-isolation design, with the rejected alternatives), and
  the MoQ SFU / protocol docs describe the `.a.hang`.

## [0.0.32] — 2026-12-02

The no-chat release: campfire is a place to meet, not a chat tool.
Chat is now ephemeral end to end — the server stores no history, a
late joiner sees nothing, and the bubble chat dies with the call —
and every dependency line (client, e2e harness, crates.io, the four
vendored forks) was re-verified and re-pinned.

### Changed

- Chat is live-only: the `chat` / `call_chat` fields are removed from
  the `hello` wire message rather than merely emptied, the server
  still relays each message to the present members (room scope:
everyone, call scope: the call's participants) but stores nothing —
  no per-room deques, no `CHAT_HISTORY` cap — so a joiner's `hello`
  carries no history and a reconnect replays nothing. The bubble chat
  panel clears the moment the call ends, so every new bubble starts
  with an empty panel. The two scopes (`ChatScope`) and the rate
  limit are unchanged. The headless suite's forced-QUIC origin now
  derives from `--url`, so the browser suites can run against a
  throwaway server on any port.
- The e2e harness moves to puppeteer-core 26 (app, MoQ and N-way
  suites green on it), and the client picks up the current lines
  within its pins (vite 8.4.1, globals 17.15.0). A TypeScript 7.0
  bump was tried and reverted: typescript-eslint does not support TS
  7.0 (support is tracked for 7.1), so the client stays on 6.0.3.
- The crates.io tree bumps to its highest compatible set — 16 crates:
  http 1.6.0, rustls 0.23.47, jiff 1.1.0, the clap/anstyle line
  (anstream, anstyle, anstyle-parse, anstyle-query, anstyle-wincon,
  colorchoice), pin-project-lite 0.2.19, sha2, generator, and the new
  windows-sys/windows-link pair. The two held back are deliberate
  major pins (web-transport-trait 0.4, rustls 0.23).
- The four vendored forks were re-verified against upstream: all four
  upstream lines (h3-quinn 0.0.10, moq-net 0.3.24, @moq/publish
  0.5.6, @moq/watch 0.6.6) remain the newest releases, and the local
  fixes (the h3-quinn teardown panic, the moq-net announce
  registration and live-edge serving budget, the two JS bundle
  patches) are still unshipped, so the forks stand as vendored. Both
  Rust `PATCH.md` freshness notes were re-dated with what the check
  found, including upstream moq's post-0.3.24 redesign of the lite
  wire (lite-05/06/07, the crate moved to `rs/moq-net`) — migrating
  the SFU off the 0.3.x wire is a separate project, not a fork
  update.

## [0.0.31] — 2026-12-01

The full-house release: campfire now has designed capacity — 100 users
per map, 10 per call — with the encode budget, the metrics and the
re-admission rules that keep a full map (and a full call) fast instead
of merely alive.

### Added

- Room and call caps (`--room-cap` / `--call-cap`, defaults 100 and 10):
  a full map refuses new joins, and a full call leaves the eleventh
  bystander out — when a seat frees (a walker-out, a hangup) the nearest
  eligible bystander inside the call's area is re-admitted on the next
  tick, one joiner per tick (the roster broadcast stays ordered and
  trickle-paced).
- The metrics that make the caps observable: `campfire_users_by_room`
  and `campfire_call_participants` gauges, scraped from the world on the
  existing 50 ms tick, and a `campfire_tick_seconds` histogram — the
  tripwires the scale-out runbook sizes against.
- An N-way MoQ scale probe (`tools/e2e/moqn.js`, `just moqn`,
  `just moq10`): N tabs join one room, form the bubble call, and the
  hold asserts cap enforcement (client roster and the server gauge
  agree), the 240 ms delay-floor ceiling and subscription liveness. At
  10-way on a saturated box it runs with `--liveness audio`: a tab that
  is permanently behind the live edge drops every video frame by design,
  so video is reported, not gated.

### Changed

- The uplink encode budget is tiered by call size at build time: a
  large call (6+) drops to the reduced video tier, and a full call (10)
  goes voice-only — 10 streams per tab (1 encode + 9 software decodes)
  is what the e2e showed a laptop cannot keep live, and voice is the
  product's floor. The tier is chosen once, when the call (or
  screen-share) pipeline is built, from the roster then known — never
  retuned live, because any encoder re-config rewrites the published
  catalog and aborts every receiver's subscription. `VOICE_ONLY_AT`
  moved 9 → 10 so a call can actually fill to the cap (10) with video
  still on, and only then goes voice-only.
- `client/src/call/moq.ts` split (1901 → 754 lines): the shared types
  moved to `call/types.ts`, the downlink pipelines and their watchdogs
  to `call/downlink.ts` — a byte-verbatim move, behavior unchanged, and
  the shape that makes the next receiver-side work (MoQ-session
  re-establishment) tractable.

### Fixed

- Simultaneous arrivals at the same spot no longer deadlock in parallel
  two-person calls: `create_proximity_call` paired bystanders before
  `bubble_joins` could absorb them, and joins only draw users who are in
  no call — so a pair that formed its own call could never merge back
  (twelve users at the spawn tile used to settle in six 2-person calls
  instead of one capped call). A pair now forms a new call only when no
  existing open call already covers both users; the over-cap pair still
  gets its own bubble. Locked by a 12-user unit test (one capped call
  plus the bystander bubble, with walk-out / walk-back re-admission).
- A `call_start` re-sync that arrives while the join media prompt is
  still open is stashed and applied when the media resolves, instead of
  being dropped: the old code entered with the stale roster and ticket
  from the first `call_start`, and a re-sync during the prompt (a
  participant moved, a zone call re-created) left the late joiner out of
  the published media. A call that ends during the prompt now resets the
  manager instead of entering a call that no longer exists.
- Parked reconnect identities expire on the tick: `World.left` kept a
  30 s reconnect slot per disconnected user until that user rejoined, so
  a map with churning connections grew the slot table unboundedly. The
  50 ms tick now sweeps expired entries.
- The SSE fallback relay is rate-limited like the WebTransport path —
  it was the one unthrottled ingress to the world loop.
- A failed command write (movement, rotation, chat) is now treated as
  transport death: the write's rejection used to be swallowed, so a
  half-dead WebTransport looked alive until the read side gave up.

## [0.0.30] — 2026-11-30

The patient listener release: when a receiver's audio ring starves — the
playhead parks mid-phrase because the main thread was busy — the client
now deepens its own playback floor instead of playing silence at a fixed
40 ms budget, with hysteresis, a hard cap, and no feedback loop.

### Fixed

- Audio hiccups and high-frequency artifacts on a loaded laptop: when the
  playhead parks (a ring underrun edge — a quantity that is zero on clean
  paths), the 1 Hz stall watchdog now raises the downlink's playback floor
  in doubling steps (40 → 80 → 160 → 240 ms). The raise is hysteresis-
  cooled (at most one per 5 seconds) and never decays: the deeper floor
  (the paced wait's headroom is one floor, so the steady-state ring depth
  is ~1.5× the floor) absorbs the stall that caused the underrun, so the
  underruns — and with them the raises — stop. A full downlink rebuild
  resets the floor to the base budget. The driver is deliberately the
  local underrun counter, not the `Sync` jitter estimate that pinned the
  reverted first adaptive scheme at its cap on clean paths.
- Each raise is now churn-free: the audio decoder's subscribe effect read
  the delay signal (for an unused `"instant"` mode), so every runtime
  push re-ran the whole decode graph — re-subscribe, re-anchor, gap,
  push again. A `@moq/watch` main-bundle patch (11th edit,
  `third_party/moq-watch/patch.mjs`) removes that read; a push now reaches
  the ring through `setLatency` alone (headroom, drain floor and capacity
  follow), and the only cost of a raise is parking until the ring refills
  to the new floor — at most one floor-step of silence, on an underrun
  that is already silent.
- The uplink capture pump no longer drops audio quanta under
  backpressure: the stock pump silently discarded samples whenever the
  32-quantum queue filled (video encode bursts run on the same main
  thread), and every drop burst ended in an Opus `reset()` +
  `configure()` — an audible crackle for every receiver. A
  `@moq/publish` patch holds quanta in a pending list (30 s cap) and
  drains on pull: samples arrive late instead of being lost, which is
  exactly what the receiver's 4× jitter ring and catch-up drain exist to
  absorb.

### Changed

- The MoQ e2e suite functionally covers the new behavior: a receiver-side
  main-thread starve (3×400 ms) must produce underrun edges and a raise
  capped at 240 ms (the join-window sampler asserts the floor never
  exceeds the cap — the runaway detector for the old failure mode), and
  `E2E_AUDIO_ADAPTIVE=0` runs the fixed-floor A/B, where the target must
  never move.

## [0.0.29] — 2026-11-30

The invisible-swap release: switching camera or microphone mid-call no
longer tears the call down — the uplink pipeline is re-pointed live,
the published geometry stays fixed for the whole call, and a device
that cannot be opened is refused with a toast instead of silently
broadcasting the default one.

### Fixed

- Mid-call camera and mic switches no longer abort the conversation
  ("stream has been aborted by remote server" on the far side). The
  publish pipeline's capture source is re-pointed live — a Signal swap
  re-runs only the capture, and the broadcast's rendition and its net
  track keep their identity, so receivers' subscriptions never abort;
  the swap lands before the old device's tracks are stopped, and the
  `@moq/publish` capture no longer clears its outputs when a source is
  swapped (only when one is removed — a library patch in
  `third_party/moq-publish/patch.mjs`).
- The published video keeps one fixed geometry for the whole call: the
  join camera's size sets it, and every later camera's frames are
  letterboxed onto it through an offscreen-canvas scaler. Each frame is
  drawn through the canvas (no copy fast path), so the encoder's input
  format stays constant across devices — a swap that changed the coded
  size or the pixel format used to make the encoder re-probe and change
  the catalog description, which aborted the far side's decoder
  pipeline. Audio capture pins 48 kHz mono for the same reason.
- Picking a camera or mic that the browser cannot open no longer
  silently falls back to the default device. The mid-call acquisition
  asks for the concrete device with an `exact` id (the `default` alias
  stays `ideal`), sizes are `ideal`-only so devices without small modes
  (phone cameras over ADB-UVC) can still open, and a switch that lands
  on a different device than the one picked is refused with a
  "camera unavailable — kept the current one" toast. A stale id (the
  device re-enumerated since the menu was built) is re-resolved by
  label in a fresh `enumerateDevices` pass and retried under its new id.

### Changed

- The MoQ e2e suite asserts the new invariant: a synthetic
  different-geometry camera swap (and the real-device no-op switches)
  must keep the publisher's abort list empty and the far side's catalog
  structurally unchanged (codec, coded size, description, framerate,
  bitrate — live jitter/delay stats excluded), with delivery still
  alive afterwards.

## [0.0.28] — 2026-11-30

The raw-mic release: the custom noise-cancellation gate is gone — the
microphone is published as captured, with only the browser's stock
processing in the path.

### Removed

- The uplink noise gate (the "Noise cancellation" menu item) is dropped
  together with its AudioWorklet graph, its `noiseSuppression` media
  preference, and the mic dropdown's check row. The raw capture track is
  published directly, so mute now rides `track.enabled` straight to the
  encoder; `echoCancellation`, `autoGainControl`, and the browser's own
  noise suppression remain at their defaults. Stored preferences from
  older builds are ignored gracefully.

## [0.0.27] — 2026-11-30

The steady-speaking release: local and remote speaking outlines stop
chattering, the local meter shares the mic's audio graph instead of
creating its own, and Helm publishing rides out GHCR's transient tag
races.

### Fixed

- The local speaking meter no longer creates and closes a second
  `AudioContext` when the local stream is replaced. Its analyser taps the
  raw mic in the same per-call context as the denoiser, so camera-only
  updates do not churn the audio graph and noise-gate gain changes do not
  independently flicker the highlight. Local and remote indicators now
  share hysteresis (on above 24, off below 16) and a 300 ms hold across
  short quiet gaps, with unit coverage for the threshold and hold edges.
- Helm chart publishing retries the complete GHCR push up to five times
  with a short increasing backoff. This covers the registry's occasional
  manifest/tag race, where the chart upload succeeds but the final tag
  briefly fails with `sha256:...: not found`.

## [0.0.26] — 2026-11-30

The container-repair release: the Docker build returns to a published
Rust base image so the release pipeline can produce the 0.0.25 feature
set as an image and Helm chart.

### Fixed

- The Docker build uses `rust:1.100-slim` instead of the nonexistent
  `rust:1.100.1-slim` tag. The base supplies Rust 1.100 and rustup still
  installs the exact 1.100.1 toolchain from `rust-toolchain.toml`; the
  complete image build is verified locally, including the client build
  and release server compilation.

## [0.0.25] — 2026-11-30

The loss-hunting release: MoQ calls can now be put through reproducible
packet loss and reordering without root, per-downlink counters identify
the resulting audio artifacts, and one tile-sized camera rendition keeps
multi-party video from consuming the headroom audio needs.

### Added

- A user-space loss/reorder proxy for the MoQ browser harnesses
  (`just moq-lossy`, or `--loss`/`--reorder`/`--delay` on the two-party
  runner) degrades the QUIC path in both directions without `tc` or root;
  the TCP bootstrap passes through untouched. The e2e downlink hook now
  accumulates decoded-timeline `gaps`/`gapMs`, playhead `reanchors`, ring
  `underruns`, and the current `audioDelayTarget`, all surfaced in the
  three-party report. `docs/dev/loss-reordering.md` records the
  measurements, the remaining plan, and the approaches already rejected.
- Your own theater PiP gets the same green speaking pulse as peer tiles.
  A mic analyser drives it directly from the local stream, so it works
  even though the PiP is muted to prevent echo.

### Changed

- Camera publication is simplified to one tile-sized rendition for
  everyone: 320×240 at 20 fps, a 500 kbps cap, and two-second keyframes
  (was 480×360 at 30 fps, 1.5 Mbps, and one-second keyframes). This
  bounds per-participant media cost and shrinks the coincident keyframe
  flights that starve audio in larger calls, without rewriting the
  catalog as participants join and leave.
- Dependencies and runtime: TypeScript 5.9 → 6.0, Pixi.js 8.23, Vite
  8.4, ESLint 10.16, typescript-eslint 8.74, Vitest 5.1.2, Puppeteer
  25.19, and the latest compatible Rust crate updates. Rust moves to
  1.100.1 and Docker's Node 24 → 26 now matches CI. The vendored
  `moq-net` moves to 0.3.24 with Campfire's announce-init, live-edge
  serving-budget, and `try_update` patches re-applied; `h3-quinn` stays
  patched because no release carries its teardown-panic fix. TypeScript
  7 remains outside typescript-eslint's supported peer range.

### Fixed

- A wedged audio downlink is rebuilt promptly instead of being parked
  in silence: the stall-recovery backoff is capped at 10 seconds rather
  than 60, preventing the multi-party failure mode where several dead
  downlinks left audio delay ratcheting while recovery waited.

## [0.0.24] — 2026-11-19

The comfort release: the profile modal gets room to breathe, bald becomes
a real choice, and the toolchain moves to Vite 8 on CI's Node 26.

### Changed

- The profile modal is roomier: half the viewport on desktop (90% on
  phones), a 5× live preview, and part grids that fill the width. A
  new last head option picks "bald" — an explicit empty head layer
  (`top.png`'s empty final row, `TOP_COUNT` 7 → 8), distinct from never
  having picked (the wire's absent top, which still means
  derived-from-the-name). Name-derived looks never land on the bald row.
- Dependencies: `@moq/net` 0.4.8, Vite 6 → 8, actions/setup-node v6 → v7
  and CI's Node 24 → 26. TypeScript stays 5.9 — typescript-eslint still
  caps its peer at < 6.1. Rust crates are already at their highest
  compatible versions; `web-transport-trait` 0.5 needs the vendored
  moq-net fork moved off the 0.3.23 line first, so it stays 0.4.
  Housekeeping: the local MetroCity source packs are gitignored and an
  unused `MAX_SAFE_AGE_MS` drops from the vendored moq-net.

### Fixed

- Click-to-walk ignores right and middle clicks instead of walking on
  them.

## [0.0.23] — 2026-11-19

The modular avatar release: the Jephed 40-sheet character pack gives way
to the MetroCity pack (JIK-A-4, CC0) and its layered sheets — body, hair
and clothes alpha-stack into one 32×32 sprite, so users pick each part
freely.

### Changed

- Avatars are composited from four sheets (`client/public/metrocity/`,
  cut by hand from the pack into `Metrocity_merged/`, merged by
  `tools/metrocity/merge.py`): 6 skin tones, 11 shirts (`mid`), 11
  bottoms, and a head layer of 4 hair styles (tinted with the profile
  color) + 3 caps — one sheet row per part (`Avatar.skin`/`mid`/
  `bottom`/`top` on the wire, replacing `character`). Users who never
  picked (or old clients) render a stable look derived from a hash of
  their room-visible name.
- The profile modal picks skin, head (hair & hats), shirt and bottom
  from composited thumbnails with a live full-look preview; the profile
  button opens the same modal with the current setup selected. The ∅
  auto entry is gone — every section has an explicit pick. The profile
  color tints the hair (caps stay untinted) and accents the UI
  elsewhere (label, dot, list).
- Walking is faster: the walk speed goes 4 → 6 tiles/s, Shift runs at
  twice the walk (12 tiles/s, the new server movement cap, was 8),
  click-to-walk follows, and the walk cycle plays at 60 ms/frame so the
  feet don't slide at the new speed.
- The head picker loses two broken options from the pack: Hair.png's
  eyebrows-only row (rendered as a bald head) and Suit.png's blank row
  (an invisible "cap"). 4 hair styles + 3 caps remain.

## [0.0.22] — 2026-11-18

The headroom release: an audit round that spends the server's and the
render loop's slack — per-session queues are bounded so a stalled
client can no longer grow memory without limit, the world tick's
critical section shrinks to the bookkeeping it actually needs, the
proximity engine's pairwise scan stops being O(n²) at the room cap,
and the client's animation loop stops rebuilding identical geometry
sixty times a second. Two client bugs fall out of the same audit: the
profile's character highlight never applied, and the media watchdog's
delivery-stall escalation was unreachable.

### Changed

- Session queues are bounded (`MSG_QUEUE` 256, `DATAGRAM_QUEUE` 128):
  senders `try_send` and drop on full instead of growing an unbounded
  mpsc forever behind a client that stopped reading — datagrams were
  lossy by design, and a stalled reliable stream loses messages until
  the command reader's idle timeout reaps the session.
- The world tick holds the rooms lock only for expiry, bubble
  bookkeeping and gathering the dirty entries; the datagram encode and
  the per-member fan-out run with the lock released, so a big room's
  serde pass no longer blocks joins, chat and movement.
- The proximity-call engine sorts candidates by x and sweeps a
  rightward window (a pair within the bubble radius is within the
  radius in x), replacing the full O(n²) cross product that ran twice a
  second at the room cap; fewer than two eligible users skip the scan
  entirely.
- The movement-batch encoder serializes a borrowed slice instead of
  cloning every entry (id string included) per tick per room, and the
  call centroid is computed once per call per tick rather than once per
  participant.
- The client's render loop dirties its way out of per-frame churn:
  `drawBubble` redraws only when the zone rects or bubble points
  actually change, the tick stops building a union call-membership set
  it didn't use, direction/moving/zIndex updates are guarded, and the
  tinted-frame cache keys numerically instead of allocating a template
  string per avatar per frame.
- Dependencies and runtime: Rust 1.99.1 → 1.100.0, GitHub Actions
  majors (checkout v7, setup-node v6, buildx/login/metadata/build-push
  to their latest), and the Rust majors with their code work —
  jsonwebtoken 12 (with the pure-Rust `rust_crypto` provider), reqwest
  0.13, rand 0.10, rcgen 0.14, hmac 0.13, base64 0.23.

### Fixed

- The profile menu's character buttons never set `dataset.character`,
  so the "selected" highlight compared `NaN` and no numbered character
  ever appeared chosen; only the no-character entry matched.
- The delivery watchdog's escalation to a full `rebuildDownlink` was
  unreachable: the two-second stall counter reset to −2 on every pulse,
  so the "two failed cycles" threshold could never be reached and a
  delivery stall only ever got pulses. Escalation now counts
  consecutive stalled cycles explicitly, with the same backoff as the
  decode-stall path.
- The load harness reads chunked with the server's 80 KiB line cap and
  reports undecodable lines instead of conflating them with EOF — the
  old one-byte-per-await reader both distorted the load it measured and
  could grow a bot's line buffer without bound.

## [0.0.21] — 2026-11-19

The face-lift release: the topbar logo joins the pixel-art visual
language — a solid two-tone flame and a hand-rolled 5×7 pixel
wordmark — and the noise-cancellation toggle grows real teeth: a
noise-gate stage on the uplink mic, driven by the toggle, that
attenuates the background between words instead of nudging a browser
constraint that was already on.

### Added

- A pixel logo: the topbar's `🔥 Campfire` emoji string becomes one SVG
  — a solid 6×8 flame bitmap (brand orange body `#e05f38`, the
  favicon's amber `#f2a25c` as the glowing base) next to "Campfire" in
  a hand-rolled 5×7 pixel wordmark (the eight glyphs of its own name;
  no webfont dependency), rendered at 2× with `crispEdges`. The span
  keeps the old text as the fallback until the bundle swaps it in.
- A noise-gate stage on the uplink mic (`call/denoiser.ts`), inserted
  between the browser's capture and the MoQ publish pipeline: a
  high-pass, an adaptive noise floor (a decaying log-histogram of the
  envelope — the percentile tracker that survives real speech), and a
  soft gate (−22 dB below the floor, ~10 ms attack, 150 ms hold across
  inter-word gaps). Mono end to end; the chain runs at 48 kHz.

### Changed

- The "Noise cancellation" toggle drives the campfire gate; the
  browser's own `noiseSuppression` stays at its default either way
  (turning the gate off keeps the browser default, it doesn't strip
  the mic's APM). Mute and device-id settings ride the raw mic track —
  the processed track is an AudioContext destination and ignores
  `enabled`/reports no device.

### Fixed

- The wordmark's path builder checked for `X` while the glyph tables
  mark lit pixels with `#` — the path data came out empty and the
  wordmark rendered as nothing; the flame's first cut used the
  outline-style `pixelarticons` fire icon whose internal gaps read as
  black holes on the dark topbar. The logo is now self-drawn (solid
  flame, light `var(--text)` wordmark fill, an 8 px gap between the
  two) and verified in a real browser.

## [0.0.20] — 2026-11-17

The self-healing-calls release: media sessions that die mid-call now
come back on their own instead of staying silent until the roster next
changes, the stall watchdog escalates from re-subscribe pulses to full
downlink rebuilds when pulses cannot revive a pipeline, and the topbar
gains per-device mic and camera menus. The 3-way fan-out at the SFU is
now under regression test.

### Added

- Media-ticket refresh (`ticket` request → `ticket` reply): a MoQ
  session that dies mid-call (network drop, server close, an aborted
  uplink) can no longer strand a participant — the original ticket is
  single-use and a stable roster sends no new `call_start`, so the
  client now asks the server for a fresh one and restarts the media
  session automatically. The server re-checks call membership before
  minting.
- The roster re-sync path (`call_start` on a roster change)
  (re)starts the media session with its fresh ticket when no live
  session exists — a ticketless catch-up `call_start` entry used to
  leave a participant without media until the roster next changed.
- An N-party browser e2e harness (`tools/e2e/moq3.js`, one browser
  process per participant — Chromium pools QUIC connections per origin
  per process, so 4+ pages in one browser never even connect) and a
  3-way fan-out regression test at the SFU level
  (`three_participants_fan_out`): three sessions on one call origin,
  each publishing, each subscribing to the other two.
- The topbar's camera and mic toggles each gain a chevron dropdown:
  every camera and microphone on the machine (check mark on the active
  one), plus a noise-cancellation item on the mic menu. Device swaps
  mid-call rebuild the encoder on the same broadcast (receivers'
  stall watchdog re-subscribes).

### Fixed

- The stall watchdog escalates: a decode pipeline that wedges with data
  still flowing (bytes arriving, ring playhead frozen — the skip→reset
  storm beyond the audio skip budget) is rebuilt wholesale, because the
  re-subscribe pulse demonstrably cannot recover it. Delivery stalls
  that two pulse cycles could not revive escalate the same way.
  Rebuilds back off exponentially per downlink (5 s → 60 s) so a
  recurring wedge stays bounded.
- `addParticipant` leaked one 1 Hz watchdog interval per participant
  (the interval handle was overwritten on every join); one interval per
  session now.

## [0.0.19] — 2026-11-16

The honest-clocks release: the call's delay indicators now tell the
truth about what you see and hear, the video playhead skips to the live
edge instead of parking behind a buffer, the a/v offset is measured and
asserted, and the startup spike that came from anchoring playback in
the past is gone. The full analysis lives in
`docs/dev/latency-optimization.md` §9–§10.

### Changed

- Both delay indicators (the call tiles' `video/audio ms`) are now
  **playout-based**: the audio ring's playhead and the video decoder's
  presented frame, not the arrival lag. The old video number could read
  400 ms while playback trailed by seconds — the buffer backlog it
  hid. The two numbers' difference is the true a/v offset.
- The video clock tightens: `VIDEO_DELAY_MS` 400 → 200 with a 2×
  skip-stale backlog (maxAge ≈ 600 ms) — beyond it the Sync reference
  re-anchors and the playhead jumps to near the live edge (the
  "skipping images" trade: visible frame jumps instead of drift).
  Audio keeps its 4× buffer depth — it is the priority.
- The camera's auto-sizing bound drops 800×600 → 480×360 (−65% pixel
  work on the software encode + decode path); bitrate was the wrong
  lever for the CPU spikes (OpenH264 ignores bitrate without
  frame-skip — its own configure warning).
- The re-announce guard pulses the downlink gates on the *symptom*
  (decoded audio frozen ≥ 2 s while the broadcast is live — a re-route)
  instead of on every catalog change: the old trigger fired on the
  peer's warmup catalog churn too, tearing down and re-anchoring the
  subscriptions — the join-time spikes.

### Added

- A/v offset assertion in the e2e suite (|video − audio| playout ≤
  500 ms; fresh run 248 ms) plus a join-transient sampler and a
  console probe (doc §10.2) for diagnosing startup behavior in a real
  setup.
- `--delay-join-b-ms` in the MoQ e2e harness: reproduces walking into
  a call where the peer has been publishing for minutes.

### Fixed

- **Startup audio spike (up to 20 s, decaying over 10–20 s)**: the
  moq-lite-02 wire serves groups newest-first, so the publisher's held
  head arrived after the live edge and the audio ring anchored at the
  *oldest* released frame. The audio decode loop now drops frames older
  than the newest arrival minus the sync budget before decode (the
  ring anchors at the live edge), and the SFU's serving budget for
  lite-02 subscriptions honors the requested value instead of the
  upstream-unbounded default — live media is served at the live edge
  (vendored moq-net deviation, documented in its PATCH.md; catalog and
  fetch/replay paths unaffected).
- The OpenH264 reinit storm: the media-estimate module wrote its
  estimate into the catalog on any monotonic bump, re-announcing the
  hang and rebuilding every encoder. Writes are rate-limited to 1/s
  with ≥ 25% hysteresis (vendored `@moq/publish` patch) — the camera
  encoder now constructs once per call.
- Stale e2e selectors (`.call-*` → `#mic-btn`/`#cam-btn`/`#screen-btn`,
  broken since the topbar redesign) and the camera-off delivery gate
  for the 4× playback buffer.

## [0.0.18] — 2026-11-16

The sound-check release: audio gets its bitrate and buffer balance
(final tuning of the latency work), and the call pipeline now has a
headless test that transmits an actual audio file and verifies it
survives — the "can you hear me properly" check, automated.

### Changed

- Audio playback delay settles at 40 ms with 20 ms Opus frames (down
  from the instant-mode experiments that destabilized the ring: below
  ~20 ms the catch-up drain rate spikes, the playhead outruns the
  arrivals, and every frame is dropped — the full analysis and the
  accepted trade-offs live in `docs/dev/latency-optimization.md` §8).
- The audio ring holds 4× its playback floor (vendored `@moq/watch`
  patch, buffer pool and resize path) and the playback budget follows
  (`Sync.in.buffer` = 4 × delay): arrival bursts up to ~160 ms are
  absorbed and recovered by the catch-up drain instead of gapping.
- The uplink Opus encoder runs at 48 kbps (stock 32 k): the in-band FEC
  layer was starved at the old rate and never actually reconstructed
  lost frames. Group batching follows the 20 ms frames (60 ms groups).

### Added

- E2E audio intelligibility test (`tools/e2e/moq.js` step 5b): the fake
  media device plays a generated syllable WAV as the microphone, the
  e2e client records each downlink's decoded PCM, and the harness
  cross-correlates the recording against the source (best of five
  voiced windows, ≥ 70% = content survived) and asserts continuity
  (no silence gap > 150 ms). Found and fixed a recorder bug on the way:
  an audio-graph rewire rebuilt the decoder's AudioContext and the
  cross-context tap reconnect threw inside `wireAudio`, which could
  flatline audio — the tap now detects a context change and rebuilds,
  and a recorder failure can never break audio.
- The e2e environment: the fake video device renders a static y4m file
  instead of Chromium's animated generator (which burned ~5 cores in
  the browser process and pushed the transport ~800 ms behind the live
  edge), and the harness carries debug-only budget overrides
  (`__campfire_audio_ms`, `__campfire_video_maxpx`) so latency-
  sensitive assertions run against a budget that fits the headless
  environment — production budgets untouched.

### Fixed

- Stale e2e selectors: the topbar redesign moved the call buttons to
  `#mic-btn` / `#cam-btn` / `#screen-btn`; the suite's mute/camera/
  screen steps still queried the pre-redesign `.call-*` classes.
- The camera-off delivery gate accounts for the 4× playback buffer
  (a ~2 s ≈ 60-frame tail presents after the catalog lands, not the
  15 frames the old 2× budget allowed).
- Node 24 LTS in the check workflow and Docker build; actions/checkout
  v5, actions/setup-node v5.

## [0.0.17] — 2026-11-16

The instant-audio release: the call's audio path sheds every adjustable
millisecond — playback delay down to one ring floor, per-media clocks,
minimum browser buffers — and the call tiles show both media's latency
so a spike can be blamed on the right medium. The full analysis and the
stage-by-stage budget live in `docs/dev/latency-optimization.md`.

### Changed

- Call audio plays in instant mode: the ring floor is 20 ms (two 10 ms
  Opus frames, the smallest value the ring's catch-up drain tolerates
  stably — a 3 ms floor destabilized it and dropped every frame, seen as
  a runaway delay number), with the tile's audio number now reading
  ~25–40 ms instead of 100+. Audio and video run on separate playback
  clocks (100/400 ms targets became ~20/400), so a video buffer burst
  can no longer hold audio back; a/v sync is explicitly secondary.
- The uplink Opus encoder emits 10 ms frames (the browser default is
  20 ms, and a frame is only emitted when full) with in-band FEC
  (`useinbandfec`, `packetlossperc` 10) — packetization halved, loss
  reconstructed from the next frame's redundancy since there is no
  retransmission budget.
- Both AudioContexts (publish capture and watch decoder) run with
  `latencyHint: 0` instead of `"interactive"` — the smallest output
  buffer Chrome honors, ~10–20 ms less per side. Extended the vendored
  `@moq/watch` patch (new main-chunk replacement) and `@moq/publish`
  patch (now a replacement table).
- The audio uplink batches 5 frames per group (`groupDuration` 50 ms):
  the stock per-frame groups made the SFU open one QUIC stream per 10 ms
  frame — 50 opens + FINs per second per subscriber, now 10/s. Frames
  still stream out of the open group as they encode, so no delivery wait
  is added. Video already batches per keyframe via the legacy container.

### Added

- The call tiles show both media's e2e playback delay — video number,
  then audio number, each in its own color (video blue, audio green)
  matching the tile sparkline's two lines (video upper band, audio lower
  band), with RTT and resolution appended. Both numbers ride the two
  free-drifting Sync clocks; `delay` keeps meaning the audio clock
  downstream, e2e hooks included.
- A pipeline audit and optimization plan (`docs/dev/latency-optimization.md`
  §6–§7): the stage-by-stage mouth-to-ear budget, the library constraints
  that rule out literal `"instant"` mode, and the remaining (mostly
  hardware-bound) floor.

### Fixed

- Dependencies: moq-tokio 0.19.36 (pairs with the vendored moq-net
  0.3.23), @moq/net 0.4.8, pixi.js 8.23, eslint 10.15, vite 6.4.6.

## [0.0.16] — 2026-11-16

The latency release: call audio gets priority everywhere — in the
playback clock, on the wire's congestion window, and in the deployment's
datagram path — while the video tracks stop monopolizing the connection.
The analysis behind every number lives in `docs/dev/latency-optimization.md`.

### Changed

- Call audio plays 100 ms behind the live edge instead of the shared
  300 ms (the bulk of the observed mouth-to-ear latency even on a clean
  link), and camera/screen run on their own playback clock at 400 ms:
  a/v sync is explicitly secondary, so a video buffer burst can no
  longer hold audio playback back. The downlink `delay`/`jitter` shown
  in the roster (and read by the e2e hooks) now report the audio clock,
  the conversational metric. The uplink Opus encoder enables in-band
  FEC (`useinbandfec`, `packetlossperc` 10) — the audio budget has no
  room for retransmission, so a lost frame is reconstructed from the
  next frame's redundancy instead.
- Video renditions carry hard bitrate caps (1.5 Mbps camera, 800 kbps
  screen). Without a cap a rendition could claim the entire uplink
  estimate, and each 1 s keyframe flight then saturated the shared
  connection's congestion window — stalling every audio stream on the
  connection at once, the "spikes hit both incoming streams
  simultaneously" signature.
- The QUIC endpoint runs BBR congestion control instead of quinn's
  Cubic default: Cubic is loss-driven, so a keyframe flight collapsed
  the window and queued burst behind burst; BBR paces to the estimated
  bottleneck bandwidth, keeps queues shallow, and recovers without the
  multiplicative collapse. Flow-control windows stay at quinn's
  defaults (verified generous: unbounded connection receive, 1.25 MiB
  per stream).
- The demux socket hands datagrams to quinn in batches (`poll_recv`
  drains the whole queue into the buffer array quinn offers) and
  recycles its buffers through a pool — no per-packet allocation, one
  copy each side, instead of a fresh `Vec` plus two mutex hops and two
  copies per datagram on every call's hot path.

### Added

- Helm chart `network.kind: hostNetwork` (the new default) runs the pod
  on the host's network stack: the server's QUIC/UDP and TCP sockets are
  the node's 443, with no Service and no Traefik routes — nothing
  relays, NATs or conntracks the media path (the UDP entry hop was a
  latency source and conntrack garbage collection could drop live QUIC
  flows). `network.kind: traefik` keeps the previous shape for
  multi-node deployments; the cert-manager certificate flow is
  unchanged in both modes.

### Fixed

- Expected WebTransport stream teardown (camera toggle, re-announce
  pulse, session-close race) no longer spams the server log with
  `h3wt bridge error op=send_stream.write err=StreamClosed` warnings:
  stream-level terminal errors log at debug, connection-level failures
  keep warning.

## [0.0.15] — 2026-11-15

The icon release: the functional UI emoji move out, replaced by a
proper pixel icon set.

### Changed

- All functional icons now come from the `pixelarticons` package
  (MIT, halfmage) — the same pixel language as the character
  avatars, drawn properly instead of OS-vendor emoji. Only the ten
  icons the UI needs are imported (Vite `?raw`), so they bundle as
  small svg strings; `currentColor` keeps the on/off button styling
  in CSS. Wired across the app: the top bar's mic/camera/screen
  toggles and the sidebar burger, the theater's hang-up button and
  tile badges, the presence list's in-call/do-not-disturb badges,
  the avatar's in-call badge, and the sidebar's collapsed rail plus
  accordion labels (users / chat / bubble chat). The 🔥 wordmark and
  the accordion carets stay text.

## [0.0.14] — 2026-11-15

The friction release: the call stack sheds its busywork, and remote
avatars stop walking when you actually stop.

### Changed

- Call-stack lean-up (a review pass over the video path): downlink
  status transitions ("subscribing…" → "live") fire straight from the
  broadcast's status signal instead of a 1 Hz poll; the audio level
  meter taps the decoder's own AudioContext instead of a second one
  per participant (the meterStream hop is gone, silent zones keep
  their meters); the entry-delay ramp — whose entry and steady values
  had drifted to the same 300 ms — is deleted; screen shares keyframe
  every 2 s instead of every second (the camera keeps its 1 s
  fast-start interval); the theater's 1 Hz roster push only touches
  the DOM when a tile's text actually changed; the local PiP hides
  while the camera is off, like the remote tiles do; and the 1 Hz RTT
  poll can no longer stack overlapping `getStats()` calls into
  back-to-back roster pushes.

### Fixed

- Releasing the walk key now sends the final `mv=0` datagram
  immediately instead of waiting out the 2 Hz idle send gate. Before,
  the stop could take 500 ms to leave, during which other clients
  dead-reckoned along the last velocity and then froze mid-walk — the
  avatar visibly jumped on halt when the stop landed.

## [0.0.13] — 2026-11-15

The rehearsal release: no behavior change, just CI keeping its own
promises — and the repo gains the release checklist as a skill.

### Changed

- The release checklist (verify CI, bump every version file, write the
  changelog entry, tag) now lives in the repo as an agent skill
  instead of tribal memory.

### Fixed

- The MoQ SFU acceptance suite flaked in CI: the stale-ticket test hung
  up a call and expected the bubble to re-form within a 500 ms receive
  window, but the world's 2 s re-entry grace for a leaver
  (`BUBBLE_RETURN_GRACE`) keeps the bubble engine from re-forming until
  it expires. The test now waits out the grace before expecting the
  fresh ticket.

## [0.0.12] — 2026-11-14

The avatar release: real top-down pixel-art characters replace the
plain circles, and identity becomes something you pick.

### Added

- Pixel-art avatars: 40 top-down characters (Jephed, Game Between
  The Lines — free pack, credits in the README and next to the
  sheets), 4 directions × 3-frame walk cycle, rendered at 1.5×
  (30×48 px) with nearest sampling; the user's profile color is baked
  into the outfit band of their frames. Each user gets a stable
  variant — a hash of their room-visible name — and overlapping
  avatars sort by depth.
- Character picker: the profile settings are now a full-page layer
  (shown over the app while it loads when the identity is not fully
  picked yet, and over the running game from the profile button)
  with name, color and a 2×-thumbnail character grid. The pick rides
  the existing identity flow (`Avatar.character` on the wire) and
  persists in localStorage; other clients render the chosen
  character from the roster.
- The profile button shows the joined character instead of the
  name's initial.

### Changed

- Silent zones no longer draw the 🔇 badge above the avatar — their
  occupants are dnd since 0.0.11, so the red status dot marks them
  (the Users-list 🔇 and the local mute stay).

### Fixed

- The status dot and the 🎧 badge hung off the name label's baseline
  and read as detached; both anchor to the label's center now.
- The character picker's grid overflowed the popover horizontally;
  it fits and scrolls vertically only.

## [0.0.11] — 2026-11-14

The process release: silent zones hush presence, the dev loop gets
QUIC-proof cert handling, and CI shrinks to one `just` target per job.

### Added

- Flame favicon: an inline SVG in the accent palette (no asset fetch).
- Silent zones set presence to dnd: occupants show the 🔇 do-not-disturb
  badge (was `away`), so nobody expects a call answer from inside one.

### Fixed

- Hang up no longer re-pulls you into the bubble you just left: a leaver
  standing inside the bubble radius armed the proximity engine again on
  the next tick (roster broadcast plus a fresh call membership). Hang-up
  now arms the 2 s re-entry grace, and the bubble-join paths honor it.
- `just brave` failed the QUIC handshake: `just spki` captured the certs
  recipe's command echo into the SPKI flag, so the pin was garbage. The
  certs recipe is silent now, and `just trust` drops a stale CA nickname
  first, so it stays idempotent across cert rotations.

### Changed

- The check workflow's jobs do nothing but set up a toolchain and run one
  `just` target (`ci`, `ci-e2e`); all logic lives in the justfile. The
  rust and client gates merged into one job (the server embeds
  client/dist at compile time), just installs via `taiki-e/install-action`
  (just 1.59 dropped the bare binary asset), and the e2e driver runs the
  two pages in separate browser contexts with the dev cert's SPKI pinned
  for QUIC.
- Docs restructured into a user/dev/ops split.

## [0.0.10] — 2026-11-13

The presence release: chat reaches you even with the sidebar folded,
and the map shows everyone's status at a glance.

### Added

- Chat toasts: a message arriving while its chat panel is hidden
  surfaces as a toast (bold sender name) with a short synthesized
  "blob" blip (a sine sliding 320→140 Hz); an open panel stays quiet.
- Presence dots on the map: every avatar's name label carries a small
  status dot left of the name, in the Users-list palette (online green,
  away amber, dnd red) — set from the rosters, live-updated on `status`
  events, and applied to our own avatar on a status change.
- Chat unread dot on the collapsed sidebar's rail icons: the 💬 and 🗣
  rail buttons carry the same dot as the accordion headers, so new
  messages are visible while the sidebar is folded.

### Fixed

- `/moq/{ticket}` refused with auth enabled: the handler required a
  session cookie, but Chromium attaches none to a WebTransport
  handshake (the same reason `/wt` mints `?ticket=` auth tickets) —
  every CONNECT died as `net::ERR_QUIC_PROTOCOL_ERROR`. The single-use
  media ticket is the gate (minted only for an authenticated user's
  call membership, 30 s TTL, membership re-checked on CONNECT).
- Room chat never reported activity (only the bubble channel was
  wired), so the global unread dot — header and rail — never fired.

## [0.0.9] — 2026-11-13

The call-quality release: the theater tiles tell the truth (real
resolution and real delay), and a round of chat, status and sidebar
repairs from the issues.md audit.

### Fixed

- Call theater resolution: the 800x600 cap now holds end to end. The
  live track is re-constrained after `getUserMedia` (some cameras
  deliver 1280x720 despite max constraints), and the vendored
  `@moq/publish` Capture reports the frame's *display* dimensions to
  the encoder — Chrome's `MediaStreamTrackProcessor` keeps delivering
  native coded frames (1280x720) after `applyConstraints` downsizes the
  track, so the encoder sized its renditions from the coded dims and
  the pixel budget auto-scaled a 16:9 frame to 912x512. Tiles now stay
  within the cap.
- Call delay indicator: computed from the root catalog's `clock` (PTS
  zero mapped to the moq epoch wall clock) instead of `out.reference`.
  The wire timestamps are the publisher's page clock and watch anchors
  against the viewer's own `performance.now()`, so the old indicator
  carried the two pages' load-time offset — one tab showed +4-5 s,
  another -4.3 s.
- Chat UI: the bubble chat accordion shares the sidebar pane with the
  room chat (it collapsed to zero height and squeezed the input forms
  out of view), a broken `.cf-chat` selector kept the panel from
  filling its accordion body (long chats pushed the input out of
  view), and a short message list no longer spreads over the whole
  height (align-content pinned to start).
- Chat panel CSS classes renamed to `cf-chat*`: Brave Shields' filter
  lists hide elements matching generic `.chat*` selectors.
- Auto-away keys off window focus/blur instead of visibilitychange and
  restores `online` only from an automatic away — a manually chosen
  `away`/`dnd` never changes on its own.
- Sidebar Users list: a status change now updates the sender's own row
  (the server never echoed `status` back), and a rename/color change
  survives the reload re-join (the token-restore path applied the
  parked member's stale name/avatar instead of the join's).

### Changed

- Call-scoped chat hardened: system and log lines surface as toasts
  instead of chat lines; joining a call opens the bubble chat
  accordion automatically.

## [0.0.8] — 2026-11-13

The UI redesign release: a one-line top bar, an accordion sidebar, a
profile menu, and presence statuses that shape call behavior.

### Added

- One-line top bar (Google Chat style): burger + Campfire logo + map
  switcher on the left; global 🎤/📷 mute/camera buttons (they work in
  and out of a call and persist across calls), a 🖥 screen-share button
  (in-call only) and the profile button on the right.
- Sidebar collapsed to an icon rail by default (per session) with
  exactly two accordion sections — Users and Chat; the rail icons
  expand it, the section headers collapse individual sections.
- Profile menu: name + avatar color edits (drafted, applied on "Done"
  via a rejoin) and presence status rows — online / away / do not
  disturb, persisted in `localStorage`.
- Presence statuses drive call behavior: `away` auto-joins calls with
  mic + camera disabled, `dnd` opts out of proximity calls entirely
  (the server syncs `bubble_off`), `online` is the normal path. The
  user list shows a status dot for every member.
- Auto-away: hiding the tab with no active call switches to `away`;
  focusing it again restores `online` (only from an auto-away, never
  over a manual status).
- Call-scoped chat: a message sent inside a call reaches only that
  call's participants; messages sent outside reach everyone not in a
  call. Both the live relay and the reconnect history filter the same
  way.
- The call theater keeps only the hangup control in its header; focus
  and resize behavior unchanged.

### Changed

- The landing page (`#boot` form) is gone: `GET /` redirects (303) to
  the first map, joining without settings picks the first map and a
  random adjective+noun name with a random color.
- Identity (name, color) and status persist in `localStorage` instead
  of URL get params; URL params remain a fallback so e2e drivers keep
  working with fresh profiles.
- New wire fields (backward-compatible, omitted when default):
  `status` on `Join`/`UserBrief`/`UserState`, the `Status` message
  pair, and status-scoped chat delivery.

## [0.0.7] — 2026-11-12

Patch release: the MoQ leak cluster behind the ~10-minute call breakage,
the login redirect loop, and the image build.

### Added

- A 30-minute soak gate (`just soak`, part of the e2e suite): two
  clients in a call with camera on; asserts per-window delivery, stable
  session/origin gauges, no panics or unexplained session ends,
  post-teardown gauges back to zero, and an RSS growth gate. First run:
  19.9k frames, RSS +0.4 MB.
- E2E stages for screen share, mute/camera-off presence and delivery,
  tab-refresh identity (re-join as the same user), and walk-away.
- Latency view: per-peer RTT plus a jitter sparkline.
- Integration tests for the OpenID Connect flow against a loopback mock
  IdP: the full happy path, a trailing-slash issuer, and a failed
  callback (the error page, not a redirect).

### Changed

- Vendored `h3-quinn` 0.0.10 under `third_party/h3-quinn` (patch
  documented in its `PATCH.md`): `stop_sending` no longer unwraps the
  in-flight stream, so a teardown-race panic can no longer skip the
  session task's cleanup.
- Client patches under `third_party/moq-watch` and
  `third_party/moq-publish` (run from the `npm` postinstall, each
  documented in its `PATCH.md`): a bounded decoder pacing wait with a
  ring-reset re-anchor, and a pinned catalog `stalled` flag that stops
  the screen-share re-announce churn (the encoder reinit storm).
- Catch-up audio: a driven 1 s entry / 300 ms steady delay; the ring
  drains backlogs at up to 2.5x instead of skipping frames.
- Keep-alive at `idle_timeout/3`; the fanout sweep drops origins of
  dead calls; session admission is reordered behind a 60 s fallback
  sweeper; a session-task watchdog closes the QUIC connection on panic.
- Graceful close: `pagehide` sends a leave, so the avatar leaves at
  once; `World::leave` holds the identity under the token for the
  reconnect window (session-guarded), so a reload re-joins as the same
  user.
- Avatar movement interpolates instead of snapping; the uplink bitrate
  scales from the measured send rate; the TCP fallback page self-heals
  when QUIC becomes reachable.

### Fixed

- The connection/session/origin leaks behind the ~10-minute call
  breakage (the Changed items above: keep-alive, fanout sweep, sweeper,
  watchdog, vendored h3-quinn) — the 30-minute soak passes clean.
- The audio flatline on the screen-share re-route.
- Infinite redirects on login: `Auth::new` now normalizes the issuer,
  so a trailing-slash `--auth-openid-issuer` no longer fails `iss`
  validation against every IdP; and a failed callback answers an error
  page with the reason instead of a silent 302 to `/` that re-triggered
  the client's login loop.
- The image build: the build stage now copies `third_party/h3-quinn`
  (a `[patch.crates-io]` path cargo needs to load) and
  `third_party/moq-watch` / `third_party/moq-publish` (the client
  postinstall's patch scripts).

## [0.0.6] — 2026-11-11

Patch release: the image build is now warning-free.

### Changed

- The image build installs Node 22 LTS (NodeSource) instead of the
  Debian apt node 20, which sat below vitest's engine requirement and
  made npm warn `EBADENGINE` for the whole install. Node 22 matches the
  CI workflow.
- The vendored moq-net now uses the renamed `AtomicUsize::try_update`
  (the 0.3.23 source called the deprecated `fetch_update`, which the
  pinned Rust 1.99.1 warns about).
- The client build filters one upstream Rollup warning: zod (via
  `@moq/*`) writes `@__PURE__` annotations at positions Rollup cannot
  parse — the package targets esbuild, Rollup drops the comment and the
  bundle is correct.

### Fixed

- Quieted the remaining build noise: `npm ci` runs with
  `--no-audit --no-fund` in the image (the 10 moderate audit findings
  are dev-only eslint-chain `minimatch` issues, never shipped), and the
  entry chunk size hint gets a 1000 kB limit that still flags real
  bloat (the single entry chunk is the whole embedded client by design;
  Pixi is already dynamic-imported).

## [0.0.5] — 2026-11-11

### Added

- Full MoQ e2e green: the browser↔SFU e2e now covers 10 stages (join,
  presence, bubble call, MoQ sessions, downlinks both ways, SFU metrics,
  screen share, mute/camera-off presence and delivery, tab refresh,
  walk-away) and passes against the release build.
- Vendored `moq-net` 0.3.23 under `third_party/moq-net` with a local
  patch (`PATCH.md` documents the fix and how to re-vendor): Lite01/02
  publishers now register burst-announced routes in the live table, so a
  retraction ends them and a re-announce restarts them instead of
  re-sending an `Active` the peer rejects as a duplicate. This fixes the
  tab-refresh re-announce failure (the peer closed with
  `duplicate announce for …`).

### Changed

- Applied the remaining audit findings (S2, S3, B2, Q1, Q4–Q6, C7/U8,
  C13, C14, C15, X3, X4, X6) across the server, the client, CI and the
  tooling.
- The client's binary line reader was rewritten over raw bytes; the CSP
  now allows `blob:` media for rendered video.
- The e2e harness converges on steady-state downlink delay/jitter before
  asserting, and absorbs the server's reconnect window after a previous
  run.

### Removed

- `tools/moq-spike` (the Phase 0 spike tool) — superseded by the app
  build and the browser e2e. `docs/moq-spike-results.md` stays as the
  historical Phase 0 artifact.

### Fixed

- The Dockerfile no longer copies the removed spike directory and now
  copies `third_party/moq-net`, which the `[patch.crates-io]` entry in
  the workspace `Cargo.toml` points at.

## [0.0.4] — 2026-11-11

### Added

- Optional OpenID Connect sign-in with a forced display name.
- The call theater shows each remote tile's downlink latency.
- Bubble sounds: a bing on entering the bubble, a bong on leaving.
- Spawn-area map objects honor their `start` property.

### Fixed

- Reconnect keeps the identity across transport drops and long idleness.
- The ground-layer GID off-by-one that rendered water as nothing.
- TCP fallback now answers the Alt-Svc bootstrap with a 302 redirect
  instead of a 200 document.
- Tiled flip bits render in place instead of as unflipped tiles.
- The black grid lines between tiles are gone.

## [0.0.3] — 2026-11-11

### Fixed

- Restored the TLS front spawn in `run()` (Alt-Svc bootstrap was not
  listening).
- The Dockerfile `apt-get update` now runs before `apt-get copy`
  steps.
- Helm: `extraArgs` is a list, not a string.

### Changed

- PEM parsing switched from `rustls-pemfile` to `rustls-pki-types`.

## [0.0.2] — 2026-11-10

### Added

- The media stack was rebuilt around a MoQ SFU (docs/moq-sfu.md):
  - Phase 0: the `tools/moq-spike` Tier-1 matrix (fan-out, fast-start,
    loss) came back **GO**; findings recorded in
    `docs/moq-spike-results.md`.
  - Phase 1: the MoQ module in the app server — call tickets, the
    `/moq/{ticket}` endpoint, per-call origins, object metrics.
  - Phase 2: the browser client publishes its uplink to the SFU.
  - Phase 3: MoQ downlinks in the client with the full call UX
    (video, audio, screen, presence).

### Removed

- WebRTC, TURN and STUN end to end — the MoQ SFU is the only media
  path.

### Fixed

- The movement sequence guard now resets on a peer epoch restart, so a
  re-announced peer does not freeze on the receiver.

### Changed

- Until the MoQ cutover, WebRTC media was forced through the TURN relay
  (no P2P).
- The Dockerfile compiles only the server package and copies the spike
  into the build context.

## [0.0.1] — 2026-11-09

Initial release.

- A virtual office in one Rust binary: HTTP/3 + WebTransport on one
  port, WebSocket fallback behind the Alt-Svc bootstrap.
- Maps as self-contained directories loaded from disk at runtime; Tiled
  tilesets rendered as sprites.
- Proximity bubble calls with a call theater, screen share and a
  sidebar UI.
- Map extensions: `jitsiRoom` zones, `silentZone`, `start` spawn,
  `exitUrl`, zoom and click-to-walk.
- Reconnect: a 10 s reconnect window, bfcache-safe, with the token
  persisted per room and the identity restored on return.
- Docker image and Helm chart (own namespace, bundled or hostPath maps),
  built and pushed to GHCR on version tags.
- Licensed AGPL-3.0 with the Commons Clause.
