// PixiJS world: tile map, avatars, camera.

import { Application, Assets, Container, Graphics, Rectangle, Sprite, Texture } from "pixi.js";

import type { MapData, TilesetRef, Zone } from "./mapdata";
import { AvatarManager, AvatarView } from "./avatars";
import { loadAvatarSheets, type Look } from "./characters";
import { zoomFromDelta, zoomStep } from "./zoom";

/** Tiled stores flip flags in the GID's high bits (no diagonal support yet). */
const GID_MASK = 0x1fffffff;
const FLIP_H = 0x80000000;
const FLIP_V = 0x40000000;

export interface World {
  app: Application;
  map: MapData;
  world: Container;
  /** The proximity bubble: a one-tile circle at the participants' centroid. */
  bubble: Graphics;
  avatars: Container;
  local: AvatarView;
  manager: AvatarManager;
  /** Click-to-walk callback (README roadmap "Map enhancements"): set to
   *  receive the clicked tile coordinates; unset to ignore clicks. */
  onClick: { cb: ((x: number, y: number) => void) | null };
  /** Flag the scene as changed (on-demand rendering, below). The game loop
   *  calls this every frame anything moved (local avatar, remote
   *  interpolation, camera, zoom, bubble) and event-driven state changes
   *  (roster, status, in-call badges) call it directly. */
  markDirty: () => void;
  /** Render once if `dirty`, then clear the flag. The Pixi ticker is
   *  stopped in `createWorld`: without this call nothing is ever drawn —
   *  an idle room costs zero GPU work (battery, client feedback). The rAF
   *  game loop in main.ts keeps running and deciding when this fires. */
  renderIfDirty: () => void;
  /** Ease the zoomed scale toward the wheel's target for `dtMs`; returns
   *  true while the scale (or the tile texture's filter mode) changed. */
  updateZoom: (dtMs: number) => boolean;
}

