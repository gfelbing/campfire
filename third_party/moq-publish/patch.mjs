// Re-apply the campfire publish patch to the installed @moq/publish bundle.
// Idempotent: a fresh `npm ci` restores the stock bundle, and the client's
// `postinstall` script runs this file to patch it again.
//
// Why: the stock video encoder writes `stalled: <detector flag>()` into its
// catalog on every detector observation (up to 50/s while the OpenH264
// encode queue flaps under headless/CPU load). In moq-lite a catalog change
// re-announces the hang, the relay re-routes, and every subscriber flips to
// a new track identity - each generation rebuilding its VideoEncoder
// (OpenH264 reinit storm). The campfire client does not read the `stalled`
// catalog field at all, so pin it to false: the detector keeps running
// internally, but the catalog content is stable, so no re-announce churn.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function die(msg) {
  console.error(`moq-publish patch: ${msg}`);
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const target = join(
  here,
  "..",
  "..",
  "client",
  "node_modules",
  "@moq/publish",
  "encoder-rLv2ovr2.js",
);

const STOCK_STALLED = "stalled: this.#l.flag()";
const PATCHED_STALLED = "stalled: !1 // [campfire publish patch]";
// [campfire latency] the capture AudioContext: "interactive" is 10-20 ms of
// output-buffer latency on most setups; 0 asks for the minimum
// (docs/dev/latency-optimization.md §7 finding 1).
const STOCK_HINT = 'latencyHint: "interactive"';
const PATCHED_HINT = "latencyHint: 0 /* [campfire latency] minimum output buffer */";
// [campfire publish patch] The media-estimate module (jitter/delay of the
// encoded frames, shared by the audio and video encoders) writes its
// estimate into the catalog on ANY monotonic bump — one late frame during
// a CPU spike bumps it, the catalog change re-announces the hang, the SFU
// re-routes it, and every subscriber's encoder (and our own) rebuilds:
// the OpenH264 reinit storm. Rate-limit the writes to 1/s and require the
// estimate to grow by >= 25% before touching the catalog
// (docs/dev/latency-optimization.md §9.2.2).
const STOCK_FLUSH =
	"flush(e, t, n = performance.now() * 1e3) {\n\t\tlet r = n - e, i = t.observe(r, n), a = this.#e.observe(r, n), o = Math.ceil((r - a) / 1e3), s = Math.ceil((a - i) / 1e3);\n\t\treturn o <= this.#t && s <= this.#n ? !1 : (this.#t = Math.max(this.#t, o), this.#n = Math.max(this.#n, s), !0);\n\t}";
const PATCHED_FLUSH =
	"flush(e, t, n = performance.now() * 1e3) {\n\t\t// [campfire publish patch] Rate-limited + hysteretic estimate writes:\n\t\t// see the class comment. `this.#r` = last accepted write (µs).\n\t\tlet r = n - e, i = t.observe(r, n), a = this.#e.observe(r, n), o = Math.ceil((r - a) / 1e3), s = Math.ceil((a - i) / 1e3);\n\t\tif (o <= this.#t && s <= this.#n) return !1;\n\t\tif (n - this.#r < 1e6) return !1;\n\t\tif (o < this.#t * 1.25 && s < this.#n * 1.25) return !1;\n\t\tthis.#t = Math.max(this.#t, o), this.#n = Math.max(this.#n, s), this.#r = n;\n\t\treturn !0;\n\t}";
const STOCK_FIELDS = "#e = new ae();\n\t#t = 0;\n\t#n = 0;";
// The comment sits BETWEEN the stock fields so this patched text does not
// contain the stock text as a substring — otherwise the mixed-state check
// below would fire on a re-run (the fields entry would never be idempotent).
const PATCHED_FIELDS =
	"#e = new ae();\n\t#t = 0; // [campfire publish patch] last accepted estimate write, µs\n\t#n = 0;\n\t#r = 0;";

// [campfire publish patch] Capture-output clear on a source swap.
//
// Both captures (video/display, audio/format) clear their output signal when
// the source effect re-runs — which fires on EVERY device switch, since the
// source signal changes. In between the old graph's teardown and the new
// graph's first frame (tens of ms; for audio the AudioContext rebuild), the
// encoder's config resolves to undefined and the catalog DROPS the rendition.
// A rendition dropping out of the catalog re-registers the broadcast's track
// set: the net track producer closes, the SFU aborts the publisher's streams
// ("publish error: … aborted by the remote server"), the broadcast
// re-announces, the SFU re-routes, and every receiver's v/a subscriptions
// abort and re-subscribe mid-call. That churn recovers in headless tests and
// wedges calls on real hardware (the camera-switch bug).
//
// Fix: clear the output only when the source was actually REMOVED (undefined),
// not when it was swapped. A swapped-in source re-sets the same output values
// from its first frame, so a device switch becomes invisible to the catalog
// (with campfire's fixed-geometry scaler and pinned audio format — see
// client/src/call/moq.ts — the values are deep-equal, so no catalog writes
// fire at all). Safari-interruption rebuilds (graph re-arms on `loaded`/
// `running` flips with the source unchanged) still clear: the source is
// unchanged there, so `peek()` is truthy and the clear proceeds as before.
const STOCK_DISPLAY_CLEAR =
  "t.cleanup(() => {\n\t\t\tthis.#e.display.set(void 0);\n\t\t})";
