//! HTTP/3 API: embedded web client, maps, rooms, health, WebTransport, and
//! the SSE+POST realtime fallback (docs/arch/overview.md).
//!
//! Everything is served from the single QUIC socket. The web client is
//! embedded at compile time from `client/dist` (single deploy artifact,
//! docs/arch/overview.md); `--static-dir` overrides the source at runtime for the dev
//! loop (`just dev`).

use std::collections::HashMap;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use axum::extract::{Path as UrlPath, Query, State};
use axum::http::header;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::sse::Event;
use axum::response::{IntoResponse, Redirect, Response, Sse};
use axum::routing::{connect, get, post};
use axum::{Json, Router};
use bytes::Bytes;
use campfire_protocol::{Avatar, ChatMsg, ClientMsg, ErrorCode, ServerMsg, to_line};
use futures_util::StreamExt;
use include_dir::{Dir, include_dir};
use rand::Rng as _;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_stream::wrappers::{IntervalStream, ReceiverStream};
use tokio_stream::{Stream, StreamMap};
use tracing::debug;

use crate::config::Config;
use crate::moq::handle_moq;
use crate::realtime::{
    MAX_AVATAR_CHARS, MAX_CHAT_CHARS, MAX_NAME_CHARS, RateLimit, handle_wt, unix_ts, valid_room,
};
use crate::world::{RoomInfo, World};

/// Web client, built by Vite and embedded at compile time (docs/arch/overview.md).
static STATIC: Dir<'static> = include_dir!("$CARGO_MANIFEST_DIR/../../client/dist");

static START: OnceLock<Instant> = OnceLock::new();

/// Router state: the world plus the optional runtime static dir.
#[derive(Clone)]
pub struct AppState {
    pub world: World,
    /// Serve static files from this directory instead of the embed (dev).
    pub static_dir: Option<PathBuf>,
    /// Shared metrics registry (docs/ops/README.md, `/metrics`).
    pub metrics: crate::metrics::Metrics,
    /// The MoQ SFU (docs/arch/moq-sfu.md): one per process, wired to the
    /// world's call-end hook so call media origins are reaped.
    pub moq: std::sync::Arc<crate::moq::MoqSfu>,
    /// OpenID Connect authentication (docs/dev/testing.md). `None` when disabled;
    /// when set, a join without a valid session cookie is refused and a
    /// valid one forces the display name from the IdP.
    pub auth: Option<std::sync::Arc<crate::auth::Auth>>,
    /// One-time `/wt` auth tickets (issues.md #4): Chromium does not send
    /// cookies on the WebTransport handshake, so the client first fetches
    /// a short-lived single-use ticket over an authenticated HTTP request
    /// and presents it as `?ticket=` on the `/wt` CONNECT. ticket →
    /// (forced name, minted at).
    pub wt_tickets: std::sync::Arc<Mutex<HashMap<String, (String, std::time::Instant)>>>,
    /// Live SSE fallback sessions, keyed by their per-session secret (S1).
    /// State-owned, not process-global (Q1).
    pub fallback: FallbackMap,
    /// The version of the client bundle this process serves (the `version`
    /// file the client build writes into `client/dist`, docs/arch/protocol.md):
    /// shipped in every `hello` as `client_version` so an outdated page can
    /// offer a refresh. `None` when the file is absent (incomplete dev dist,
    /// pre-version-file builds) — the check then degrades to "unknown".
    pub client_version: Option<String>,
}

impl AppState {
    /// [`AppState::with_metrics`] with a fresh metrics registry (tests).
    pub fn new(cfg: &Config) -> anyhow::Result<Self> {
        Self::with_metrics(cfg, crate::metrics::Metrics::new())
    }

    /// Build the full state, resolving the (optional) auth config from the
    /// CLI. Errors when auth is enabled but misconfigured.
    pub fn with_metrics(cfg: &Config, metrics: crate::metrics::Metrics) -> anyhow::Result<Self> {
        let auth = cfg
            .auth_openid()?
            .map(|a| crate::auth::Auth::new(a.issuer, a.client_id, a.client_secret, a.redirect_uri))
            .transpose()?
            .map(std::sync::Arc::new);
        Ok(Self::with_parts(cfg, metrics, auth))
    }

