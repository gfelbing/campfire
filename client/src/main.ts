// Campfire client entry point: boot overlay → map load → Pixi world →
// realtime connection → game loop (docs/arch/client.md).

import { CallManager } from "./call/manager";
import { createCallUI } from "./call/callui";
import { playBlob, playCallSound } from "./call/sound";
import { attachKeys, desiredVelocity, keys } from "./input/keys";
import { Connection } from "./net/connection";
import type { ChatMsg, Dir, MovementBatch, OwnStatus, UserBrief } from "./net/types";
import { boot, loadStatus } from "./ui/boot";
import { createChat, type ChatUI } from "./ui/chat";
import { createHeader } from "./ui/header";
import { openProfileLayer, type Identity } from "./ui/profile";
import { deriveLook, parseColor, normalizeLook } from "./world/characters";
import { createPresence } from "./ui/presence";
import { createSidebar } from "./ui/sidebar";
import { openUpdateModal, versionMismatch } from "./ui/update";
import { isWalkablePoint, parseMap, tileAt, zoneContains, type MapData, type Zone } from "./world/mapdata";
import { createWorld, drawBubble, followCamera } from "./world/render";

declare global {
  interface Window {
    /** id → { name, x, y } — current tile position of every user (e2e). */
    __campfire_users?: Record<string, { name: string; x: number; y: number }>;
    /** Force a mid-call mic switch (e2e step 8b): the dropdown's device
     *  pick is a UI no-op when the only device is already current
     *  (headless has one fake device per kind), so the harness drives
     *  the swap through here. Stripped from the production bundle. */
    __campfire_select_mic?: (id: string) => void;
    __campfire_select_camera?: (id: string) => void;
    __campfire_test_video_swap?: (width: number, height: number) => void;
  }
}

/// Local position sends: 15 Hz while moving, 2 Hz while idle (docs/arch/protocol.md).
const SEND_EVERY_MS = 66; // 15 Hz — the docs/arch/protocol.md per-user cap (was 10 Hz)
const IDLE_EVERY_MS = 500;
/// Avatar radius in tiles for local collision checks.
const AVATAR_R = 0.3;

/** A transient toast (issues.md #2): system/log lines (errors, connection
 *  issues) no longer pollute the chats. Multiple toasts stack; each fades
 *  after 5 s. `name` renders bold before the text (chat toasts). */
function toast(text: string, name?: string): void {
  let host = document.getElementById("toasts");
  if (!host) {
    host = document.createElement("div");
    host.id = "toasts";
    document.body.appendChild(host);
  }
  const el = document.createElement("div");
  el.className = "toast";
  if (name !== undefined) {
    const b = document.createElement("b");
    b.textContent = name;
    el.appendChild(b);
  }
  el.append(text);
  host.appendChild(el);
  window.setTimeout(() => el.remove(), 5000);
}

/** True if an avatar centred at (x, y) overlaps a blocked tile. */
function blocked(map: MapData, x: number, y: number): boolean {
  return (
    !isWalkablePoint(map, x - AVATAR_R, y - AVATAR_R) ||
    !isWalkablePoint(map, x + AVATAR_R, y - AVATAR_R) ||
    !isWalkablePoint(map, x - AVATAR_R, y + AVATAR_R) ||
    !isWalkablePoint(map, x + AVATAR_R, y + AVATAR_R)
  );
}

/** BFS path from (sx, sy) to (tx, ty) over the walkable grid (4-neighbour),
 *  tile centers, or null when unreachable (README roadmap "Map enhancements":
 *  click-to-walk). */
