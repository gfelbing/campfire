/**
 * N-way MoQ scale e2e (P1.6, docs/dev/improvement-plan.md).
 *
 * `--n` tabs (default 10 = the call cap) join one fresh room and form a
 * single bubble call on the spawn tile, then the call is held for
 * `--hold-ms` (default 20 s) while the suite asserts the 10-way invariants:
 *
 *   1. cap enforcement — the call holds exactly min(n, cap) participants
 *      (client roster + the server's `campfire_call_participants` gauge;
 *      for n > cap the bystanders are the ones without the 🎧 badge);
 *   2. delay floor ≤ 240 ms — the adaptive audio target
 *      (`audioDelayTarget`) never exceeds `AUD_DELAY_MAX_MS` (downlink.ts);
 *   3. re-anchors per downlink: ≤ 1 at `full` liveness (a healthy
 *      machine); at `audio` (a saturated local probe deschedules the
 *      audio clock and, occasionally, drops a tab's QUIC session — the
 *      30 s reconnect window then re-publishes and subscribers re-anchor,
 *      by design) churn is reported and only a runaway (> 20 on one
 *      downlink) fails;
 *   4. no downlink status/frame regressions (at `audio`, a dead interval
 *      under 5 s that recovers is churn, not a regression; every downlink
 *      must be live at the end of the hold); publish stream aborts: 0 at
 *      `full`, at `audio` at most one transient churn per tab.
 *
 * The media-quality steps of moq.js (device switches, fidelity, loss) are
 * deliberately NOT scaled here: they are pairwise by construction, and
 * what 10-way adds is fan-out load — this script measures that.
 *
 * Needs a server serving the e2e client (`just e2e-build`, C14) and one
 * time `npm i` in tools/e2e.
 *
 * The default is n=3 (fast, full video+audio liveness — a quiet machine);
 * `just moq10` is the local 10-way scale probe (10 tabs × (1 encode + 9
 * software decodes), the probe video scaling down to 160×120 so a dev box
 * can sustain the decodes — a saturated machine gets `--liveness audio`
 * because live playback drops every video frame once the tab is
 * permanently behind the live edge, subscription health included).
 * Like moq.js this is a local gate (`just ci` does not run it); on a
 * degraded box even the canonical 2-tab moq.js goes red, so a red run
 * here is not by itself a product signal.
 *
 *   node tools/e2e/moqn.js --url https://localhost:8443 [--n 3] [--cap 10]
 *       [--hold-ms 20000] [--browser chromium]
 */
const fs = require("fs");
const crypto = require("crypto");
const os = require("os");
const path = require("path");
const puppeteer = require("puppeteer-core");

// --- args -------------------------------------------------------------------

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const URL_BASE = arg("url", "https://localhost:8443");
const N = Number(arg("n", "3"));
const CAP = Number(arg("cap", "10"));
const HOLD_MS = Number(arg("hold-ms", "20000"));
/** Liveness tier (step 4): `full` (default; CI, n ≤ 5) requires each
 *  downlink to present video AND deliver audio; `audio` (the `just moq10`
 *  scale probe) gates on audio delivery only — a saturated machine falls
 *  permanently behind the live edge, and live playback then drops every
 *  video frame by design (the moq.js two-tab note) even though the video
 *  subscription is active. Video frames are reported either way. */
const LIVENESS = arg("liveness", "full");
const BROWSER = arg("browser", "brave");
const urlBase = URL_BASE.replace(/\/$/, "");
const hostport = new URL(urlBase).host;
const IN_CALL = Math.min(N, CAP);

const DEV_CERT = "certs/cert.pem";
function devCertSpki() {
  if (!fs.existsSync(DEV_CERT)) return null;
  const der = Buffer.from(
    fs.readFileSync(DEV_CERT).toString("utf8").replace(/---[^-]+---/g, "").replace(/\s/g, ""),
    "base64",
  );
  return crypto.createHash("sha256").update(der).digest("base64");
}

// The adaptive delay's ceiling (downlink.ts AUD_DELAY_MAX_MS): the
// assertion gate, mirrored here so the constant lives next to the test.
const DELAY_TARGET_MAX_MS = 240;
const REANCHORS_MAX = 1; // full liveness: a healthy machine stays at zero
const REANCHORS_RUNAWAY = 20; // audio tier: starvation churn is reported, runaway fails

