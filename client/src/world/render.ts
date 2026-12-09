// PixiJS world: tile map, avatars, camera.

import { Application, Assets, CanvasSource, Container, Graphics, Sprite, Texture } from "pixi.js";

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
  /** Click-to-walk indicator (issues #4): draw the remaining path and
   *  goal marker; empty/null clears it. Redraws and dirties the scene. */
  setWalkPath: (pts: Array<[number, number]> | null) => void;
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
  // 2560×1920 2× bake ≈ 20 MB), so the headroom is cheap. `updateZoom`
  // picks the filter: nearest at zoom ≥ 1 keeps the pixel-art blocks hard,
  // linear below 1 where downsampling would alias.
  //
  // The bake is drawn with a 2D canvas, not renderer.generateTexture
  // (issues #5): GPU-rasterising the per-tile sprite quads at the 2×
  // transform leaked a blended texel row across each tile boundary — the
  // thin line between tiles. Canvas 2D draws every tile into an exact
  // integer 2× rectangle (nearest-neighbour), so the bake is pixel-exact.
  const tileBakeResolution = 2;
  const ts = map.tileSize;
  const tileCanvas = document.createElement("canvas");
  tileCanvas.width = map.width * ts * tileBakeResolution;
  tileCanvas.height = map.height * ts * tileBakeResolution;
  const tileCtx = tileCanvas.getContext("2d")!;
  tileCtx.imageSmoothingEnabled = false;
  // One drawImage per non-empty cell, layers in draw order (last wins),
  // each into its exact-integer 2× destination rect.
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
        const sx = (set.margin ?? 0) + (local % set.columns) * (set.tilewidth + (set.spacing ?? 0));
        const sy = (set.margin ?? 0) + Math.floor(local / set.columns) * (set.tileheight + (set.spacing ?? 0));
        tileCtx.save();
        tileCtx.translate(x * ts * tileBakeResolution, y * ts * tileBakeResolution);
        // Tiled flip bits mirror the tile within its own cell: translate to
        // the cell, then mirror around the cell's far edge on the flipped
        // axis so the tile stays inside the cell.
        if (raw & FLIP_H) {
          tileCtx.translate(ts * tileBakeResolution, 0);
          tileCtx.scale(-1, 1);
        }
        if (raw & FLIP_V) {
          tileCtx.translate(0, ts * tileBakeResolution);
          tileCtx.scale(1, -1);
        }
        tileCtx.drawImage(
          texture.source.resource as CanvasImageSource,
          sx,
          sy,
          set.tilewidth,
          set.tileheight,
          0,
          0,
          ts * tileBakeResolution,
          ts * tileBakeResolution,
        );
        tileCtx.restore();
      }
    }
  }
  // The source carries the bake's resolution: without it a canvas-backed
  // texture's size IS the canvas's pixel size, so the 2× bake would draw
  // the map at 2× scale and every tile-unit overlay (zones, walk path,
  // bubble, avatars, collision) would sit at half size on it.
  const tileSprite = new Sprite(
    new Texture(new CanvasSource({ resource: tileCanvas, resolution: tileBakeResolution })),
  );
  // First child: the tile floor sits under the zones, walk path, bubble and
  // avatars that are added below.
  world.addChild(tileSprite);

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

  // Click-to-walk indicator (issues #4): the remaining path as a faint
  // polyline, the goal tile as a ring, drawn between the zone overlay and
  // the avatars (under the walker). Redrawn only when the path changes:
  // the game loop consumes one waypoint per tile and calls setWalkPath
  // each time (the walking frames already dirty the scene).
  const walkPathG = new Graphics();
  world.addChild(walkPathG);
  const setWalkPath = (pts: Array<[number, number]> | null): void => {
    const path = pts ?? [];
    walkPathG.clear();
    if (path.length > 0) {
      const width = Math.max(2, ts * 0.12);
      if (path.length > 1) {
        const [fx, fy] = path[0]!;
        let g = walkPathG.moveTo(fx * ts, fy * ts);
        for (let i = 1; i < path.length; i++) {
          g = g.lineTo(path[i]![0] * ts, path[i]![1] * ts);
        }
        g.stroke({ width, color: 0xb9c2d6, alpha: 0.45, cap: "round", join: "round" });
      }
      const [gx, gy] = path[path.length - 1]!;
      walkPathG.circle(gx * ts, gy * ts, ts * 0.3).stroke({ width, color: 0xb9c2d6, alpha: 0.6 });
    }
    markDirty();
  };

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

  // Click-to-walk (README roadmap "Map enhancements", issues #4): the
  // callback returns the clicked tile coordinates (world-space), or null
  // for a miss. The RIGHT button walks — the left stays free for UI — and
  // the browser's context menu is suppressed on the canvas.
  const onClick: { cb: ((x: number, y: number) => void) | null } = { cb: null };
  app.canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  app.canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 2) return;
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
    setWalkPath,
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