    /// The infallible core: build the state from an already-resolved auth
    /// handle (tests and the load-test tool pass `None`).
    pub fn with_parts(
        cfg: &Config,
        metrics: crate::metrics::Metrics,
        auth: Option<std::sync::Arc<crate::auth::Auth>>,
    ) -> Self {
        // The SFU is built next to the world and shares its ticket store;
        // the world's call-end hook reaps the SFU's per-call media origins
        // (docs/arch/moq-sfu.md). The per-room and per-call caps come from
        // the CLI (docs/ops/README.md).
        let world = World::new(campfire_maps::Maps::load(&cfg.maps_dir))
            .with_room_cap(cfg.room_cap)
            .with_call_cap(cfg.call_cap);
        let moq = crate::moq::MoqSfu::new(world.clone(), metrics.clone());
        let world = world.on_call_end(moq.call_end_hook());
        Self {
            world,
            static_dir: cfg.static_dir.clone(),
            metrics,
            moq,
            auth,
            wt_tickets: Arc::new(Mutex::new(HashMap::new())),
            fallback: Arc::new(Mutex::new(HashMap::new())),
            client_version: read_client_version(&cfg.static_dir),
        }
    }
}

/// The version of the client this process serves: the `version` file from
/// the runtime static dir (dev) or the compile-time embed (deploy). A
/// missing or blank file yields `None` — the version check must degrade
/// gracefully, never fail startup.
fn read_client_version(static_dir: &Option<PathBuf>) -> Option<String> {
    let text = match static_dir {
        Some(dir) => std::fs::read_to_string(dir.join("version")).ok()?,
        None => STATIC.get_file("version")?.contents_utf8()?.to_owned(),
    };
    let text = text.trim().to_owned();
    (!text.is_empty()).then_some(text)
}

/// Call once at process start (used for the health payload).
pub fn mark_start() {
    let _ = START.set(Instant::now());
}

#[derive(Serialize)]
struct Health {
    status: &'static str,
    users: usize,
    rooms: usize,
    uptime_secs: u64,
}

#[derive(Serialize)]
struct MapInfo {
    id: String,
    name: String,
    thumb: Option<String>,
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        // Prometheus scrape endpoint (docs/ops/README.md).
        .route("/metrics", get(metrics_endpoint))
        .route("/api/v1/maps", get(list_maps))
        // The map id may contain slashes (`interiors/conference`), so
        // one wildcard serves both the map JSON and map-owned files (tileset
        // images relative to the map URL, docs/ops/maps.md): `office`,
        // `office/tiles.png`.
        .route("/api/v1/maps/{*rest}", get(map_or_asset))
        .route("/api/v1/rooms", get(list_rooms))
        // OpenID Connect auth (docs/dev/testing.md): status probe, login, callback,
        // logout. The status endpoint is always 200 (the client uses it to
        // decide whether to redirect to login).
        .route("/api/v1/auth", get(auth_status))
        .route("/api/v1/wt_ticket", get(wt_ticket))
        .route("/auth/login", get(auth_login))
        .route("/auth/callback", get(auth_callback))
        .route("/auth/logout", get(auth_logout))
        // WebTransport realtime session (docs/arch/protocol.md).
        .route("/wt", connect(handle_wt))
        // MoQ SFU media session (docs/arch/moq-sfu.md): a second WebTransport
        // connection carrying the call's media, admitted by ticket.
        .route("/moq/{ticket}", connect(handle_moq))
        // The map in the URL path: `/play/office/office.json` picks the
        // office map. The server serves the SPA; the client takes the room
        // id from the path segment.
        .route("/play/{*rest}", get(play))
        // The landing page is gone: `/` drops the visitor straight into the
        // first map (the client then picks a random identity, or the URL
        // params' when present).
        .route("/", get(root_redirect))
        // Realtime fallback for browsers without WebTransport (docs/arch/client.md).
        .route("/rt/sse", get(sse_stream))
        .route("/rt/event", post(fallback_event))
        // Everything else is a static asset (or a 404).
        .fallback(handle_static)
        .with_state(state)
}

/// Prometheus text exposition (docs/ops/README.md); the world's gauges are read
/// here so they are consistent with the moment of the scrape.
async fn metrics_endpoint(State(state): State<AppState>) -> impl axum::response::IntoResponse {
    // The world's gauges are read under one lock, so they are consistent
    // with the moment of the scrape.
    let world = state.world.scrape_gauges();
    // SFU gauges: live origins + the media traffic through the moq-net
    // stats registry (docs/arch/moq-sfu.md).
    let (objects_in, bytes_in, objects_out, bytes_out) = state.moq.traffic();
    let moq = crate::metrics::MoqGauges {
        origins: state.moq.live_origins(),
        objects_in,
        bytes_in,
        objects_out,
        bytes_out,
    };
    (
        [(header::CONTENT_TYPE, "text/plain; version=0.0.4")],
        state.metrics.render(&world, &moq),
    )
}

