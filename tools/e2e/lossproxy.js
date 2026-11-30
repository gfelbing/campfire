//! User-space loss/reorder proxy for the MoQ e2e (docs/dev/loss-reordering.md
//! §2 step 0) — the no-sudo replacement for `tc netem`.
//!
//! Listens TCP+UDP on one port and forwards everything to the real server:
//! TCP (the Alt-Svc bootstrap and the first HTTP request) is a byte pipe;
//! UDP (the QUIC/WebTransport media path) is degraded per packet:
//!
//! - `loss` % of datagrams are dropped,
//! - a further `reorder` % are held back by `reorderHold` ms, so a later
//!   packet overtakes them (what the audio `Order` module and the ring
//!   have to survive),
//! - every datagram is additionally delayed by `delay` ms.
//!
//! Both directions are degraded (uplink and downlink), mirroring what the
//! netem recipes matched on the server port.
//!
//! Uplink sockets are per client 4-tuple: the reply then arrives on the
//! same socket, so demuxing server→client needs no QUIC header parsing
//! (parsing CIDs would mean touching the encrypted header format). One
//! browser page = one QUIC connection = one socket; sockets idle for
//! `IDLE_MS` are reclaimed.
//!
//! CLI: node lossproxy.js --upstream 8443 [--listen 0] [--loss 5]
//! [--reorder 4] [--delay 20] — prints the bound port as the last line
//! (`proxy: 127.0.0.1:PORT`); the harnesses spawn it in-process instead.

"use strict";

const dgram = require("node:dgram");
const net = require("node:net");

/** Reclaim an uplink socket after this much silence (a QUIC idle
 *  connection with keep-alives every ~15 s stays well inside it). */
const IDLE_MS = 60_000;
/** How long a held-back (reordered) packet may sit before it is delivered
 *  anyway — netem delivers late rather than never. */
const REORDER_HOLD_MS = 40;
/** Upper bound on the forward queue, so a stalled upstream drains the
 *  proxy instead of growing memory without bound. */
const QUEUE_LIMIT = 2048;

/**
 * Start the proxy.
 *
 * @param {object} opts
 * @param {string} [opts.host] upstream host (default 127.0.0.1)
 * @param {number} opts.upstreamPort the real server's port
 * @param {number} [opts.listenPort] 0 = ephemeral
 * @param {number} [opts.loss] percent of datagrams dropped (0-100)
 * @param {number} [opts.reorder] percent held back to be overtaken (0-100)
 * @param {number} [opts.delay] base per-datagram delay, ms
 * @returns {Promise<{port: number, stop: () => Promise<void>}>}
 */
