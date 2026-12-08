# The web client

TypeScript + Vite + PixiJS (WebGL/WebGPU), built at compile time and embedded
into the server binary; `just dev` serves `client/dist` from disk instead.

```
client/src/
├── world/    # mapdata.ts (Tiled subset), render.ts (sprites + bubble), avatars.ts
├── net/      # WebTransport + SSE fallback, reconnect, token persistence
├── call/     # MoQ media: manager.ts (bubble state machine), moq.ts (session +
│             # uplink), downlink.ts (downlink + watchdogs), types.ts, media.ts
│             # (getUserMedia), budget.ts (participant-adaptive encode tiers),
│             # callui.ts (theater), speaking.ts / sound.ts
├── input/    # keyboard (walk 6 tiles/s, run 12)
└── ui/       # boot overlay, chat, presence, call theater
```

## Rendering

Tilesets are rendered as sprites: the client loads each tileset sheet from
`/api/v1/maps/<id>/<image>`, cuts per-tile frames (`firstgid`, `columns`,
`margin`, `spacing`) and draws every visible tile layer in Tiled draw order,
honoring horizontal/vertical tile flips. Collision layers shape walkability,
not the picture. Tiled **group layers** are flattened in draw order.

The tile layer is baked into one texture at 2× (single draw call, no
sub-pixel seams between tiles, and the bake keeps the map crisp at high
zoom: nearest filtering at zoom ≥ 1, linear below). Rendering is
**on-demand** (battery): the Pixi ticker is stopped, and the rAF game loop
renders only when the scene actually changed — local walking, remote-avatar
interpolation/extrapolation, camera movement, zoom easing, bubble/zone
rebuilds, or roster/status/in-call badge updates. An idle room costs no
GPU redraws.

## Movement

- Local movement (WASD/arrows) with client-side prediction; sends at 15 Hz
  while moving, 2 Hz while idle. Remote avatars are interpolated between the
  server's 50 ms batched datagrams; name labels follow.
- **Avatars are modular pixel-art characters** (`world/characters.ts` +
  four sprite sheets in `client/public/metrocity/` — cut by hand from
  the MetroCity pack by JIK-A-4 into `Metrocity_merged/`, merged by
  `tools/metrocity/merge.py`, see the `CREDITS.md` there): the look is
  one row per layer (6 skin tones in `body.png`, 11 shirts in `mid.png`,
  11 bottoms in `bottom.png`, and in `top.png` 4 hair styles tinted with
  the profile color, 3 caps and an empty bald row), picked in the profile modal and
  carried on the wire (`Avatar.skin`/`mid`/`bottom`/`top`). Each sheet
  is 32×32 cells, 4 direction blocks × 6 walk frames; the layers
  alpha-stack into the sprite. Users who never picked (or old clients)
  get a stable look derived from a hash of their room-visible name. A
  plain circle renders until the sheets load, or if they fail.
- **Click-to-walk**: a right-click routes the avatar along the shortest
  walkable path (BFS over the collision grid); the remaining path draws
  as a faint polyline with a ring on the goal tile, and keyboard input
  cancels (clearing the indicator).
- **Zoom**: scroll-wheel scaling of the map canvas (0.5–3×), eased
  exponentially toward the wheel's target so zooming is smooth instead of
  stepped (`world/zoom.ts`); the camera keeps the local avatar centered.

## Layout and zone visuals

- A collapsible sidebar next to the map (Main Menu / Players / Chat tabs) and
  a call theater overlapping the map while in a video call — remote streams
  stack in a column, screen sharing adds a tile, clicking a stream focuses it.
  The canvas resizes with the sidebar (`ResizeObserver`), not beneath it.
- An **About** modal (version, license, BOM, repo — `ui/about.ts`) using
  the profile's full-page layer pattern, opened from an "About" link in
  the profile layer's footer: app version (build-time
  `__CAMPFIRE_VERSION__` from `client/package.json`), license (AGPL-3.0 +
  Commons Clause), the third-party components shipped in the bundle (BOM,
  `ui/about-bom.ts` — keep in sync with `package.json`) and a link to the
  source repo. It stacks on top of the profile layer (which stays open —
  in setup mode the join is awaiting it) and closes on Escape or backdrop
  click; the profile layer's own Escape is ignored while it is covered.
- Live call zones drawn as translucent green rectangles, proximity bubbles as
  a translucent one-tile circle, silent zones tinted gray; 🔇 do-not-disturb
  badge on avatars inside a `silentZone` (mirrored in the presence list);
  audio from silent-zone peers muted locally.

## Boot and identity

- Boot overlay: name, map picker, avatar color. A map named in the URL path
  suppresses the picker; joining from the landing page navigates to
  `/play/<map>/?name=…&color=…` — that URL is the room.
- Name, color and reconnect token live in `sessionStorage` (restored across
  reloads); reconnect-with-token also survives back/forward-cache navigation:
  the transport is closed on `pagehide` and rebuilt on `pageshow`, and
  transport generations keep stale death callbacks from racing the live one.
- When the server has OpenID Connect enabled, the name is forced from the
  IdP (`/api/v1/auth` probed on boot); visitors are redirected to the IdP.