async fn healthz(State(state): State<AppState>) -> Json<Health> {
    let (users, rooms) = state.world.stats();
    let uptime_secs = START.get().map(|s| s.elapsed().as_secs()).unwrap_or(0);
    Json(Health {
        status: "ok",
        users,
        rooms,
        uptime_secs,
    })
}

/// `GET /api/v1/maps` → one entry per loaded map, sorted by id.
async fn list_maps(State(state): State<AppState>) -> Json<Vec<MapInfo>> {
    Json(
        state
            .world
            .maps()
            .all()
            .into_iter()
            .map(|m| MapInfo {
                id: m.id.clone(),
                name: m.name.clone(),
                thumb: None,
            })
            .collect(),
    )
}

/// `GET /api/v1/maps/{*rest}` → the map JSON (`office`,
/// `interiors/conference`) or a file from the map's own directory
/// (`office/tiles.png`; tileset images). Content type by extension.
async fn map_or_asset(
    State(state): State<AppState>,
    UrlPath(rest): UrlPath<String>,
) -> Result<impl IntoResponse, StatusCode> {
    // A map id (no extension, resolvable) serves the Tiled JSON.
    if !rest.contains('.')
        && let Some(m) = state.world.maps().get(&rest)
    {
        return Ok((
            [(header::CONTENT_TYPE, "application/json")],
            Bytes::from(m.raw.clone()),
        ));
    }
    // Otherwise the remainder after the map id is a file of the map's
    // directory. Longest matching id first: `office/sibling/tiles.png`
    // belongs to the `office/sibling` map, not to its parent `office`.
    let maps = state.world.maps();
    let Some((m, file)) = maps.asset_for(&rest) else {
        return Err(StatusCode::NOT_FOUND);
    };
    let Some(bytes) = maps.asset(&m.id, file) else {
        return Err(StatusCode::NOT_FOUND);
    };
    let mime = match file.rsplit('.').next() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("json") => "application/json",
        _ => "application/octet-stream",
    };
    Ok(([(header::CONTENT_TYPE, mime)], Bytes::from(bytes)))
}

/// `GET /api/v1/rooms` → the active rooms with member counts.
async fn list_rooms(State(state): State<AppState>) -> Json<Vec<RoomInfo>> {
    Json(state.world.rooms_list())
}

// ---------------------------------------------------------------------------
// OpenID Connect auth (docs/dev/testing.md, authorization-code flow). When enabled, a
// visitor signs in through the IdP; a session cookie maps to a verified name
// that is forced onto every join. See `crate::auth` for the protocol.
// ---------------------------------------------------------------------------

/// The session cookie name. HttpOnly: the client never reads it (it only
/// probes `/api/v1/auth`).
pub(crate) const AUTH_COOKIE: &str = "campfire_auth";

/// The value of the [`AUTH_COOKIE`], if the request carries it.
pub(crate) fn auth_cookie(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    for part in raw.split(';') {
        if let Some(value) = part.trim().strip_prefix(&format!("{AUTH_COOKIE}=")) {
            return (!value.is_empty()).then_some(value.to_owned());
        }
    }
    None
}