const PATCHED_DISPLAY_CLEAR =
  "t.cleanup(() => {\n\t\t\t// [campfire publish patch] only clear when the source was removed\n\t\t\tif (!this.in.source.peek()) this.#e.display.set(void 0);\n\t\t})";
const STOCK_FORMAT_CLEAR = "e.cleanup(() => this.#e.format.set(void 0))";
const PATCHED_FORMAT_CLEAR =
  "e.cleanup(() => {\n\t\t\t// [campfire publish patch] only clear when the source was removed\n\t\t\tif (!this.in.source.peek()) this.#e.format.set(void 0);\n\t\t})";

// [campfire audio patch] The track-path capture pump drops input quanta
// whenever the downstream (frame assembly + encode, both on the main
// thread) backpressures the stream — the `(r.desiredSize ?? 0) > 0` guard
// silently discards them after the 32-quantum (~85 ms) queue fills. A
// dropped quantum is a hole in the sample timeline: the chunker's
// discontinuity check resyncs its origin (discarding the in-flight frame)
// and the encoder's next-timestamp check (`i !== f`) fires, so every drop
// burst ends in an Opus `reset()` + `configure()` — an audible crackle
// burst for every receiver — and the late burst then stalls the
// receiver's ring (the "hiccup"). Video encode bursts (OpenH264 runs on
// the same main thread) are the typical trigger. Fix: hold quanta in a
// pending list while backpressured and drain on pull — samples are never
// lost, they arrive late instead, which is exactly what the receiver's
// 4x jitter ring + catch-up drain exist to absorb. The 30 s cap (11250
// quanta at 48 kHz / 128-sample quanta) bounds memory on a pathological
// stall: beyond it the timeline is already broken (the receiver
// re-anchors), so drop the oldest — stock behavior in that case.
const STOCK_PUMP =
	"#l(e, t, n) {\n\t\treturn new ReadableStream({ start: (r) => {\n\t\t\tn.event(e.port, \"message\", (e) => {\n\t\t\t\tlet n = e.data, i = n.channels.length;\n\t\t\t\ti && (this.#e.format.peek()?.channelCount !== i && this.#e.format.set({\n\t\t\t\t\tsampleRate: t,\n\t\t\t\t\tchannelCount: i\n\t\t\t\t}), (r.desiredSize ?? 0) > 0 && r.enqueue(n));\n\t\t\t}), e.port.start();\n\t\t} }, { highWaterMark: C });\n\t}";
const PATCHED_PUMP =
	"#l(e, t, n) {\n\t\t// [campfire audio] Non-dropping pump: hold quanta while the\n\t\t// downstream backpressures (see patch note). Drained on pull.\n\t\tlet cfq = [], cfdrain = null;\n\t\treturn new ReadableStream({\n\t\t\tstart: (r) => {\n\t\t\t\tcfdrain = () => {\n\t\t\t\t\twhile (cfq.length && (r.desiredSize ?? 0) > 0) r.enqueue(cfq.shift());\n\t\t\t\t};\n\t\t\t\tn.event(e.port, \"message\", (e) => {\n\t\t\t\t\tlet n = e.data, i = n.channels.length;\n\t\t\t\t\ti && (this.#e.format.peek()?.channelCount !== i && this.#e.format.set({\n\t\t\t\t\t\tsampleRate: t,\n\t\t\t\t\t\tchannelCount: i\n\t\t\t\t\t}), cfq.push(n), cfq.length > 11250 && cfq.splice(0, cfq.length - 11250), cfdrain());\n\t\t\t\t}), e.port.start();\n\t\t\t},\n\t\t\tpull: () => cfdrain?.()\n\t\t}, { highWaterMark: C });\n\t}";

// (name, stock, patched, expected stock sites).
const R = [
  ["stalled catalog pin", STOCK_STALLED, PATCHED_STALLED, 2],
  ["capture latencyHint", STOCK_HINT, PATCHED_HINT, 1],
  ["estimate flush rate-limit", STOCK_FLUSH, PATCHED_FLUSH, 1],
  ["estimate fields", STOCK_FIELDS, PATCHED_FIELDS, 1],
  ["display clear on source swap", STOCK_DISPLAY_CLEAR, PATCHED_DISPLAY_CLEAR, 1],
  ["format clear on source swap", STOCK_FORMAT_CLEAR, PATCHED_FORMAT_CLEAR, 1],
  ["capture pump non-dropping", STOCK_PUMP, PATCHED_PUMP, 1],
];

let file = readFileSync(target, "utf8");
let applied = 0;
let already = 0;
for (const [name, stock, patched, expected] of R) {
  const haveStock = file.split(stock).length - 1;
  const havePatched = file.split(patched).length - 1;
  if (havePatched > 0 && haveStock > 0) die(`${name}: mixed state (${havePatched} patched, ${haveStock} stock)`);
  if (haveStock === 0) {
    if (havePatched !== expected) die(`${name}: ${havePatched} patched sites, expected ${expected}`);
    already += havePatched;
    continue;
  }
  if (haveStock !== expected) die(`${name}: expected ${expected} stock occurrences, found ${haveStock}`);
  file = file.split(stock).join(patched);
  applied += expected;
}
writeFileSync(target, file);
console.log(`@moq/publish patch: ${applied} applied, ${already} already present`);