function findPath(
  map: MapData,
  sx: number,
  sy: number,
  tx: number,
  ty: number,
): Array<[number, number]> | null {
  const W = map.width;
  const H = map.height;
  const walkable = (x: number, y: number): boolean =>
    tileAt(map, map.collision, x, y) === 0;
  const start = Math.floor(sy) * W + Math.floor(sx);
  const goal = Math.floor(ty) * W + Math.floor(tx);
  if (!walkable(goal % W, Math.floor(goal / W))) return null;
  if (start === goal) return [];
  const prev = new Map<number, number>();
  const seen = new Set<number>([start]);
  const queue = [start];
  while (queue.length) {
    const cur = queue.shift()!;
    if (cur === goal) break;
    const cx = cur % W;
    const cy = Math.floor(cur / W);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      if (!walkable(nx, ny)) continue;
      const nk = ny * W + nx;
      if (seen.has(nk)) continue;
      seen.add(nk);
      prev.set(nk, cur);
      queue.push(nk);
    }
  }
  if (!seen.has(goal)) return null;
  const path: Array<[number, number]> = [];
  let cur: number | undefined = goal;
  while (cur !== undefined && cur !== start) {
    path.push([cur % W + 0.5, Math.floor(cur / W) + 0.5]);
    cur = prev.get(cur);
  }
  return path.reverse();
}