async function start({
  host = "127.0.0.1",
  upstreamPort,
  listenPort = 0,
  loss = 0,
  reorder = 0,
  delay = 0,
} = {}) {
  if (!upstreamPort) throw new Error("lossproxy: --upstream port is required");
  // One RNG at module scope makes the packet path deterministic under a
  // seed later, if a repro becomes necessary; today Math.random is fine.
  const drop = () => Math.random() * 100 < loss;
  const holdback = () => Math.random() * 100 < reorder;
  /** First-N packet trace (LOSSPROXY_DEBUG=1): shows whether datagrams
   *  flow at all and where they die. */
  const debug = process.env.LOSSPROXY_DEBUG === "1";
  let traced = 0;
  const trace = (what, extra) => {
    if (!debug || traced++ > 40) return;
    console.log(`[lossproxy] #${traced} ${what}${extra ? " " + extra : ""}`);
  };

  /** Forward one datagram via `entry` unless it is dropped; holdback
   *  packets are delivered late so a peer packet can overtake them. */
  function forward(entry, msg, rinfo) {
    if (drop()) return;
    const extra = holdback() ? REORDER_HOLD_MS : 0;
    const at = delay + extra;
    if (at === 0) {
      send(entry, msg, rinfo);
      return;
    }
    setTimeout(() => send(entry, msg, rinfo), at);
  }

  function send(entry, msg, rinfo) {
    // The socket may have been reclaimed while a held packet waited.
    if (entry.closed) return;
    entry.sock.send(msg, rinfo.port, rinfo.address, (err) => {
      if (err) trace("send error", String(err));
    });
  }

  const udp = dgram.createSocket({ type: "udp6", reuseAddr: false });
  /** Same shape as an uplink entry, for the client-facing socket. */
  const udpEntry = { sock: udp, closed: false };
  /** client "ip:port" → { sock, timer, closed } */
  const uplinks = new Map();
  let tcpServer;

  udp.on("message", (msg, rinfo) => {
    trace("client->server", `${msg.length}B from ${rinfo.address}:${rinfo.port}`);
    const key = `${rinfo.address}:${rinfo.port}`;
    let up = uplinks.get(key);
    if (!up) {
      if (uplinks.size >= QUEUE_LIMIT) return; // shed, never grow unbounded
      // Match the upstream address family: a udp6 socket cannot send to
      // a plain IPv4 address (no mapped-address normalization here).
      const sock = dgram.createSocket({ type: net.isIP(host) === 4 ? "udp4" : "udp6" });
      const entry = { sock, timer: null, closed: false };
      trace("new uplink", `${key} -> ${host}:${upstreamPort}`);
      sock.on("message", (back) => {
        trace("server->client", `${back.length}B to ${rinfo.address}:${rinfo.port}`);
        forward(udpEntry, back, rinfo);
      });
      sock.on("error", () => uplinks.delete(key));
      sock.on("close", () => { entry.closed = true; });
      sock.bind(0);
      up = entry;
      uplinks.set(key, up);
    }
    clearTimeout(up.timer);
    up.timer = setTimeout(() => {
      up.closed = true;
      try { up.sock.close(); } catch { /* already closed */ }
      uplinks.delete(key);
    }, IDLE_MS);
    forward(up, msg, { port: upstreamPort, address: host });  });

  await new Promise((resolve, reject) => {
    udp.once("error", reject);
    // "::" dual-stack (ipv6Only defaults off): the browser may resolve
    // localhost to ::1 — a QUIC write to a closed address family fails
    // outright (no TCP-style fallback), so the proxy must listen v6+v4.
    udp.bind(listenPort, "::", () => resolve());
  });
  const port = udp.address().port;

  // TCP passthrough: the bootstrap request must reach the server byte-
  // identical (TLS) — no inspection, one pipe per connection.
  tcpServer = net.createServer((client) => {
    const up = net.connect(upstreamPort, host);
    client.on("error", () => up.destroy());
    up.on("error", () => client.destroy());
    client.pipe(up);
    up.pipe(client);
  });
  await new Promise((resolve, reject) => {
    tcpServer.once("error", reject);
    tcpServer.listen(port, "::", resolve);
  });

  return {
    port,
    async stop() {
      udpEntry.closed = true;
      for (const [, up] of uplinks) {
        clearTimeout(up.timer);
        try { up.sock.close(); } catch { /* already closed */ }
      }
      uplinks.clear();
      await new Promise((r) => tcpServer.close(r));
      udp.close();
    },
  };
}

module.exports = { start };

if (require.main === module) {
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 && i + 1 < process.argv.length
      ? process.argv[i + 1]
      : fallback;
  };
  const num = (name, fallback) => Number(arg(name, fallback));
  start({
    upstreamPort: num("upstream", 8443),
    listenPort: num("listen", 0),
    loss: num("loss", 0),
    reorder: num("reorder", 0),
    delay: num("delay", 0),
  }).then((p) => {
    console.log(`proxy: 127.0.0.1:${p.port} (loss ${arg("loss", 0)}% reorder ${arg("reorder", 0)}% delay ${arg("delay", 0)}ms)`);
  });
}
