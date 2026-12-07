// B4 (docs/dev/improvement-plan.md): a `call_start` re-sync that arrives
// while the auto-join media prompt is open ("joining") must be stashed
// and applied on entry — not dropped, and not entered with the stale
// roster/ticket the join was started with. A call that ends while the
// prompt is open must not be entered afterwards either.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// manager.ts imports MoqCall from ./moq and AudioCall from ./audio, and
// both pull the @moq bundles, which do not resolve under vitest's node
// environment. The tests stub the session layer (startMedia is spied),
// so no real call object is ever built.
vi.mock("./moq", () => ({
  MoqCall: class {
    static start(): Promise<unknown> {
      throw new Error("MoqCall.start must not run in manager unit tests");
    }
  },
}));
vi.mock("./audio", () => ({
  AudioCall: class {
    static start(): Promise<unknown> {
      throw new Error("AudioCall.start must not run in manager unit tests");
    }
  },
}));

import { CallManager, type CallSignaling, type CallUiHooks, type PeerView } from "./manager";
import type { UserBrief } from "../net/types";

const user = (id: string): UserBrief => ({ id, name: id });

const dummySend: CallSignaling = {
  sendBubble: () => {},
  sendCallMute: () => {},
  sendCallScreen: () => {},
  sendCallLock: () => {},
  sendCallLeave: () => {},
  requestTicket: () => {},
  getRtt: async () => null,
};

function dummyHooks(): CallUiHooks & { peers: PeerView[][] } {
  const peers: PeerView[][] = [];
  return {
    peers,
    onPhase: () => {},
    onLocalStream: () => {},
    onLocalLevel: () => {},
    onPeers: (v) => peers.push(v),
    onPeerLevel: () => {},
    onLocalMute: () => {},
    onLocalScreen: () => {},
    onLocalScreenStream: () => {},
    onCallLock: () => {},
    onLog: () => {},
    onCallSound: () => {},
  };
}

/** The private surface under test, typed for `vi.spyOn` (no `any`: the
 *  lint config forbids it). */
type ManagerInternals = {
  acquireMedia: () => Promise<MediaStream | null>;
  startMedia: (ticket?: string) => void;
};

describe("call_start re-syncs while the media prompt is open (B4)", () => {
  let releaseMedia: (s: MediaStream | null) => void;
  let mediaGate: Promise<MediaStream | null>;
  const tickets: (string | undefined)[] = [];
  const proto = CallManager.prototype as unknown as ManagerInternals;

  vi.stubGlobal(
    "window",
    {
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
      clearInterval: (h: number) => clearInterval(h),
    },
  );
  vi.stubGlobal(
    "MediaStream",
    class {
      getTracks(): MediaStreamTrack[] {
        return [];
      }
    },
  );

  beforeEach(() => {
    tickets.length = 0;
    mediaGate = new Promise<MediaStream | null>((res) => (releaseMedia = res));
    // Both spies per test: `afterEach` restores all mocks.
    vi.spyOn(proto, "acquireMedia").mockImplementation(async () => mediaGate);
    vi.spyOn(proto, "startMedia").mockImplementation((ticket) => {
      tickets.push(ticket);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const settle = async () => {
    // The auto-join IIFE is a chain of microtasks after the gate opens.
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  it("applies a re-sync's roster and ticket on entry", async () => {
    const hooks = dummyHooks();
    const m = new CallManager(dummySend, hooks, "room");
    m.setSelfId("me");
    m.onCallStart([user("me"), user("a")], "t1");
    expect(m.phase.p).toBe("joining");
    // A newcomer joins while the prompt is open: fresh roster + ticket.
    m.onCallStart([user("me"), user("a"), user("b")], "t2");
    releaseMedia(new MediaStream());
    await settle();
    expect(m.phase.p).toBe("in-call");
    expect(tickets).toEqual(["t2"]);
    const last = hooks.peers[hooks.peers.length - 1];
    expect(last.map((p) => p.id).sort()).toEqual(["a", "b"]);
    m.hangup();
  });

  it("enters with the original roster and ticket when nothing re-synced", async () => {
    const hooks = dummyHooks();
    const m = new CallManager(dummySend, hooks, "room");
    m.setSelfId("me");
    m.onCallStart([user("me"), user("a")], "t1");
    releaseMedia(new MediaStream());
    await settle();
    expect(m.phase.p).toBe("in-call");
    expect(tickets).toEqual(["t1"]);
    m.hangup();
  });

  it("does not enter a call that ended while the prompt was open", async () => {
    const hooks = dummyHooks();
    const m = new CallManager(dummySend, hooks, "room");
    m.setSelfId("me");
    m.onCallStart([user("me"), user("a")], "t1");
    m.onCallEnd("last_left");
    releaseMedia(new MediaStream());
    await settle();
    expect(m.phase.p).toBe("idle");
    expect(tickets).toEqual([]);
  });
});

describe("call lock (docs/arch/protocol.md call_lock)", () => {
  const locksSent: boolean[] = [];
  const send: CallSignaling = { ...dummySend, sendCallLock: (on) => locksSent.push(on) };
  const proto = CallManager.prototype as unknown as ManagerInternals;

  beforeEach(() => {
    locksSent.length = 0;
    vi.spyOn(proto, "acquireMedia").mockImplementation(async () => new MediaStream());
    vi.spyOn(proto, "startMedia").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  it("toggles the lock only while in a call; leaving clears it", async () => {
    const locksSeen: boolean[] = [];
    const hooks = dummyHooks();
    hooks.onCallLock = (on) => locksSeen.push(on);
    const m = new CallManager(send, hooks, "room");
    m.setSelfId("me");
    m.toggleLock(); // idle: no call to lock
    expect(m.locked).toBe(false);
    expect(locksSent).toEqual([]);
    m.onCallStart([user("me"), user("a")], "t1");
    await settle();
    m.toggleLock();
    expect(m.locked).toBe(true);
    expect(locksSent).toEqual([true]);
    m.toggleLock();
    expect(m.locked).toBe(false);
    expect(locksSent).toEqual([true, false]);
    m.hangup();
    expect(m.locked).toBe(false);
    expect(locksSeen).toEqual([true, false, false]); // reset announces unlock
  });

  it("applies a peer's toggle; a roster re-sync is catch-up", async () => {
    const locksSeen: boolean[] = [];
    const hooks = dummyHooks();
    hooks.onCallLock = (on) => locksSeen.push(on);
    const m = new CallManager(send, hooks, "room");
    m.setSelfId("me");
    m.onCallStart([user("me"), user("a")], "t1");
    await settle();
    m.onCallLock("a", true);
    expect(m.locked).toBe(true);
    // The server never echoes our own toggle (optimistic local update).
    m.onCallLock("me", false);
    expect(m.locked).toBe(true);
    // A re-sync roster carries the authoritative state (no ticket: a
    // ticketed re-sync would start the mocked, throwing video session).
    m.onCallStart([user("me"), user("a")], undefined, false);
    expect(m.locked).toBe(false);
    expect(locksSeen).toEqual([true, false]);
  });
});