/// The join gate (docs/dev/testing.md). Returns the IdP-forced name when auth is
/// enabled, or `None` when auth is off (the caller uses the client's name).
/// A 401 when auth is on but the session cookie is missing or invalid.
pub(crate) fn enforce_auth(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Option<String>, StatusCode> {
    let Some(auth) = &state.auth else {
        return Ok(None);
    };
    let cookie = auth_cookie(headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let identity = auth
        .identity_for_cookie(&cookie)
        .ok_or(StatusCode::UNAUTHORIZED)?;
    Ok(Some(identity.name))
}

/// TTL of a `/wt` auth ticket (issues.md #4): the client presents it
/// within milliseconds of minting; anything left that long is a leak.
const WT_TICKET_TTL: std::time::Duration = std::time::Duration::from_secs(60);

/// Mint a one-time `/wt` auth ticket for the signed-in user. The
/// WebTransport handshake carries no cookies (Chromium attaches none to
/// the extended CONNECT, issues.md #4), so the client fetches this first
/// and passes the ticket as `?ticket=` on the `/wt` CONNECT.
async fn wt_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let auth = state.auth.as_ref().ok_or(StatusCode::NOT_FOUND)?;
    let cookie = auth_cookie(&headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let identity = auth
        .identity_for_cookie(&cookie)
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let mut raw = [0u8; 32];
    use rand::Rng as _;
    rand::rng().fill_bytes(&mut raw);
    let ticket: String = raw.iter().map(|b| format!("{b:02x}")).collect();
    let mut map = state.wt_tickets.lock().unwrap();
    map.retain(|_, (_, minted)| minted.elapsed() < WT_TICKET_TTL);
    map.insert(ticket.clone(), (identity.name, std::time::Instant::now()));
    Ok(Json(serde_json::json!({ "ticket": ticket })))
}

/// Consume a one-time `/wt` ticket: its forced name, or `None` when
/// unknown/expired/already used.
pub(crate) fn consume_wt_ticket(state: &AppState, ticket: &str) -> Option<String> {
    let mut map = state.wt_tickets.lock().unwrap();
    let (name, minted) = map.remove(ticket)?;
    (minted.elapsed() < WT_TICKET_TTL).then_some(name)
}

/// `return_to` must be a same-origin absolute path (no `//`, no backslash,
/// no CR/LF): an open redirect could bounce a signed-in user to another site.
fn valid_return_to(s: &str) -> bool {
    s.starts_with('/') && !s.starts_with("//") && s.len() <= 2048 && !s.contains(['\\', '\r', '\n'])
}

/// `GET /api/v1/auth` → whether auth is on and the signed-in name (if any).
/// Always 200: the client probes it on boot to decide whether to redirect to
/// login.
async fn auth_status(State(state): State<AppState>, headers: HeaderMap) -> Json<serde_json::Value> {
    let Some(auth) = &state.auth else {
        return Json(serde_json::json!({ "enabled": false }));
    };
    let name = auth_cookie(&headers).and_then(|c| auth.identity_for_cookie(&c).map(|i| i.name));
    Json(match name {
        Some(name) => serde_json::json!({ "enabled": true, "name": name }),
        None => serde_json::json!({ "enabled": true }),
    })
}

#[derive(Deserialize)]
struct LoginQuery {
    #[serde(default)]
    return_to: Option<String>,
}

/// `GET /auth/login?return_to=…` → 302 to the IdP's authorization endpoint
/// (with a random `state` + `nonce`).
async fn auth_login(State(state): State<AppState>, Query(q): Query<LoginQuery>) -> Response {
    let Some(auth) = &state.auth else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let return_to = q
        .return_to
        .filter(|s| valid_return_to(s))
        .unwrap_or_else(|| "/".to_owned());
    match auth.start_login(return_to).await {
        Ok(url) => (StatusCode::FOUND, [(header::LOCATION, url)]).into_response(),
        Err(err) => {
            tracing::warn!(error = %err, "auth login: IdP discovery failed");
            (StatusCode::BAD_GATEWAY, "upstream IdP error").into_response()
        }
    }
}

#[derive(Deserialize)]
struct CallbackQuery {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    state: Option<String>,
}

/// `GET /auth/callback?code&state` → exchange the code, verify the id_token,
/// mint a session cookie, 302 back to the original page.
async fn auth_callback(State(state): State<AppState>, Query(q): Query<CallbackQuery>) -> Response {
    let Some(auth) = &state.auth else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let (Some(code), Some(state)) = (q.code, q.state) else {
        return (StatusCode::BAD_REQUEST, "missing code or state").into_response();
    };
    match auth.handle_callback(&code, &state).await {
        Ok((cookie, _identity, return_to)) => {
            let set_cookie = format!(
                "{name}={value}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age={ttl}",
                name = AUTH_COOKIE,
                value = cookie,
                ttl = crate::auth::SESSION_TTL.as_secs()
            );
            (
                StatusCode::FOUND,
                [
                    (header::LOCATION, return_to),
                    (header::SET_COOKIE, set_cookie),
                ],
            )
                .into_response()
        }
        Err(err) => {
            tracing::warn!(error = %err, "auth callback failed");
            // Show the reason instead of a silent 302 to `/`: the latter
            // leaves the visitor with no session and the client's probe
            // sends them to the IdP again — an unbreakable redirect loop
            // whose only trace was this log line. The reason is shown
            // as-is: the audience is the operator, who needs it to fix
            // the config.
            let reason = err
                .to_string()
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                format!(
                    "<!doctype html><meta charset=\"utf-8\"><title>Sign-in failed</title>\n\
                     <body style=\"font-family:system-ui;margin:3rem\">\n\
                     <h1>Sign-in failed</h1>\n\
                     <p><code>{reason}</code></p>\n\
                     <p><a href=\"/auth/login\">Try again</a></p>\n"
                ),
            )
                .into_response()
        }
    }
}

/// `GET /auth/logout` → drop the session, clear the cookie, 302 to `/`.
async fn auth_logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let (Some(auth), Some(cookie)) = (&state.auth, auth_cookie(&headers)) {
        auth.logout(&cookie);
    }
    let clear = format!(
        "{name}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0",
        name = AUTH_COOKIE
    );
    (
        StatusCode::FOUND,
        [(header::LOCATION, "/"), (header::SET_COOKIE, &clear)],
    )
        .into_response()
}

