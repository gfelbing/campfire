# Campfire task runner. Run `just` for help, `just <task>` to run a task.
set positional-arguments

default: help

help:
	@just --list

fmt:
	cargo fmt --all

lint:
	cargo clippy --workspace --all-targets -- -D warnings

test:
	cargo test --workspace

check: fmt lint test
	@echo "all checks passed"

# --- CI gates (the GitHub workflows run exactly one of these each) -----------

# The format gate: checks instead of writing (a plain `cargo fmt` would
# modify files and never fail).
fmt-check:
	cargo fmt --all --check

# The full gate: the client builds first (the server embeds client/dist at
# compile time), then the client checks and the Rust checks.
ci:
	cd client && npm ci
	cd client && npm run lint
	cd client && npm run test
	cd client && npm run build
	cargo fmt --all --check
	cargo clippy --workspace --all-targets -- -D warnings
	cargo test --workspace

# Headless e2e gate: build the client with its e2e debug hooks (C14) and
# the release server that embeds it, mint dev certs, start the server and
# run the browser suite against it. Installs a Chrome when the runner has
# none (the dev loop uses Brave; here the first Chrome/Chromium wins).
ci-e2e: certs
	#!/usr/bin/env bash
	set -euxo pipefail
	BROWSER="$(command -v google-chrome-stable \
	  || command -v google-chrome \
	  || command -v chromium \
	  || command -v chromium-browser || true)"
	if [ -z "$BROWSER" ]; then
	  curl -sSLo /tmp/chrome.deb \
	    https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
	  sudo apt-get install -y /tmp/chrome.deb
	  BROWSER="$(command -v google-chrome-stable)"
	fi
	npm --prefix client ci
	npm --prefix client run build:e2e
	cargo build --release -p campfire-server
	npm --prefix tools/e2e ci
	./target/release/campfire --listen "[::]:8443" \
	  --cert certs/cert.pem --key certs/key.pem > server.log 2>&1 &
	SERVER_PID=$!
	trap 'kill "$SERVER_PID" 2>/dev/null' EXIT
	sleep 0.2
	if ! kill -0 "$SERVER_PID" 2>/dev/null; then
	  echo "the e2e server did not start (is something else on 8443? e.g. just dev):"
	  cat server.log
	  exit 1
	fi
	for i in $(seq 1 30); do
	  if curl -sk -o /dev/null https://localhost:8443/healthz; then break; fi
	  if [ "$i" -eq 30 ]; then
	    echo "server did not come up:"
	    cat server.log
	    exit 1
	  fi
	  sleep 1
	done
	node tools/e2e/e2e.js --browser "$BROWSER"

# --- web client (Phase 4) ---------------------------------------------------

# Install client deps + build into client/dist (embedded into the binary).
client-build:
	cd client && npm ci
	cd client && npm run build

# Dev loop (docs/arch/client.md): vite rebuilds the client on change; the server serves
# client/dist from disk via --static-dir, so the server does not recompile.
# Ctrl-C stops both.
dev *args: certs
	sh -c 'cd client && npx vite build --watch & \
	  vite_pid=$!; trap "kill $vite_pid" EXIT; \
	  cargo run -p campfire-server -- \
	    --listen "[::]:8443" --cert certs/cert.pem --key certs/key.pem \
	    --static-dir client/dist {{args}}'

build: client-build
	cargo build --workspace --release

# Docker image build. Dockerfile uses cache mounts (cargo registry/target,
# npm download cache), so repeat builds only recompile what changed.
# Same target as the CI push (docker.yml, ghcr.io). Extra args pass through:
# just docker -- -t campfire-test
docker *args:
	podman build -t ghcr.io/gfelbing/campfire:latest "$@" .

