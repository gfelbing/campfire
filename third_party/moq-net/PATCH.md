# Vendored moq-net 0.3.24, patched

This is a copy of the [`moq-net`](https://github.com/moq-dev/moq) crate,
version 0.3.24 (2026-11-23), vendored so the SFU can depend on a local patch
via `[patch.crates-io]` in the workspace root `Cargo.toml`. It is not a
workspace member: it is built as an ordinary dependency, only its source lives
in this repository.

## The patch

`src/lite/publisher.rs`, `AnnounceRun::init`, the `Lite01 | Lite02` branch:

the initial `ANNOUNCE_INIT` burst is now registered in `AnnounceRun.live`, the
map of routes the peer currently holds.

Without it, the burst never enters `live`, so:

- a later retraction of a burst route is silently dropped (`retract` finds
  nothing to end), and
- a re-announce of the same route sends a second `Active` with no preceding
  `Ended`, which the `@moq/net` subscriber treats as a protocol violation and
  closes the session (close code 15, reason `duplicate announce for <path>`).

That is what killed the second participant's session whenever a first
participant's tab reloaded and re-announced the same hang path. The 0.3.24
release still omits the initial routes from `live`, so the patch remains
necessary.

A second, cosmetic change: `src/model/frame.rs` uses the renamed
`AtomicUsize::try_update` (the 0.3.24 source calls the deprecated alias
`fetch_update`, which current Rust warns about).

See the end of this file for the campfire `serving_max_age` deviation.

## Keeping it in sync

Re-vendor when the workspace bumps `moq-net`: download the new crate
(`cargo download` or the crates.io API), replace `src/` and `Cargo.toml`, and
re-apply the patch above (or drop it if the new version already carries it).
Check `CHANGELOG.md` of the new version for other fixes while you are there.

## Campfire deviation: serving_max_age for pre-06 wires

Upstream (0.3.24, `src/lite/publisher.rs`): for Lite01/02 — which cannot
carry a subscriber max-age on the wire — `serving_max_age` returns
`MAX_SAFE_AGE_MS` (unbounded), so nothing is ever skipped under legacy
peers. Campfire serves only its own lite-02 clients, and for live calls
that budget is actively harmful: the publisher's held batches arrive
after the live edge (newest-first serving), the subscriber-side skip is
the only protection, and the startup delay spikes with it
(docs/dev/latency-optimization.md §10.3).

The deviation honors `requested` for every wire (both match arms return
it). For a decoded Lite01/02 SUBSCRIBE that is ZERO — i.e. hold legacy
peers to the live edge, skipping non-latest groups older than nothing.
The catalog track is single-group-per-update and the fetch/replay paths
are unaffected (they carry explicit bounds). Re-vendor on a bump and
re-apply or drop if upstream changes the semantics.

With both arms identical the upstream fallback constant
`MAX_SAFE_AGE_MS` became dead code; it is removed (its doc comment
lives on in the rewritten `serving_max_age` doc).

## Freshness (2026-12-08)

0.3.24 remains the newest release of the 0.3.x line, and it includes
none of the patches above, so the fork stands as vendored. The 0.22.x
line (0.22.0 2026-12-06, 0.22.1 2026-12-08) is the breaking redesign
of the lite wire (lite-03…07; the crate moved from `crates/moq-net`
to `rs/moq-net` in the repo restructure) and carries none of the
patches: the 0.22.1 changelog still has no ANNOUNCE_INIT/`live`
entry, and its `Server` is a builder driven by the new kio-based
`driver::Transport` (the `web-transport-trait` accept that
`moq/h3wt.rs` bridges to is gone; features now opt in via `async`),
so re-vendoring means rewriting the SFU's transport layer — a
separate project, not a fork update. Re-check the 0.3.x release line
before the next bump.