// ---------------------------------------------------------------------------
// Realtime fallback: SSE down, POST up (docs/arch/client.md). Same message protocol as
// the WebTransport stream; movement (datagrams) is the one thing it cannot
// do, so fallback clients see presence, chat and calls but not movement.
// ---------------------------------------------------------------------------

/// POST /rt/event body: either a join or one relayed stream message.
#[derive(Deserialize)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
enum FallbackReq {
    Join {
        room: String,
        name: String,
        #[serde(default)]
        avatar: Option<Avatar>,
        /// Reconnect token from a previous `hello` (docs/arch/protocol.md).
        #[serde(default)]
        token: Option<String>,
    },
    Msg {
        token: String,
        msg: ClientMsg,
    },
}

/// One fallback (SSE+POST) session, keyed by its per-session secret — never
/// by the user id, which is broadcast to the room (S1).
pub struct FallbackSession {
    room: String,
    name: String,
    user_id: String,
    /// The world session this fallback session restored (guards against a
    /// stale timeout clobbering a newer session, docs/arch/protocol.md reconnect).
    session_id: u64,
    /// 1 chat/s, like the WebTransport path.
    chat: Mutex<RateLimit>,
    /// Stream message/byte caps, like the WebTransport path
    /// (realtime.rs `MSGS_PER_SEC` / `BYTES_PER_SEC`).
    msgs: Mutex<RateLimit>,
    bytes: Mutex<RateLimit>,
    /// The outbound receiver, taken exactly once by the /rt/sse stream.
    /// Bounded like every other session queue (see realtime.rs MSG_QUEUE):
    /// the world's senders try_send and drop on full, so a client that
    /// never opens the SSE stream cannot grow the queue without limit.
    rx: Mutex<Option<mpsc::Receiver<ServerMsg>>>,
}

pub type FallbackMap = Arc<Mutex<HashMap<String, FallbackSession>>>;