export async function createWorld(
  map: MapData,
  localName: string,
  localColor: string,
  localLook: Look,
): Promise<World> {
  const app = new Application();
  await app.init({
    resizeTo: document.getElementById("app") ?? window,
    background: 0x0d0f12,
    antialias: true,
  });
  // On-demand rendering (client feedback: constant redraws eat battery):
  // the default TickerPlugin re-renders at display refresh even when the
  // scene is pixel-identical. The rAF game loop renders via
  // `world.renderIfDirty` instead, so stop the ticker. Dirty starts true so
  // the very first `renderIfDirty` paints the scene. Kept private — callers
  // go through markDirty/renderIfDirty. Declared before the observers and
  // awaits below so their callbacks can never hit the TDZ.
  app.ticker.stop();
  let dirty = true;
  const markDirty = (): void => {
    dirty = true;
  };
  const renderIfDirty = (): void => {
    if (!dirty) return;
    dirty = false;
    app.render();
  };
  const appEl = document.getElementById("app")!;
  appEl.appendChild(app.canvas);

  // Pixi's `resizeTo` only reacts to window resizes; the #app element itself
  // changes size when the sidebar collapses or the window layout shifts, so
  // observe it directly and keep the canvas filling the flex column. A
  // resize repaints the canvas, so it also dirties the scene (the ticker is
  // off — see `renderIfDirty`).
  new ResizeObserver(() => {
    app.resize();
    markDirty();
  }).observe(appEl);

  const world = new Container();
  app.stage.addChild(world);

  /** The tileset a GID belongs to, and the tile's local id in it. */
  const tilesetFor = (gid: number): { ts: TilesetRef; local: number } | undefined => {
    for (let i = map.tilesets.length - 1; i >= 0; i--) {
      const ts = map.tilesets[i]!;
      if (gid >= ts.firstgid) return { ts, local: gid - ts.firstgid };
    }
    return undefined;
  };

  // Load the tileset images (served next to the map JSON).
  const textures = new Map<string, Texture>();
  await Promise.all(
    map.tilesets.map(async (ts) => {
      try {
        textures.set(ts.image, await Assets.load(`/api/v1/maps/${map.id}/${ts.image}`));
      } catch {
        // missing image: the tileset simply contributes no pixels
      }
    }),
  );

  // One sprite per non-empty cell, layers in draw order.
  const tiles = new Container();
  const ts = map.tileSize;
  for (const layer of map.draw) {
    for (let y = 0; y < map.height; y++) {
      for (let x = 0; x < map.width; x++) {
        const raw = layer.data[y * map.width + x]!;
        const gid = raw & GID_MASK;
        if (gid === 0) continue;
        const hit = tilesetFor(gid);
        const texture = hit && textures.get(hit.ts.image);
        if (!hit || !texture) continue;
        const { ts: set, local } = hit;
        const sx = set.margin ?? 0;
        const sy = set.margin ?? 0;
        const frame = new Rectangle(
          sx + (local % set.columns) * (set.tilewidth + (set.spacing ?? 0)),
          sy + Math.floor(local / set.columns) * (set.tileheight + (set.spacing ?? 0)),
          set.tilewidth,
          set.tileheight,
        );
        const sprite = new Sprite({ texture: new Texture({ source: texture.source, frame }) });
        sprite.x = x * ts;
        sprite.y = y * ts;
        // Tiled flip bits mirror the tile within its own cell. A negative
        // scale alone mirrors around the sprite's top-left anchor, which
        // displaces the tile one cell left/up; anchoring the flipped axis at
        // the cell's far edge keeps the quad inside the cell.
        if (raw & FLIP_H) {
          sprite.anchor.x = 1;
          sprite.scale.x = -1;
        }
        if (raw & FLIP_V) {
          sprite.anchor.y = 1;
          sprite.scale.y = -1;
        }
        tiles.addChild(sprite);
      }
    }
  }
  world.addChild(tiles);
  // The tile layer is static (tiles are never added, moved or flipped at
  // runtime): bake it into one texture. Per-tile sprite quads leave
  // sub-pixel seams (dark lines between tiles) whenever the camera sits at
  // a fractional pixel offset — one texture has no interior quads, so it
  // samples cleanly at any camera position or zoom. It also collapses the
  // layer to a single draw call.
  //
  // Baked at 2× (client feedback: zooming in blurs the map): the texture
  // then holds 2 px per source px, so zoom 2 is 1:1 and zoom 3 only
  // upscales 1.5×. The maps are small (office is 40×30 tiles = a
  // 2560×1920 2× bake ≈ 20 MB GPU), so the headroom is cheap. `updateZoom`
  // picks the filter: nearest at zoom ≥ 1 keeps the pixel-art blocks hard,
  // linear below 1 where downsampling would alias.
  const tileBakeResolution = 2;
  const tileIndex = world.getChildIndex(tiles);
  world.removeChild(tiles);
  const baked = app.renderer.generateTexture({
    target: tiles,
    resolution: tileBakeResolution,
  });
  const tileSprite = new Sprite(baked);
  world.addChildAt(tileSprite, tileIndex);
  tiles.destroy({ children: true });

  const bubble = new Graphics();
  world.addChild(bubble);

  // Zone overlays (README roadmap "Map enhancements"): jitsi rooms in blue
  // (meeting rooms), silent zones in gray (muted proximity audio).
  const zones = new Graphics();
  for (const z of map.zones) {
    const [zx, zy, zw, zh] = z.rect;
    if (z.jitsiRoom !== undefined) {
      zones
        .rect(zx * ts, zy * ts, zw * ts, zh * ts)
        .fill({ color: 0x3f8fd8, alpha: 0.14 })
        .stroke({ width: 2, color: 0x3f8fd8, alpha: 0.6 });
    } else if (z.silent) {
      zones
        .rect(zx * ts, zy * ts, zw * ts, zh * ts)
        .fill({ color: 0x777c88, alpha: 0.18 })
        .stroke({ width: 2, color: 0x9aa0ad, alpha: 0.45 });
    }
  }
  world.addChild(zones);

  const avatars = new Container();
  world.addChild(avatars);

  // The avatar sheets must be in before any AvatarView attaches its
  // sprite stack; a failed load leaves every avatar on the circle fallback.
  await loadAvatarSheets();

  const local = new AvatarView(localName, parseHex(localColor));
  local.setLook(localLook);
  avatars.addChild(local.container);

  // Zoom: the wheel moves a target scale (1.0 = 1:1 tiles, 0.5–3) and
  // `updateZoom` eases the world container's scale toward it each frame
  // (client feedback: stepped wheel zoom needed smoothing — the "double
  // buffering"). While converging it dirties the scene, like every other
  // visual change; once the scale lands it stops.
  let zoomTarget = 1;
  const setTileFilter = (s: number): void => {
    // ≥1: the 2× bake samples at or below native → hard pixel-art blocks.
    // <1: downsample → linear avoids the aliasing shimmer.
    const mode = s >= 1 ? "nearest" : "linear";
    if (tileSprite.texture.source.scaleMode !== mode) {
      tileSprite.texture.source.scaleMode = mode;
    }
  };
  const updateZoom = (dtMs: number): boolean => {
    const next = zoomStep(world.scale.x, zoomTarget, dtMs);
    if (next === world.scale.x) return false;
    world.scale.set(next);
    setTileFilter(next);
    markDirty();
    return true;
  };
  const onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    // The multiplier follows the actual scroll delta (issues #2), not its
    // sign: trackpad micro-deltas zoom finely, a fast flick travels the
    // range. deltaMode: 0 = pixels, 1 = lines (~16 px), 2 = pages.
    const px =
      e.deltaMode === 1
        ? e.deltaY * 16
        : e.deltaMode === 2
          ? e.deltaY * window.innerHeight
          : e.deltaY;
    zoomTarget = zoomFromDelta(zoomTarget, px);
    // The first eased frame lands in this tick's updateZoom; nothing else
    // needs to know — but keep the target clamped even if it can't move
    // the scale yet (e.g. the tab was hidden and dt was clamped).
  };
  app.canvas.addEventListener("wheel", onWheel, { passive: false });
  setTileFilter(world.scale.x);

  // Click-to-walk (README roadmap "Map enhancements"): the callback returns
  // the clicked tile coordinates (world-space), or null for a miss. Only
  // the left button walks (a stray right-click during keyboard walking
  // must not leave a walk path running after the keys are released).
  const onClick: { cb: ((x: number, y: number) => void) | null } = { cb: null };
  app.canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (!onClick.cb) return;
    // Screen → world: the world container's position + scale.
    const rect = app.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const wx = (sx - world.position.x) / world.scale.x;
    const wy = (sy - world.position.y) / world.scale.y;
    onClick.cb(wx / ts, wy / ts);
  });

  return {
    app,
    map,
    world,
    bubble,
    avatars,
    local,
    manager: new AvatarManager(avatars),
    onClick,
    markDirty,
    renderIfDirty,
    updateZoom,
  };
}