# Dev certs: a local CA plus a localhost server cert signed by it.
#
# The CA must be trusted by the browser (`just trust`) so the TCP bootstrap
# page loads without an interstitial. Note this alone does NOT unlock HTTP/3:
# Chromium never trusts user-installed CAs for QUIC (built-in roots only),
# so `just brave` pins the cert's SPKI for the dev loop. Production uses a
# publicly-trusted certificate (docs/ops/README.md), which needs neither.
# Everything here is @-silenced on purpose: `just spki` captures stdout, so
# any noise here would corrupt the base64 it substitutes into brave's flag.
certs:
	@mkdir -p certs
	@test -f certs/ca.pem -a -f certs/ca-key.pem || \
	  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
	    -sha256 -days 3650 -nodes -keyout certs/ca-key.pem -out certs/ca.pem \
	    -subj "/CN=campfire-dev-ca" \
	    -addext "basicConstraints=critical,CA:TRUE" \
	    -addext "keyUsage=critical,keyCertSign,cRLSign"
	@if [ ! -f certs/cert.pem -o ! -f certs/key.pem ]; then \
	  openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
	    -sha256 -nodes -keyout certs/key.pem -out certs/req.csr \
	    -subj "/CN=localhost" && \
	  printf "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n" > certs/san.ext && \
	  openssl x509 -req -in certs/req.csr -CA certs/ca.pem \
	    -CAkey certs/ca-key.pem -CAcreateserial -days 3650 -sha256 \
	    -extfile certs/san.ext -out certs/cert.pem; fi

# The cert's SPKI sha-256 (base64) — what --ignore-certificate-errors-spki-list wants.
spki: certs
	@openssl x509 -pubkey -noout -in certs/cert.pem \
	  | openssl pkey -pubin -outform der \
	  | openssl dgst -sha256 -binary | openssl enc -base64

# Launch Brave speaking HTTP/3 to the server. Chromium trusts only its
# built-in roots for QUIC — a user-installed CA (just trust) is accepted for
# TCP but always fails the QUIC handshake with CERTIFICATE_VERIFY_FAILED —
# so the dev cert is pinned by SPKI instead. Quit Brave fully first: flags
# are ignored if an instance is already running. The port defaults to the
# dev server's 8443; `just brave 443` targets a Docker server published on
# the default HTTPS port (`just docker`, `docker run -p 443:443 ...`).
# Extra args pass through: just brave 443 --incognito
#
# IPv4 on purpose: Chrome prefers ::1 for `localhost`, and rootless podman's
# pasta network stack does not forward IPv6 UDP to the container (TCP only),
# so QUIC to [::1] dies with ERR_QUIC_PROTOCOL_ERROR while localhost works.
# The SPKI pin is hostname-independent, so localhost needs nothing extra.
brave port="8443" *args: spki
	brave --origin-to-force-quic-on=localhost:{{port}} \
	  --ignore-certificate-errors-spki-list="$(just spki)" \
	  "https://localhost:{{port}}/" {{args}}

# Install the dev CA into the NSS trust store Brave/Chrome/Chromium use
# (~/.pki/nssdb). This removes the TCP interstitial; it does NOT enable
# HTTP/3 (see `brave`). Firefox keeps its own store; import there via
# Settings → Privacy → Certificates → View Certificates → Authorities.
trust: certs
	# Idempotent after a cert rotation: drop the old CA (same nickname)
	# before importing the current one.
	certutil -d sql:$HOME/.pki/nssdb -D -n "campfire-dev-ca" 2>/dev/null || true
	certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n "campfire-dev-ca" -i certs/ca.pem
	@echo "campfire-dev-ca trusted for Brave/Chrome/Chromium — restart the browser fully"

# Run the server (dev defaults; extra args pass through: just server -- --idle-timeout-secs 60)
# The client is embedded into the binary at compile time (client/dist), so a
# binary built before the last client change serves a stale client. Warn
# when client/src is newer than the dist (vite --watch maintains dist
# itself; this only nags when nothing is rebuilding it).
server *args:
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -n "$(find client/src -newer client/dist/index.html -print -quit 2>/dev/null)" ]; then
      echo "warn: client/src is newer than client/dist — rebuild with 'just client-build' or run vite --watch, then restart the server" >&2
    fi
    exec cargo run -p campfire-server --release -- \
      --listen "[::]:8443" --cert certs/cert.pem --key certs/key.pem "$@"