/// Mint the per-session fallback secret: 32 random hex chars (S1). It keys
/// the fallback map and authorizes `POST /rt/event` for that session, so a
/// room member cannot impersonate another member's session with their id.
fn fallback_secret() -> String {
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `POST /rt/event` — join or relay one stream message.
async fn fallback_event(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<FallbackReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let err = |code: ErrorCode| {
        (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": code })),
        )
    };
    match req {
        FallbackReq::Join {
            room,
            name,
            avatar,
            token,
        } => {
            if !valid_room(&room) {
                return Err(err(ErrorCode::BadMessage));
            }
            // Auth (docs/dev/testing.md): when enabled, the name is forced from the
            // verified session cookie; a missing/invalid cookie is refused.
            let name = match enforce_auth(&state, &headers) {
                Ok(Some(forced)) => forced,
                Ok(None) => {
                    let name = name.trim();
                    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
                        return Err(err(ErrorCode::NameTooLong));
                    }
                    name.to_owned()
                }
                Err(status) => {
                    return Err((
                        status,
                        Json(serde_json::json!({ "error": "unauthenticated" })),
                    ));
                }
            };
            if let Some(avatar) = &avatar
                && avatar.color.len() > MAX_AVATAR_CHARS
            {
                return Err(err(ErrorCode::BadMessage));
            }
            let (tx, rx) = mpsc::channel::<ServerMsg>(crate::realtime::MSG_QUEUE);
            // Keep a clone: world.join stores the original in the member, and
            // we need a sender to push the hello into the session channel.
            let hello_tx = tx.clone();
            // Datagram channel is dropped immediately: the fallback has no
            // datagram path (movement is the one thing it cannot carry).
            let (dtx, _dtx_rx) = mpsc::channel::<Vec<u8>>(crate::realtime::DATAGRAM_QUEUE);
            let session_id = state.world.next_session_id();
            let user_id = match state.world.join(
                &room,
                &name,
                avatar,
                token.as_deref(),
                campfire_protocol::Status::default(),
                session_id,
                tx,
                dtx,
            ) {
                Ok(joined) => {
                    // The bounded channel buffers the hello (and the call
                    // catch-up that follows it — the client's hello handler
                    // resets its call state, so the order is contractual)
                    // until the SSE stream claims the receiver (queue size
                    // MSG_QUEUE).
                    let _ = hello_tx.try_send(ServerMsg::Hello {
                        you: joined.you.clone(),
                        token: joined.token,
                        room: room.clone(),
                        users: joined.users,
                        call: joined.call,
                        ticket: joined.ticket,
                        call_locked: joined.call_locked,
                        client_version: state.client_version.clone(),
                    });
                    for c in joined.catchup {
                        let _ = hello_tx.try_send(ServerMsg::CallStart {
                            room: room.clone(),
                            participants: c.participants,
                            zone: c.zone,
                            ticket: None,
                            locked: c.locked,
                        });
                    }
                    joined.you
                }
                Err(e) => {
                    let code = match e {
                        crate::world::JoinError::RoomFull => ErrorCode::RoomFull,
                        crate::world::JoinError::UnknownRoom => ErrorCode::UnknownRoom,
                    };
                    return Err(err(code));
                }
            };
            // The session's relay identity is a per-session secret, never
            // the user id (S1: the id is broadcast to the room and would let
            // any member impersonate this session via POST /rt/event).
            let secret = fallback_secret();
            state.fallback.lock().unwrap().insert(
                secret.clone(),
                FallbackSession {
                    room: room.clone(),
                    name: name.clone(),
                    user_id: user_id.clone(),
                    session_id,
                    chat: Mutex::new(RateLimit::new()),
                    msgs: Mutex::new(RateLimit::new()),
                    bytes: Mutex::new(RateLimit::new()),
                    rx: Mutex::new(Some(rx)),
                },
            );

            // A join that never opens its SSE stream is a dead session.
            let world = state.world.clone();
            let map = state.fallback.clone();
            let secret_bg = secret.clone();
            let user_id_bg = user_id.clone();
            let session_id_bg = session_id;
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(60)).await;
                let mut guard = map.lock().unwrap();
                // The secret is unique to this join; the session id is a
                // second check in case the key scheme ever changes.
                if let Some(s) = guard.get(&secret_bg)
                    && s.session_id == session_id_bg
                    && s.rx.lock().unwrap().is_some()
                {
                    guard.remove(&secret_bg);
                    // Session-guarded: a token re-join in the meantime has a
                    // newer session id, and must not be reaped.
                    world.leave(&room, &user_id_bg, session_id_bg);
                }
            });

            Ok(Json(serde_json::json!({ "token": secret })))
        }
        FallbackReq::Msg { token, msg } => {
            // `token` is the per-session secret; the identity is the stored
            // user id, never the token (S1). Copy the session's fields out
            // under the map lock and drop the lock before any world call:
            // `Leave` re-locks the map to remove this entry, and the mutex
            // is not reentrant. The session's limiters live in the map entry,
            // so the rate checks run in the same scope: the fallback path
            // gets the WebTransport path's message/byte caps plus its own
            // 1 chat/s (docs/ops/README.md).
            let (room, name, user_id, session_id, rate_limited) = {
                let guard = state.fallback.lock().unwrap();
                let session = guard
                    .get(&token)
                    .ok_or_else(|| err(ErrorCode::BadMessage))?;
                let mut rate_limited = !session
                    .msgs
                    .lock()
                    .unwrap()
                    .allow(1, crate::realtime::MSGS_PER_SEC);
                if !rate_limited {
                    let bytes = serde_json::to_vec(&msg).map(|v| v.len()).unwrap_or(0);
                    rate_limited = !session
                        .bytes
                        .lock()
                        .unwrap()
                        .allow(bytes, crate::realtime::BYTES_PER_SEC);
                }
                if !rate_limited && let ClientMsg::Chat { text, .. } = &msg {
                    if text.chars().count() > MAX_CHAT_CHARS {
                        return Err(err(ErrorCode::ChatTooLong));
                    }
                    rate_limited = !session.chat.lock().unwrap().allow(1, 1);
                }
                (
                    session.room.clone(),
                    session.name.clone(),
                    session.user_id.clone(),
                    session.session_id,
                    rate_limited,
                )
            };
            if rate_limited {
                state.metrics.rate_limit_hit();
                return Err(err(ErrorCode::RateLimited));
            }
            match msg {
                ClientMsg::Chat { text, scope } => {
                    state.world.broadcast_chat(
                        &room,
                        ChatMsg {
                            from: user_id,
                            name,
                            text,
                            ts: unix_ts(),
                            scope,
                        },
                    );
                }
                ClientMsg::Typing { on } => {
                    state.world.broadcast_typing(&room, &user_id, on);
                }
                // Presence status: same world method as the WebTransport
                // path (the fallback has no profile menu, so this rarely
                // fires).
                ClientMsg::Status { status } => {
                    let _ = state.world.set_status(&room, &user_id, status);
                }
                // Bubble opt-out and call mute/screen: same world methods
                // as the WebTransport path (docs/arch/protocol.md); fallback clients
                // get presence, chat and calls.
                ClientMsg::Bubble { off } => {
                    let _ = state.world.set_bubble(&room, &user_id, off);
                }
                ClientMsg::CallMute { audio, video } => {
                    let _ = state.world.call_mute(&room, &user_id, audio, video);
                }
                ClientMsg::CallScreen { on } => {
                    let _ = state.world.call_screen(&room, &user_id, on);
                }
                ClientMsg::CallLock { on } => {
                    let _ = state.world.call_lock(&room, &user_id, on);
                }
                ClientMsg::CallLeave => {
                    let _ = state.world.call_leave(&room, &user_id);
                }
                // Intentional leave (room switcher): immediate `Left`, and
                // the session is gone (the SSE stream ends with the member's
                // channel).
                ClientMsg::Leave => {
                    state.world.leave(&room, &user_id, session_id);
                    state.fallback.lock().unwrap().remove(&token);
                }
                // Keepalive (docs/arch/protocol.md): the session lives with the open SSE
                // stream, not a command-stream idle timer — nothing to do.
                ClientMsg::Ping => {}
                // Media ticket refresh (docs/arch/moq-sfu.md): the SSE
                // fallback has no MoQ media, so a ticket is useless —
                // ignore.
                ClientMsg::Ticket => {}
                ClientMsg::Join { .. } => return Err(err(ErrorCode::BadMessage)),
            }
            Ok(Json(serde_json::json!({})))
        }
    }
}