async function main(): Promise<void> {
  // The app only runs when the page was served over QUIC; a TCP fallback
  // page carries no JS. Clear the bootstrap retry counter (served by the
  // TLS front in crates/campfire-server/src/bootstrap.rs) so a later
  // QUIC outage starts its ~5-attempt reload cycle from scratch.
  try {
    sessionStorage.removeItem("campfire-quic-retry");
  } catch {
    // storage unavailable (private mode); the counter self-expires server-side
  }
  const opts = await boot();
  attachKeys();

  // Identity setup (first visit, or a stale one): the full-page layer
  // shows while the map loads behind it; the join waits for the confirm.
  // Drivers (URL name+color) and returning players skip straight in.
  let identity: Identity = {
    name: opts.name,
    color: opts.color,
    look: opts.look,
  };
  const setupLayer = opts.identityComplete
    ? null
    : openProfileLayer(document.body, identity, {
        mode: "setup",
        confirmLabel: "Join",
      });

  const res = await fetch(`/api/v1/maps/${encodeURIComponent(opts.room)}`);
  if (!res.ok) throw new Error(`map fetch failed: ${res.status}`);
  const map = parseMap(opts.room, await res.json());
  const world = await createWorld(map, opts.name, opts.color, opts.look);
  if (setupLayer) {
    identity = (await setupLayer)!;
    // The world was built with the pre-setup identity: apply the picked one.
    world.local.setName(identity.name);
    world.local.setColor(parseColor(identity.color) ?? 0xffffff);
    world.local.setLook(identity.look);
    world.markDirty(); // sprite rebuilds; the ticker is off
  }
  // Click-to-walk (README roadmap "Map enhancements", issues #4): a
  // right-click on the canvas pathfinds to the clicked tile (unreachable
  // → ignored); the indicator shows the remaining path + goal.
  world.onClick.cb = (tx, ty) => {
    const path = findPath(map, x, y, tx, ty);
    walkPath = path ?? [];
    world.setWalkPath(path);
  };

  // Local state, owned by the game loop below.
  let x = map.spawn[0];
  let y = map.spawn[1];
  let dir: Dir = "s";
  let moving = false;
  let myId = "";
  let chat: ChatUI | null = null;
  let bubbleChat: ChatUI | null = null;

  // Click-to-walk (README roadmap "Map enhancements"): the path queue the
  // game loop consumes; keyboard input clears it.
  let walkPath: Array<[number, number]> = [];

  // Room roster (id → brief).
  const roster = new Map<string, UserBrief>();

  // Debug hook (tools/e2e/e2e.js): `window.__campfire_users` = id → { name,
  // x, y } in tile coords. A plain object — page.evaluate JSON-serializes
  // Maps to {}. Refreshed from the connection callbacks (below) as well as
  // the render loop, so it stays current on background tabs whose rAF loop
  // is throttled; the positions are the last *received* ones (movement()),
  // not the interpolated ones (update()). Stripped from the production
  // bundle (C14): only the `build:e2e` client carries the hook.
  const refreshUsersHook = (): void => {
    if (!__CAMPFIRE_DEBUG__) return;
    const out: Record<string, { name: string; x: number; y: number }> = {};
    const tiles = world.manager.latestPositions();
    for (const [id, u] of roster) {
      let px = 0;
      let py = 0;
      if (id === myId) {
        px = x;
        py = y;
      } else {
        const p = tiles.get(id);
        if (p) {
          px = p[0];
          py = p[1];
        }
      }
      out[id] = { name: u.name, x: px, y: py };
    }
    window.__campfire_users = out;
  };

  // Active calls by zone key ("" = the proximity bubble): room-wide call
  // state, powers the avatars' headphone badge. Rooms can carry several
  // concurrent calls (one per occupied jitsi zone); a user is in at most
  // one of them.
  const calls = new Map<string, Set<string>>();
  // The locked calls (docs/arch/protocol.md `call_lock`), same keys:
  // a locked proximity bubble is drawn red and visible to the whole room.
  const lockedCalls = new Set<string>();
  // The stale-client modal (docs/arch/protocol.md `client_version`) opens
  // at most once per page load, even if the connection drops and the
  // hello re-arrives.
  let updateModalShown = false;
  const inCallAll = (): Set<string> => {
    const all = new Set<string>();
    for (const s of calls.values()) for (const id of s) all.add(id);
    return all;
  };
  const refreshCallUi = (): void => {
    const inCall = inCallAll();
    for (const id of roster.keys()) {
      if (id !== myId) world.manager.setInCall(id, inCall.has(id));
    }
    world.local.setInCall(inCall.has(myId));
    presence.setInCall(inCall);
    world.markDirty(); // the headphone badges are map sprites
  };

  const conn = new Connection(opts.room, identity.name, identity.color, identity.look, loadStatus(), {
    onHello: (h) => {
      myId = h.you;
      // Stale page (docs/arch/protocol.md `client_version`): the server
      // serves a different client version than this page loaded — offer a
      // refresh. A server without the version file cannot detect a
      // mismatch (silent no-op).
      const served = h.client_version;
      if (served !== undefined && !updateModalShown && versionMismatch(__CAMPFIRE_VERSION__, served)) {
        updateModalShown = true;
        openUpdateModal(__CAMPFIRE_VERSION__, served);
      }
      const me = h.users.find((u) => u.id === h.you);
      if (me) {
        x = me.x;
        y = me.y;
        dir = me.d;
      }
      roster.clear();
      for (const u of h.users) roster.set(u.id, u);
      world.local.setDir(dir);
      // Our own pixel-art look: the chosen one (the profile menu), else
      // the stable hash of our room-visible name (the id is random per
      // session). The roster is the authority; clamp against the sheets.
      world.local.setLook(
        normalizeLook(
          { skin: me?.skin, top: me?.top, mid: me?.mid, bottom: me?.bottom },
          deriveLook(me?.name ?? identity.name),
        ),
      );
      world.manager.hello(h.users, h.you);
      // Presence dots on the map: every rostered avatar (ours included).
      for (const u of h.users) world.manager.setStatus(u.id, u.status ?? "online");
      if (me) world.local.setStatus(me.status ?? "online");
      world.markDirty(); // roster sprites + local look/dir/status
      refreshUsersHook();
      sidebar.setUserCount(roster.size);
      manager.setSelfId(h.you);
      presence.setUsers(h.users, new Set(h.call.map((u) => u.id)));
      // issues.md #1: a reload re-join restores the parked position
      // (docs/arch/protocol.md), which may already sit inside a
      // silentZone — evaluate the zone on entry, not only on the
      // movement edge (a standing avatar never moves, so the per-tick
      // edge would never fire and the user sat green in the zone). Last
      // on purpose: every snapshot application above (local status,
      // presence rows) reverts to the re-join's `online`, and the zone
      // owns the status while we stand in it.
      applySilentZone(map.zones.some((z) => z.silent && zoneContains(z, x, y)));
      // Reconnect-with-token (docs/arch/protocol.md): `hello.call` is the authoritative
      // roster of the call we were in (if it survived our drop). Zone
      // catch-up `call_start`s (sent right after) refine the zone key.
      calls.clear();
      calls.set("", new Set(h.call.map((u) => u.id)));
      lockedCalls.clear();
      // hello's catch-up covers the call WE are in (a bystander's lock
      // state arrives via the per-call call_start catch-up right after).
      if (h.call_locked === true && h.call.some((u) => u.id === h.you)) lockedCalls.add("");
      const mine = calls.get("")!;
      if (mine.has(myId)) {
        void manager.rejoinCall(h.call, h.ticket, h.call_locked === true);
      } else if (manager.inCall()) {
        manager.onCallEnd("ended while you were disconnected");
      }
      // The room-wide `call_start` catch-ups arrive right after this `hello`
      // (docs/arch/protocol.md); their handlers light up the in-call badges
      // once the roster is known.
      refreshCallUi();
    },
    onJoined: (u: UserBrief) => {
      world.manager.joined(u);
      roster.set(u.id, u);
      sidebar.setUserCount(roster.size);
      presence.addUser(u);
      world.markDirty(); // a new avatar sprite appeared
      refreshUsersHook();
    },
    onLeft: (id) => {
      world.manager.left(id);
      roster.delete(id);
      sidebar.setUserCount(roster.size);
      presence.removeUser(id);
      world.markDirty(); // the avatar sprite was destroyed
      refreshUsersHook();
    },
    onChat: (c: ChatMsg) => {
      if ((c.scope ?? "room") === "call") bubbleChat?.add(c, myId);
      else chat?.add(c, myId);
    },
    onTyping: (id, on) => {
      chat?.typing(id, on);
      bubbleChat?.typing(id, on);
    },
    onUserStatus: (id, s) => {
      presence.setStatus(id, s);
      world.manager.setStatus(id, s);
      if (id === myId) world.local.setStatus(s);
      world.markDirty(); // the status dot is a map sprite
    },
    onMovement: (batch: MovementBatch) => {
      world.manager.movement(batch.m);
      refreshUsersHook();
      // `sz` (README roadmap "Map enhancements"): a peer inside a silentZone
      // is muted locally. The 🔇 map badge is gone — silent zones set
      // presence to dnd, so the red status dot marks them.
      for (const e of batch.m) {
        manager.setSilent(e.id, e.sz === true);
        presence.setDnd(e.id, e.sz === true);
      }
    },
    // Bubble state (docs/arch/protocol.md): the manager owns the state machine;
    // the room-wide call *state* also drives the headphone badges.
    onCallStart: (ps, zone, ticket, locked) => {
      const key = zone ?? "";
      calls.set(key, new Set(ps.map((p) => p.id)));
      // The roster broadcast is the authoritative lock state for this call
      // (catch-up on join and re-sync on membership change alike).
      if (locked === true) lockedCalls.add(key);
      else lockedCalls.delete(key);
      // A roster containing us replaces any stale provisional membership
      // (a user is in at most one call).
      if (calls.get(key)!.has(myId)) {
        for (const [k, s] of calls) {
          if (k !== key && s.has(myId)) calls.delete(k);
        }
        manager.onCallStart(ps, ticket, locked === true);
      }
      refreshCallUi();
    },
    onCallLeave: (id, zone) => {
      const key = zone ?? "";
      const s = calls.get(key);
      if (s?.has(id)) {
        // A leaver from our call also tears down our media state.
        if (s.has(myId)) manager.onCallLeave(id);
        s.delete(id);
        if (s.size === 0) {
          calls.delete(key);
          lockedCalls.delete(key);
        }
      }
      refreshCallUi();
    },
    onCallEnd: (reason, zone) => {
      const key = zone ?? "";
      if (calls.get(key)?.has(myId)) manager.onCallEnd(reason);
      calls.delete(key);
      lockedCalls.delete(key);
      refreshCallUi();
    },
    onCallMute: (id, a, v) => manager.onCallMute(id, a, v),
    onCallScreen: (id, on) => manager.onCallScreen(id, on),
    onCallLock: (id, on) => {
      manager.onCallLock(id, on);
      // The broadcast names the toggler, not the call: find `id`'s call
      // (a user is in at most one) and flip its lock state. The next tick
      // redraws the bubble; badges are unaffected (membership didn't change).
      for (const [k, s] of calls) {
        if (s.has(id)) {
          if (on) lockedCalls.add(k);
          else lockedCalls.delete(k);
          break;
        }
      }
    },
    onTicket: (ticket) => manager.onTicket(ticket),
    // exitUrl zones (README roadmap "Map enhancements"): the server owns
    // the URL → map-id rule and tells us the target; same name + color.
    onNavigate: (map) => navigateToRoom(map, 50),
    onError: (code) => {
      toast(`server error: ${code}`);
      manager.onError(code);
    },
    onStatus: () => {
      // A dropped connection must NOT tear down the call locally: the
      // server keeps our call membership through the reconnect window, and
      // the next `hello.call` roster is the truth (docs/arch/protocol.md).
    },
  });

  /** Leave this room immediately (the server broadcasts `left` and tears
   *  the session down), then reload into `room`. The identity (name/color)
   *  lives in localStorage (boot.ts) and survives the reload, so a
   *  rejoin-with-new-identity is the same code path. The delay lets the
   *  `left` broadcast land before navigation kills the session
   *  (docs/dev/testing.md). */
  const navigateToRoom = (room: string, delayMs: number): void => {
    conn.sendLeave();
    window.setTimeout(() => {
      window.location.href = `/play/${room.split("/").map(encodeURIComponent).join("/")}/`;
    }, delayMs);
  };

  // Sidebar next to the map (README roadmap "UI redesign"): two accordion
  // sections — Users, Chat — each existing component mounts into its body.
  // The call theater overlays the map from `#ui`.
  const sidebar = createSidebar();
  const ui = document.getElementById("ui")!; // the theater's overlay layer
  const presence = createPresence(sidebar.pane("players"));
  chat = createChat(sidebar.pane("chat"), (t, scope) => conn.sendChat(t, scope), (on) => conn.sendTyping(on), {
    scope: "room",
    onActivity: (m) => {
      sidebar.chatActivity(true);
      // Off-screen chat arrives as a toast with the "blob" blip; the panel
      // itself stays quiet (the line is already in the list).
      if (!sidebar.chatOpen()) {
        toast(`${m.name}: ${m.text}`, m.name);
        playBlob();
      }
    },
  });
  // Bubble chat (issues.md #2): a second channel that exists only while in
  // a call; it sends with the `call` scope and is cleared when the call
  // ends (campfire keeps no chat history).
  bubbleChat = createChat(
    sidebar.pane("bubble"),
    (t, scope) => conn.sendChat(t, scope),
    (on) => conn.sendTyping(on),
    {
      scope: "call",
      onActivity: (m) => {
        sidebar.bubbleActivity(true);
        if (!sidebar.bubbleOpen()) {
          toast(`${m.name}: ${m.text}`, m.name);
          playBlob();
        }
      },
    },
  );
  const callUI = createCallUI(
    ui,
    {
      onHangup: () => manager.hangup(),
      onToggleLock: () => manager.toggleLock(),
    },
    { name: identity.name, color: identity.color, look: identity.look },
  );
  const manager = new CallManager(conn, {
    onPhase: (ph) => {
      callUI.setPhase(ph);
      header.setInCall(ph.p === "in-call" || ph.p === "joining");
      // The bubble chat exists only while in a call (issues.md #2) and is
      // cleared when the call ends, so each call starts with a fresh panel.
      sidebar.setBubbleVisible(ph.p === "in-call");
      if (ph.p !== "in-call") bubbleChat?.clear();
    },
    onLocalStream: (s) => callUI.setLocalStream(s),
    onLocalLevel: (level) => callUI.setLocalLevel(level),
    onPeers: (ps) => callUI.setPeers(ps),
    onPeerLevel: (id, level) => callUI.setPeerLevel(id, level),
    onLocalMute: (a, v) => {
      header.setMute(a, v);
      callUI.setLocalVideo(v);
    },
    onLocalScreen: (on) => header.setScreen(on),
    onLocalScreenStream: (s) => callUI.setLocalScreenStream(s),
    onCallLock: (on) => callUI.setLocked(on),
    onLog: (t) => toast(t),
    onCallSound: (s) => playCallSound(s),
  }, opts.room);
  // Top bar: the burger toggles the sidebar; the map switcher navigates the
  // same way room switching does; the profile button opens the full-page
  // identity layer (a changed identity rejoins); the global 🎤/📷/🖥
  // buttons wire to the manager and transport; status changes are
  // announced to the room and re-shape call behavior.
  const header = createHeader(sidebar, opts.room, {
    name: identity.name,
    color: identity.color,
    look: identity.look,
    status: loadStatus(),
    onSwitchMap: (map) => navigateToRoom(map, 150),
    onOpenProfile: () => {
      void openProfileLayer(document.body, identity, {
        mode: "edit",
        confirmLabel: "Done",
      }).then((next) => {
        if (!next) return;
        if (
          next.name !== identity.name ||
          next.color !== identity.color ||
          next.look.skin !== identity.look.skin ||
          next.look.top !== identity.look.top ||
          next.look.mid !== identity.look.mid ||
          next.look.bottom !== identity.look.bottom
        ) {
          identity = next;
          navigateToRoom(opts.room, 150);
        }
      });
    },
    onStatusChange: (s) => {
      conn.sendStatus(s);
      manager.setStatus(s);
      // The server does not echo `status` back to the sender (their UI is
      // expected to already show it) — update our own Users-list row and
      // map avatar here.
      if (myId) presence.setStatus(myId, s);
      world.local.setStatus(s);
      world.markDirty(); // our own status dot
    },
    onToggleMute: () => manager.toggleMute(),
    onToggleCamera: () => manager.toggleCamera(),
    onToggleScreen: () => manager.toggleScreen(),
    onListMediaDevices: () => manager.listMediaDevices(),
    onSelectMic: (id, label) => void manager.selectMic(id, label),
    onSelectCamera: (id, label) => void manager.selectCamera(id, label),
  });
  header.setMute(true, true);
  // E2e hook (tools/e2e/moq.js step 8b): force the mid-call device swap
  // the dropdown cannot trigger with a single device (the picked device
  // is always current). Only in the `build:e2e` client.
  if (__CAMPFIRE_DEBUG__) {
    window.__campfire_select_mic = (id: string) => void manager.selectMic(id);
    window.__campfire_select_camera = (id: string) => void manager.selectCamera(id);
    // E2e hook (tools/e2e/moq.js step 8c): replace the camera source with
    // synthetic frames of a different geometry, routed through the same
    // fixed-geometry scaler — a deterministic differing-resolution
    // device switch (the fake headless camera cannot be constrained to
    // another size).
    window.__campfire_test_video_swap = (width: number, height: number) =>
      void manager.testSwapFrames(width, height);
  }

  // Auto-busy (issues.md #1, #3): when the tab/window loses focus with no
  // active call and `online` status, switch to `busy` — flagged as
  // automatic. On refocus, only an automatic `busy` returns to `online`
  // (a status set manually stays). `dnd` never changes automatically,
  // either direction.
  let autoBusy = false;
  window.addEventListener("blur", () => {
    if (!manager.inCall() && header.status() === "online") {
      autoBusy = true;
      header.setStatus("busy");
    }
  });
  window.addEventListener("focus", () => {
    if (autoBusy) {
      autoBusy = false;
      // Still inside a silent zone? Keep the zone's dnd and re-target the
      // restore (the blur's busy is cancelled; leaving the zone later
      // returns us to online, not to a stale blur-busy).
      if (inSilentZone && silentDnd) {
        prevSilentStatus = "online";
      } else {
        header.setStatus("online");
      }
    }
  });

  // Silent zones (README roadmap "Map enhancements"): standing inside one
  // is "do not disturb me here", so our presence goes dnd for as long as
  // we are inside — regardless of the status we had (dnd is idempotent);
  // leaving the zone restores what we came in with. The blur auto-busy
  // above re-targets its own restore so the zone owns the status while we
  // stand in it. The proximity-audio muting for the zone's occupants is
  // unchanged (server-side `sz` flag).
  let silentDnd = false;
  let inSilentZone = false;
  let prevSilentStatus: OwnStatus | null = null;
  /** Edge-triggered silent-zone transition: dnd while inside, restore the
   *  incoming status on exit. Called from the game loop each tick AND once
   *  at `hello` (issues.md #1): the restored position may already be inside
   *  a zone, where no movement edge would ever fire. */
  const applySilentZone = (nowSilent: boolean): void => {
    if (nowSilent === inSilentZone) return;
    inSilentZone = nowSilent;
    if (nowSilent && header.status() !== "dnd") {
      prevSilentStatus = header.status();
      silentDnd = true;
      header.setStatus("dnd");
    } else if (!nowSilent && silentDnd) {
      silentDnd = false;
      const restore = prevSilentStatus;
      prevSilentStatus = null;
      if (restore !== null && header.status() === "dnd") header.setStatus(restore);
    }
  };

  // Game loop: integrate local movement, draw, send at ≤15 Hz (2 Hz idle).
  let lastSend = 0;
  let prev = performance.now();
  /** Whether the previous tick rendered us moving (the stop edge). */
  let wasMovingPrev = false;
  const tick = (now: number): void => {
    // Schedule the next frame FIRST: a throw anywhere below (transport,
    // rendering) must never kill the loop — that once froze the whole game.
    requestAnimationFrame(tick);
    const dt = Math.min((now - prev) / 1000, 0.1);
    prev = now;

    const v = desiredVelocity(dt);
    if (v.moving) {
      if (walkPath.length > 0) world.setWalkPath(null);
      walkPath = []; // keyboard input cancels click-to-walk (clears the indicator)
      moving = true;
      // Face the dominant axis.
      dir =
        Math.abs(v.vx) >= Math.abs(v.vy)
          ? v.vx > 0
            ? "e"
            : "w"
          : v.vy > 0
            ? "s"
            : "n";
      // Axis-separated collision: try x, then y.
      const nx = x + v.vx;
      const ny = y + v.vy;
      if (!blocked(map, nx, y)) x = nx;
      if (!blocked(map, x, ny)) y = ny;
    } else if (walkPath.length > 0) {
      // Click-to-walk (README roadmap "Map enhancements"): step toward the
      // next waypoint at walk speed (run speed with Shift held).
      const [tx, ty] = walkPath[0]!;
      const dx = tx - x;
      const dy = ty - y;
      const d = Math.hypot(dx, dy);
      if (d < 0.05) {
        walkPath.shift();
        if (walkPath.length === 0) {
          moving = false; // the path is done
          world.setWalkPath(null); // and the indicator with it
        } else {
          world.setWalkPath(walkPath); // the line shrinks from the head
        }
      } else {
        const speed = keys.run ? 12 : 6;
        const step = Math.min(speed * dt, d);
        const nx = x + (dx / d) * step;
        const ny = y + (dy / d) * step;
        moving = true;
        if (!blocked(map, nx, y)) x = nx;
        if (!blocked(map, x, ny)) y = ny;
        dir = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? "e" : "w") : dy > 0 ? "s" : "n";
      }
    } else {
      // No key held, no path: stop bobbing and drop to the 2 Hz idle rate.
      moving = false;
    }

    // exitUrl zones (README roadmap "Map enhancements"): the server detects
    // the zone entry and sends `navigate` with the resolved map id.

    const ts = map.tileSize;
    world.local.setPos(x * ts, y * ts);
    world.local.setDir(dir);
    world.local.setMoving(moving, now);
    const remotesChanged = world.manager.update(now, ts);
    refreshUsersHook();
    const cameraMoved = followCamera(world, x, y);
    // On-demand rendering (client feedback: constant redraws eat battery):
    // the Pixi ticker is off; this is the only place per-frame pixel
    // changes are detected. Any of: we walk (bob + walk cycle animate), we
    // just stopped (the bob settles to 0 — one last frame), a remote
    // avatar moved/animates, the camera followed, or the zoom is easing.
    const zooming = world.updateZoom(dt * 1000);
    if (
      moving ||
      wasMovingPrev ||
      remotesChanged ||
      cameraMoved ||
      zooming
    ) {
      world.markDirty();
    }

    // The call area: every live zone call highlights its rectangle; the
    // proximity bubble is a one-tile circle at the centroid of our call's
    // participants (server computes membership from the same geometry).
    // No union set here: the tick only needs "some call is live" — the
    // per-badge membership check is refreshCallUi's event-driven job.
    const rects: Zone[] = [];
    let live = false;
    for (const [k, s] of calls) {
      if (s.size === 0) continue;
      live = true;
      if (k === "") continue;
      const zone = map.zones.find((z) => z.jitsiRoom === k || z.name === k);
      if (zone) rects.push(zone);
    }
    const bubbleRoster = calls.get("");
    const bubbleLocked = bubbleRoster !== undefined && lockedCalls.has("");
    if (live) {
      // The circle shows the room's proximity bubble to everyone (like the
      // zone rects), red while locked (docs/arch/protocol.md `call_lock`);
      // zone members in other zones are already covered by their rects.
      const pts: Array<[number, number]> = [];
      if (bubbleRoster) {
        if (myId !== "" && bubbleRoster.has(myId)) pts.push([x, y]);
        const tiles = world.manager.positions();
        for (const id of bubbleRoster) {
          if (id !== myId) {
            const p = tiles.get(id);
            if (p) pts.push(p);
          }
        }
      }
      // A rebuilt bubble is a pixel change → dirty the scene.
      if (drawBubble(world, rects, pts, bubbleLocked)) world.markDirty();
    } else {
      if (drawBubble(world, [], [], false)) world.markDirty();
    }

    // The stop is edge-triggered: behind the 2 Hz idle gate the final
    // mv=0 batch would take up to IDLE_EVERY_MS to leave, during which
    // other clients dead-reckon along the last velocity (EXTRAPOLATE_MS)
    // and then freeze mid-walk — the avatar visibly jumps when the stop
    // lands. Walk sends stay on the 15 Hz gate.
    if (
      (wasMovingPrev && !moving) ||
      now - lastSend >= (moving ? SEND_EVERY_MS : IDLE_EVERY_MS)
    ) {
      lastSend = now;
      conn.sendMove(x, y, dir, moving);
    }
    wasMovingPrev = moving;

    // Silent-zone presence (see `applySilentZone` above): edge-triggered
    // on entering/leaving a `silentZone`.
    applySilentZone(map.zones.some((z) => z.silent && zoneContains(z, x, y)));

    // Paint whatever the frame above (and the event callbacks that ran
    // since the last paint) changed; idle frames are free.
    world.renderIfDirty();
  };

  conn.start();
  requestAnimationFrame(tick);
}

main().catch((err) => {
  console.error(err);
  // textContent only: `err` can carry user-influenceable text (URL
  // params, server error bodies) — innerHTML would be a DOM XSS sink.
  const overlay = document.createElement("div");
  overlay.className = "fatal";
  const h1 = document.createElement("h1");
  h1.textContent = "🔥 Campfire";
  const p = document.createElement("p");
  p.textContent = `Something went wrong: ${String(err)}`;
  overlay.append(h1, p);
  document.body.appendChild(overlay);
});