/** Synthesize a static 2-frame 320×240 I420 y4m for the fake *video*
 *  device (`--use-file-for-fake-video-capture`): Chromium's generated
 *  fake device renders animated content in the browser process — at N
 *  tabs it would burn N× the cores. Copied from moq.js. */
function generateTestY4m() {
  const W = 320;
  const H = 240;
  const frame = Buffer.alloc(W * H * 1.5, 128);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      frame[y * W + x] = (x + y) % 256;
    }
  }
  const header = `YUV4MPEG2 W${W} H${H} F30:1 Ip A1:1 C420jpeg\n`;
  const y4m = Buffer.concat([
    Buffer.from(header),
    Buffer.from("FRAME\n"),
    frame,
    Buffer.from("FRAME\n"),
    frame,
  ]);
  const y4mPath = path.join(os.tmpdir(), `campfire-e2e-video-${Date.now().toString(36)}.y4m`);
  fs.writeFileSync(y4mPath, y4m);
  return y4mPath;
}

async function waitUntil(fn, what, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  let last;
  let lastErr;
  while (Date.now() < end) {
    try {
      last = await fn();
      lastErr = null;
      if (last) return last;
    } catch (err) {
      // page navigating / not ready yet
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(
    `timeout waiting for ${what} (last: ${JSON.stringify(last)}${lastErr ? `, error: ${lastErr.message}` : ""})`,
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The uplink debug hook (`window.__campfire_moq`). */
const moqHook = (page) => page.evaluate(() => window.__campfire_moq);
/** All downlink views (`window.__campfire_moq_down`): id → hook. */
const downHook = (page) => page.evaluate(() => window.__campfire_moq_down ?? null);
const presenceNames = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll(".presence-name")].map((e) => e.textContent),
  );
/** Which presence entries carry the 🎧 call badge. */
const badgeFlags = (page) =>
  page.evaluate(() => {
    const out = [];
    for (const li of document.querySelectorAll(".presence-list li")) {
      out.push({
        name: li.querySelector(".presence-name")?.textContent ?? "",
        call: !!li.querySelector(".presence-call"),
      });
    }
    return out;
  });

/** One gauge value from the server's /metrics, fetched through a tab
 *  (the server serves content over QUIC only: a Node-side fetch would
 *  get the TCP Alt-Svc retry page). `room` is the label value (the map
 *  name) or null for a label-less (global) series. */
async function metricValue(page, name, room) {
  const text = await page.evaluate(
    ([n, r]) =>
      fetch("/metrics", { cache: "no-store" }).then((res) => res.text()),
    [name, room],
  );
  const line = text
    .split("\n")
    .find((l) =>
      room === null
        ? l.startsWith(name) && !l.includes("room=")
        : l.startsWith(`${name}{`) && l.includes(`room="${room}"`),
    );
  return line ? Number(line.split(/\s+/).pop()) : null;
}

/** The map name from a settled client URL: `/play/<map>/?room=…`. The
 *  MoQ call paths and the metrics room label are keyed by the MAP, not
 *  the `?room=` param (both fall back to the server's first map). */
const mapFromUrl = (u) => new URL(u).pathname.split("/").filter(Boolean)[1] ?? null;

(async () => {
  const video = generateTestY4m();
  const browser = await puppeteer.launch({
    executablePath: BROWSER,
    headless: true,
    dumpio: true,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      // docs/dev/testing.md: fake media, no permission prompts.
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      // Static fake camera (see generateTestY4m); the fake mic plays its
      // built-in tone — no fidelity assertion here, only transport health.
      `--use-file-for-fake-video-capture=${video}`,
      "--ignore-certificate-errors",
      ...(devCertSpki() ? [`--ignore-certificate-errors-spki-list=${devCertSpki()}`] : []),
      // WebAudio: the audio encoder pumps through an AudioContext, which
      // browsers suspend until a user gesture — headless has none.
      "--autoplay-policy=no-user-gesture-required",
      `--origin-to-force-quic-on=${hostport}`,
      "--enable-features=WebTransportAllowThreaded",
    ],
  });

  let failed = false;
  let inHold = false;
  const pages = [];
  const pageErrors = [];
  const holdPublishErrors = [];
  // (pageIdx, participantId) → worst observation during the hold.
  const perDown = new Map();
  let maxTarget = 0;
  let maxDelay = 0;

  console.log(
    `0. launching ${N} tabs (cap ${CAP}, hold ${HOLD_MS} ms, url ${urlBase})…`,
  );
  for (let i = 0; i < N; i++) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    // Small viewports: software-WebGL fill rate scales with the viewport
    // (moq.js). N tabs × a large map would starve the transport.
    await page.setViewport({ width: 320, height: 240 });
    page.on("pageerror", (e) => {
      pageErrors.push(`[P${i}] ${e.message}`);
      console.error(`P${i} error:`, e.message);
    });
    page.on("crash", () => console.error(`P${i} CRASHED (renderer gone)`));
    page.on("close", () => console.error(`P${i} CLOSED (crash or navigation)`));
    page.on("console", (msg) => {
      const text = msg.text();
      if (/\bpublish error\b/i.test(text)) {
        if (inHold) holdPublishErrors.push(`[P${i}] ${text}`);
        else console.log(`P${i}: ${text}`);
      }
    });
    page.evaluateOnNewDocument((px) => {
      // Headless transport lag (moq.js): the 200 ms floor keeps the
      // fixed-delay playback honest in this environment; the adaptive
      // raise (≤ 240 ms ceiling) is exactly what assertion 2 watches.
      window.__campfire_audio_ms = 200;
      // The N-way probe only needs liveness + fan-out load, not fidelity
      // (that is moq.js's pairwise job). Per-tab decode cost is the
      // governor: a dev box cannot sustain N tabs each software-decoding
      // N-1 320×240 streams, so the probe video scales down with N.
      window.__campfire_video_maxpx = px;
    }, N > 5 ? 160 * 120 : 320 * 240);
    pages.push(page);
  }

  try {
    const STAMP = Date.now().toString(36).slice(-5);
    const ROOM = `moqn-${STAMP}`;
    const names = pages.map((_, i) => `moqn${i}${STAMP}`);

    console.log(`1. joining ${N} tabs to room ${ROOM}…`);
    // name AND color in the URL: boot's full-identity pair skips the setup
    // screen (moq.js does the same with ?color=). A name-only URL opens the
    // full-page "pick a name" layer instead, which never auto-joins.
    const COLORS = ["#e05f38", "#388ee0", "#43a047", "#f9a825", "#8e24aa"];
    for (let i = 0; i < N; i++) {
      await pages[i].goto(
        `${urlBase}/?room=${ROOM}&name=${names[i]}&color=${encodeURIComponent(COLORS[i % COLORS.length])}`,
        { waitUntil: "domcontentloaded" },
      );
    }

    console.log("2. presence settled (every tab sees all N)…");
    for (let i = 0; i < N; i++) {
      let lastNames = [];
      try {
        await waitUntil(
          async () => {
            const got = await presenceNames(pages[i]);
            lastNames = got;
            return got.length === N && names.every((n) => got.some((g) => g.includes(n)));
          },
          `P${i} sees all ${N}`,
          120_000,
        );
      } catch (e) {
        throw new Error(`${e.message} — P${i} sees: ${JSON.stringify(lastNames)}`);
      }
    }

    console.log(`3. bubble call: ${IN_CALL} tabs in the call…`);
    // The badge (room-wide call state) comes first: it determines which
    // tabs are in the call — bystanders (n > cap) never open a MoQ
    // session, so their "session live" cannot be awaited.
    let lastBadges = [];
    const badges = await waitUntil(
      async () => {
        const b = await badgeFlags(pages[0]);
        lastBadges = b;
        const inCall = b.filter((e) => e.call).length;
        return inCall === IN_CALL ? b : undefined;
      },
      `P0 shows ${IN_CALL} badged (in-call) users`,
      60_000,
    ).catch((e) => {
      throw new Error(
        `${e.message} — P0 sees: ${JSON.stringify(lastBadges.map((b) => `${b.name}${b.call ? "🎧" : ""}`))}`,
      );
    });
    const badgedNames = badges.filter((b) => b.call).map((b) => b.name);
    const inCallIdx = names
      .map((n, i) => ({ n, i }))
      .filter(({ n }) => badgedNames.some((b) => b.includes(n)))
      .map(({ i }) => i);
    console.log(
      `   in-call tabs: ${inCallIdx.join(", ")}; bystanders: ${
        N - inCallIdx.length
      }`,
    );
    // Every in-call tab's uplink session goes live.
    for (const i of inCallIdx) {
      const h = await waitUntil(
        async () => {
          const x = await moqHook(pages[i]);
          return x && x.state === "live" ? x : undefined;
        },
        `P${i}'s MoQ session live`,
        90_000,
      );
      console.log(`   P${i}: ${h.name}`);
    }

    // Cap enforcement, server side (P1.4 gauges): the per-room user
    // count (label = the MAP name, not the ?room= param — see mapFromUrl)
    // must be exactly N; the global call-seat total must cover IN_CALL.
    // (On a shared dev server other calls add to the total, so only ≥ is
    // asserted there; a dedicated test server shows the exact value.)
    const MAP = mapFromUrl(pages[0].url());
    const usersGauge = await waitUntil(
      () => (MAP ? metricValue(pages[0], "campfire_users_by_room", MAP) : null),
      `server campfire_users_by_room gauge for ${MAP}`,
      15_000,
    );
    if (usersGauge !== N) {
      throw new Error(`cap: users_by_room(${MAP}) = ${usersGauge} != ${N}`);
    }
    const seats = await metricValue(pages[0], "campfire_call_participants", null);
    if (seats === null || seats < IN_CALL) {
      throw new Error(`cap: call_participants ${seats} < in-call ${IN_CALL}`);
    }
    console.log(`   server gauges: ${usersGauge} users in ${MAP}, ${seats} call seats (expected ≥ ${IN_CALL}) ok`);

    console.log("4. all downlinks live with video + audio…");
    for (const i of inCallIdx) {
      let lastIds = [];
      await waitUntil(
        async () => {
          const d = await downHook(pages[i]);
          lastIds = d ? Object.entries(d).map(([id, v]) => `${id}:${v.status}/${v.frames}f`) : [];
          const ids = d ? Object.keys(d) : [];
          return (
            ids.length === IN_CALL - 1 &&
            ids.every((id) =>
              d[id].status === "live" &&
              d[id].audioBytes > 0 &&
              (LIVENESS === "audio" || d[id].frames > 0),
            )
          );
        },
        `P${i} sees ${IN_CALL - 1} live downlinks`,
        180_000,
      ).catch((e) => {
        throw new Error(`${e.message} — P${i}: ${JSON.stringify(lastIds)}`);
      });
      console.log(`   P${i}: ${IN_CALL - 1} live`);
    }

    console.log(`5. holding the call ${HOLD_MS / 1000} s (1 Hz sampling)…`);
    inHold = true;
    const strict = LIVENESS === "full";
    let churn = 0; // counter resets while the downlink stayed live (re-publish)
    const holdEnd = Date.now() + HOLD_MS;
    while (Date.now() < holdEnd) {
      await sleep(1000);
      for (const i of inCallIdx) {
        const d = await downHook(pages[i]);
        if (!d) continue;
        for (const [id, v] of Object.entries(d)) {
          const key = `${i}:${id}`;
          const s = perDown.get(key) ?? { live: false, dead: 0, counted: false, frames: 0, audio: 0, regressions: 0 };
          const isLive = v.status === "live";
          if (strict) {
            if (s.live && !isLive) s.regressions++;
            if (v.frames < s.frames - 1 || v.audioBytes < s.audio - 1) s.regressions++;
          } else {
            // Saturated tier: a transient dead interval followed by a live
            // downlink with reset counters is churn recovery (the
            // publisher's stream was re-announced); 5 or more dead
            // samples in a row is a real regression (the final liveness
            // check catches anything that never recovers).
            if (isLive) {
              s.dead = 0;
              s.counted = false;
              if (v.frames < s.frames - 1 || v.audioBytes < s.audio - 1) {
                churn++;
                s.frames = v.frames;
                s.audio = v.audioBytes;
              }
            } else if (s.live) {
              s.dead++;
              if (s.dead >= 5 && !s.counted) {
                s.regressions++;
                s.counted = true;
              }
            }
          }
          s.live = isLive || s.live;
          s.frames = Math.max(s.frames, v.frames);
          s.audio = Math.max(s.audio, v.audioBytes);
          perDown.set(key, s);
          maxTarget = Math.max(maxTarget, v.audioDelayTarget ?? 0);
          maxDelay = Math.max(maxDelay, v.delay ?? 0);
        }
      }
    }
    inHold = false;

    console.log("6. final assertions…");
    // Recovery is allowed to finish after the hold ends (the 30 s
    // reconnect window can still be running): wait until every downlink
    // is live before asserting anything else.
    await waitUntil(
      async () => {
        for (const i of inCallIdx) {
          const d = await downHook(pages[i]);
          if (!d) return false;
          if (Object.values(d).some((v) => v.status !== "live")) return false;
        }
        return true;
      },
      "every downlink live again",
      60_000,
    );
    if (maxTarget > DELAY_TARGET_MAX_MS) {
      throw new Error(
        `delay floor exceeded: audioDelayTarget peaked at ${maxTarget} ms > ${DELAY_TARGET_MAX_MS}`,
      );
    }
    let reanchors = 0;
    let underruns = 0;
    let gaps = 0;
    let regressions = 0;
    let videoFrames = 0;
    for (const i of inCallIdx) {
      const d = await downHook(pages[i]);
      for (const [id, v] of Object.entries(d ?? {})) {
        if (v.status !== "live") {
          throw new Error(
            `P${i} ← ${id} not live at the end of the hold (status: ${v.status}) — recovery failed`,
          );
        }
        reanchors += v.reanchors ?? 0;
        underruns += v.underruns ?? 0;
        gaps += v.gaps ?? 0;
        videoFrames += v.frames ?? 0;
        regressions += perDown.get(`${i}:${id}`)?.regressions ?? 0;
        if ((v.reanchors ?? 0) > (strict ? REANCHORS_MAX : REANCHORS_RUNAWAY)) {
          throw new Error(
            `P${i} ← ${id}: ${v.reanchors} re-anchors > ` +
              `${strict ? REANCHORS_MAX : REANCHORS_RUNAWAY}`,
          );
        }
      }
    }
    if (regressions > 0) {
      throw new Error(`${regressions} downlink status/frame regressions during the hold`);
    }
    // At `full` any abort fails; at `audio` one transient session churn
    // per tab is tolerated (recovery re-verified by step 4's liveness).
    const maxAborts = strict ? 0 : N;
    if (holdPublishErrors.length > maxAborts) {
      throw new Error(
        `publish streams aborted during the hold (${holdPublishErrors.length} > ${maxAborts}):\n  ` +
          holdPublishErrors.join("\n  "),
      );
    }
    if (pageErrors.length > 0) {
      throw new Error(`page errors:\n  ${pageErrors.join("\n  ")}`);
    }
    console.log(
      `   delay target max ${maxTarget} ms (≤ ${DELAY_TARGET_MAX_MS}), playout delay max ${maxDelay} ms, ` +
        `re-anchors ${reanchors}, underruns ${underruns}, gaps ${gaps}, churn ${churn}, regressions 0, publish aborts ${holdPublishErrors.length}, ` +
        `video frames presented ${videoFrames} (liveness: ${LIVENESS})`,
    );
    console.log(`MOQ N-WAY PASS (n=${N}, cap=${CAP}, in-call=${IN_CALL}, hold=${HOLD_MS} ms)`);
  } catch (e) {
    failed = true;
    console.error(e.stack ?? String(e));
    if (pageErrors.length) console.error(`page errors:\n  ${pageErrors.join("\n  ")}`);
    if (holdPublishErrors.length) {
      console.error(`publish aborts during hold:\n  ${holdPublishErrors.join("\n  ")}`);
    }
  } finally {
    for (const p of pages) {
      try {
        await p.close();
      } catch {
        // already gone
      }
    }
    await browser.close();
  }

  if (failed) process.exit(1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