/// `?token=…` query for /rt/sse.
#[derive(Deserialize)]
struct TokenQuery {
    token: Option<String>,
}

/// `GET /rt/sse?token=…` — the reliable downlink for one fallback session.
async fn sse_stream(
    State(state): State<AppState>,
    Query(query): Query<TokenQuery>,
) -> Result<Sse<impl Stream<Item = Result<Event, std::convert::Infallible>>>, (StatusCode, String)>
{
    let Some(token) = query.token else {
        return Err((StatusCode::BAD_REQUEST, "missing token".into()));
    };
    // Take the receiver under the same lock that guards it, so a token can
    // be claimed by at most one stream.
    let (room, user_id, rx, session_id) = {
        let guard = state.fallback.lock().unwrap();
        let session = guard
            .get(&token)
            .ok_or_else(|| (StatusCode::NOT_FOUND, format!("unknown token {token}")))?;
        let rx = session
            .rx
            .lock()
            .unwrap()
            .take()
            .ok_or_else(|| (StatusCode::CONFLICT, "token already claimed".into()))?;
        (
            session.room.clone(),
            session.user_id.clone(),
            rx,
            session.session_id,
        )
    };

    let messages = ReceiverStream::new(rx)
        .map(|msg| Ok::<_, std::convert::Infallible>(Event::default().data(to_line(&msg))))
        .boxed();
    let keep_alive = IntervalStream::new(tokio::time::interval(Duration::from_secs(15)))
        .map(|_| Ok::<_, std::convert::Infallible>(Event::default().comment("ping")))
        .boxed();

    let mut interleaved = StreamMap::new();
    interleaved.insert("msg", messages);
    interleaved.insert("ping", keep_alive);

    let stream = CleanupOnEnd {
        inner: interleaved.map(|(_, ev)| ev).fuse(),
        world: state.world.clone(),
        map: state.fallback.clone(),
        room,
        user_id,
        // The query token is the per-session secret (S1) and the map key.
        secret: token,
        session_id,
        cleaned: false,
    };
    Ok(Sse::new(stream))
}