# Quick HTTP/3 sanity check against a running server.
h3:
	curl --http3 -sk https://127.0.0.1:8443/healthz

# Load harness (docs/dev/testing.md): needs a running server.
loadtest *args:
	cargo run -p campfire-loadtest --release -- \
	  --url https://127.0.0.1:8443/wt "$@"

# E2E server build (C14): the client is built with its e2e debug hooks
# (`build:e2e`, `CAMPFIRE_DEBUG=1`) and the server embeds client/dist, so a
# server serving `just e2e` / `just moq-e2e` must be built this way.
e2e-build:
	cd client && npm run build:e2e
	cargo build --workspace --release

# Headless browser E2E (docs/dev/testing.md): needs a running server built
# with `just e2e-build` and one-time `npm i` in tools/e2e.
e2e *args:
	node tools/e2e/e2e.js --browser "$(command -v brave || command -v chromium || echo chromium)" "$@"

# MoQ uplink E2E (docs/arch/moq-sfu.md): two real browser clients
# publish their media to the SFU and subscribe to each other. Needs a
# running server built with `just e2e-build` and one-time `npm i` in
# tools/e2e.
moq-e2e *args:
	node tools/e2e/moq.js --browser "$(command -v brave || command -v chromium || echo chromium)" "$@"

# N-way scale e2e (P1.6, docs/dev/improvement-plan.md): N tabs in one
# bubble — cap enforcement, delay floor ≤ 240 ms, re-anchors ≤ 1, no
# aborted subscriptions during the hold. Defaults: 3 tabs, 20 s hold.
# `just moqn -- --n 11` probes the cap with a bystander.
moqn *args:
	node tools/e2e/moqn.js --browser "$(command -v brave || command -v chromium || echo chromium)" "$@"

# The 10-way scale probe (P1.6): the call cap. 10 tabs × (1 encode + 9
# software decodes), probe video 160×120 (moqn.js scales it down with N so a
# dev box can sustain the decodes). `--liveness audio`: a saturated machine
# falls behind the live edge and live playback drops every video frame
# by design — the audio clock carries the delay/re-anchor/abort gates.
moq10:
	just moqn -- --n 10 --liveness audio

# Loss/reorder emulation (docs/dev/loss-reordering.md §2 step 0): run the
# MoQ three-party e2e through the user-space loss proxy — no root needed.
# The proxy degrades the QUIC path in both directions (dropped datagrams,
# held-back packets that a later one overtakes, added delay); TCP passes
# through. The harness points the browser at the proxy and keeps the
# server untouched. Example:
#   just moq-lossy 5        # 5% loss, default reorder/delay
#   just moq-lossy 10 8 30  # 10% loss, 8% reordered, +30ms
# Args: loss% (default 5), reorder probability % (default 4), extra delay
# ms (default 20). Also available on the two-party harness: pass
# `--loss/--reorder/--delay` to `node tools/e2e/moq.js`.
moq-lossy loss="5" reorder="4" delay="20":
	node tools/e2e/moq3.js \
	  --browser "$(command -v brave || command -v chromium || echo chromium)" \
	  --loss {{loss}} --reorder {{reorder}} --delay {{delay}}

# MoQ soak (issues.md issue 8.6): the full MoQ e2e plus a hold of N minutes
# (default 30, pass one to override) in which both clients keep their call
# live; asserts continuous delivery, a stable origin gauge, no panics and a
# bounded server RSS. Needs the server built with `just e2e-build`; for the
# server-side assertions, start it with its log at /tmp/campfire-server.log.
soak minutes="30":
	E2E_SOAK_MIN={{minutes}} \
	  E2E_SERVER_LOG=/tmp/campfire-server.log \
	  E2E_SERVER_PID="$(pgrep -o -f 'target/release/campfir[e]' || true)" \
	  node tools/e2e/moq.js --browser "$(command -v brave || command -v chromium || echo chromium)"