/** Draw the call areas: every live jitsi zone call highlights its zone
 *  rectangle (README roadmap "Map enhancements"); the proximity bubble is
 *  the one-tile circle around the centroid of its participants, shown to
 *  the whole room (README §6.3). A locked bubble draws red (docs/arch/
 *  protocol.md `call_lock`); empty `pts` and `rects` clear it.
 *
 *  Dirty-checked: the tick calls this every frame, and `clear()` + re-fill
 *  rebuilds the Graphics geometry each time — for a stationary player in a
 *  static call the output is identical. Zone rects are stable objects (the
 *  map's own zones) so identity equality is a safe short-circuit. Returns
 *  true when the geometry was actually rebuilt (the caller then has to
 *  dirty the scene for the on-demand renderer). */
let bubbleRects: Zone[] | null = null;
let bubblePts: Array<[number, number]> | null = null;
let bubbleLocked = false;
export function drawBubble(
  world: World,
  rects: Zone[],
  pts: Array<[number, number]>,
  locked: boolean,
): boolean {
  if (
    bubbleRects &&
    bubblePts &&
    bubbleLocked === locked &&
    bubbleRects.length === rects.length &&
    bubblePts.length === pts.length &&
    bubbleRects.every((z, i) => z === rects[i]) &&
    bubblePts.every((p, i) => p[0] === pts[i][0] && p[1] === pts[i][1])
  ) {
    return false;
  }
  bubbleRects = rects.slice();
  bubblePts = pts.map((p) => [p[0], p[1]] as [number, number]);
  bubbleLocked = locked;
  world.bubble.clear();
  const ts = world.map.tileSize;
  for (const z of rects) {
    const [zx, zy, zw, zh] = z.rect;
    world.bubble
      .rect(zx * ts, zy * ts, zw * ts, zh * ts)
      .fill({ color: 0x58a858, alpha: 0.15 })
      .stroke({ width: 2, color: 0x58a858, alpha: 0.6 });
  }
  if (pts.length === 0) return true;
  let cx = 0;
  let cy = 0;
  for (const [x, y] of pts) {
    cx += x;
    cy += y;
  }
  cx /= pts.length;
  cy /= pts.length;
  // Red while locked: a closed bubble must be visible to the whole room
  // (the caller draws it for bystanders too) and read as "not enterable".
  const c = locked ? 0xe06060 : 0x58a858;
  world.bubble
    .circle(cx * ts, cy * ts, ts)
    .fill({ color: c, alpha: 0.15 })
    .stroke({ width: 2, color: c, alpha: 0.6 });
  return true;
}

function parseHex(color: string): number {
  const m = /^#?([0-9a-f]{6})$/i.exec(color.trim());
  return m ? Number.parseInt(m[1], 16) : 0xe05f38;
}

/** Center the camera on our avatar (zoom-aware: the world container's
 *  position is the screen offset, so the scale divides it). Returns true
 *  when the camera actually moved — the caller dirties the scene only
 *  then (the on-demand renderer). */
export function followCamera(world: World, x: number, y: number): boolean {
  const ts = world.map.tileSize;
  const { width, height } = world.app.screen;
  const s = world.world.scale.x;
  const px = width / 2 - x * ts * s;
  const py = height / 2 - y * ts * s;
  if (world.world.position.x === px && world.world.position.y === py) return false;
  world.world.position.set(px, py);
  return true;
}