/// Wraps an SSE stream so that when it ends (client disconnect, or the
/// message channel closing), the user enters the reconnect window (README
/// §5) instead of leaving immediately.
struct CleanupOnEnd<S> {
    inner: S,
    world: World,
    /// The state-owned fallback map (Q1): the session's entry is removed
    /// here when the stream ends.
    map: FallbackMap,
    room: String,
    user_id: String,
    /// The per-session secret (the fallback map's key, S1) — not the
    /// user id.
    secret: String,
    session_id: u64,
    cleaned: bool,
}

impl<S: Stream + Unpin> Stream for CleanupOnEnd<S> {
    type Item = S::Item;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match Pin::new(&mut self.inner).poll_next(cx) {
            Poll::Ready(None) => {
                if !self.cleaned {
                    self.cleaned = true;
                    self.world
                        .discard(&self.room, &self.user_id, self.session_id);
                    self.map.lock().unwrap().remove(&self.secret);
                    debug!(user = %self.user_id, room = %self.room, "fallback session ended");
                }
                Poll::Ready(None)
            }
            other => other,
        }
    }
}

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------

/// `GET /play/{id}/...` → the SPA; the client takes the map id from the
/// path's second segment (`/play/office/office.json` → room `office`).
async fn play(State(state): State<AppState>) -> Response {
    serve_static(&state, "index.html")
        .await
        .unwrap_or_else(|| StatusCode::NOT_FOUND.into_response())
}

/// `GET /` → the SPA on the first map (the landing page is gone; the client
/// joins with a random identity or the URL params' when present).
async fn root_redirect(State(state): State<AppState>, uri: Uri) -> Response {
    match state.world.maps().all().first() {
        Some(m) => Redirect::to(&match uri.query() {
            Some(q) => format!("/play/{}/?{q}", m.id),
            None => format!("/play/{}/", m.id),
        })
        .into_response(),
        // No maps embedded (a broken build): the SPA will show its error.
        None => serve_static(&state, "index.html")
            .await
            .unwrap_or_else(|| StatusCode::NOT_FOUND.into_response()),
    }
}

async fn handle_static(State(state): State<AppState>, uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    serve_static(&state, path).await.unwrap_or_else(|| {
        debug!(path, "static miss");
        StatusCode::NOT_FOUND.into_response()
    })
}

/// Serve one static file: the runtime dir (dev) when configured, otherwise
/// the compile-time embed. The dev path's disk read runs on the blocking
/// pool so it cannot stall an async worker (Q2).
async fn serve_static(state: &AppState, path: &str) -> Option<Response> {
    // No path traversal.
    if Path::new(path)
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return None;
    }
    let (bytes, mime, dev) = if let Some(dir) = state.static_dir.clone() {
        let mime = mime_for(path);
        let path = path.to_owned();
        let bytes = tokio::task::spawn_blocking(move || {
            let mut buf = Vec::new();
            let mut file = std::fs::File::open(dir.join(path)).ok()?;
            file.read_to_end(&mut buf).ok()?;
            Some(Bytes::from(buf))
        })
        .await
        .ok()??;
        (bytes, mime, true)
    } else {
        let file = STATIC.get_file(path)?;
        (Bytes::from_static(file.contents()), mime_for(path), false)
    };
    Some(
        (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime),
                (header::CACHE_CONTROL, cache_control(path, dev)),
            ],
            bytes,
        )
            .into_response(),
    )
}

/// Cache policy (Q3): `index.html` and the dev dir are never cached
/// (un-hashed files); embedded prod assets are content-hashed by the
/// bundler and can be cached immutably.
fn cache_control(path: &str, dev: bool) -> &'static str {
    if dev || path == "index.html" {
        "no-cache"
    } else {
        "public, max-age=31536000, immutable"
    }
}

fn mime_for(path: &str) -> &'static str {
    match path.rsplit_once('.').map(|(_, e)| e) {
        Some("html") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("json") => "application/json",
        Some("png") => "image/png",
        Some("jpg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        Some("txt") => "text/plain; charset=utf-8",
        Some("map") => "application/json",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_version_reads_the_static_dir_file() {
        let dir =
            std::env::temp_dir().join(format!("campfire-version-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("version"), "  9.9.9\n").unwrap();
        assert_eq!(
            read_client_version(&Some(dir.clone())).as_deref(),
            Some("9.9.9")
        );
        // Blank = absent (a half-finished dist must not advertise a version).
        std::fs::write(dir.join("version"), "   ").unwrap();
        assert_eq!(read_client_version(&Some(dir.clone())), None);
        std::fs::remove_file(dir.join("version")).unwrap();
        assert_eq!(read_client_version(&Some(dir.clone())), None);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
