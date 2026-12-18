mod bitfocus;
mod companion;
mod guard;
mod releases;
mod safety;
mod static_files;
mod ui_usage;
mod update;
mod version;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    extract::DefaultBodyLimit,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::sse::{Event, KeepAlive, Sse},
    response::Json,
    routing::{get, post},
    Router,
};
use chrono::Local;
use futures::stream::Stream;
use serde::Serialize;
use tokio::sync::{mpsc, Mutex};
use tokio_stream::wrappers::ReceiverStream;
use tokio_stream::StreamExt;

const COOLDOWN_SECS: u64 = 300;

#[derive(Clone)]
struct AppState {
    http: reqwest::Client,
    last_update: Arc<Mutex<Option<Instant>>>,
    update_running: Arc<Mutex<bool>>,
    releases: releases::ReleaseCache,
    /// The dashboard's usage log (#84).
    usage: Arc<ui_usage::Store>,
}

#[derive(Serialize)]
struct ReleaseNotesResponse {
    /// What an update would bring (newest first), or the installed version's
    /// own notes when Companion is up to date.
    releases: Vec<releases::ReleaseNote>,
    error: Option<String>,
}

#[derive(Serialize)]
struct StatusResponse {
    current_version: String,
    latest_version: String,
    update_available: bool,
    service_active: bool,
    service_enabled: bool,
    can_update: bool,
    cooldown_remaining: u64,
    last_checked: String,
    error: Option<String>,
    /// Version of this updater itself, so a deploy can be verified from the UI.
    updater_version: String,
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    // If a previous run was killed while Companion was stopped for an upgrade,
    // bring Companion back before serving anything.
    update::reconcile_companion_state();

    let state = AppState {
        http: reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .expect("reqwest client"),
        last_update: Arc::new(Mutex::new(None)),
        update_running: Arc::new(Mutex::new(false)),
        releases: releases::ReleaseCache::default(),
        usage: Arc::new(ui_usage::Store::in_state_dir()),
    };
    ui_usage::spawn_pruner(state.usage.clone());

    let app = router(state);

    // COMPANION_UPDATER_LISTEN lets the E2E suite run the binary on a free
    // port (CI, a dev box where 8081 is taken); the rigs use the default.
    let listen =
        std::env::var("COMPANION_UPDATER_LISTEN").unwrap_or_else(|_| "0.0.0.0:8081".to_string());
    let addr: SocketAddr = listen
        .parse()
        .unwrap_or_else(|e| panic!("COMPANION_UPDATER_LISTEN {listen:?} is not an address: {e}"));
    tracing::info!("companion-updater listening on {}", addr);
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    axum::serve(listener, app).await.unwrap();
}

fn router(state: AppState) -> Router {
    Router::new()
        .route("/", get(static_files::index))
        .route("/api/status", get(status_handler))
        .route("/api/release-notes", get(release_notes_handler))
        .route("/api/update/stream", get(update_stream_handler))
        .route(
            ui_usage::INGEST_PATH,
            post(ui_usage::post_ui_usage).layer(DefaultBodyLimit::max(ui_usage::MAX_BODY_BYTES)),
        )
        .route(ui_usage::SUMMARY_PATH, get(ui_usage::get_ui_usage_summary))
        .route("/healthz", get(|| async { "ok" }))
        .fallback(get(static_files::asset))
        .with_state(state)
}

async fn status_handler(State(state): State<AppState>) -> Json<StatusResponse> {
    let current_raw = companion::read_installed_version().await;
    let latest_raw = bitfocus::fetch_latest_stable_linux(&state.http).await;
    let service_active = companion::service_is_active().await;
    let service_enabled = companion::service_is_enabled().await;

    let cooldown_remaining = {
        let last = state.last_update.lock().await;
        match *last {
            Some(t) => COOLDOWN_SECS.saturating_sub(t.elapsed().as_secs()),
            None => 0,
        }
    };

    let update_running = *state.update_running.lock().await;
    let can_update = cooldown_remaining == 0 && !update_running;

    let (current_version, latest_version, update_available, error) = match (current_raw, latest_raw)
    {
        (Ok(c), Ok(l)) => {
            let avail = version::is_update_available(&c, &l);
            (version::format(&c), version::format(&l), avail, None)
        }
        (Err(e), _) => (
            "unknown".into(),
            "unknown".into(),
            false,
            Some(format!("Cannot read installed version: {e}")),
        ),
        (Ok(c), Err(e)) => (
            version::format(&c),
            "unknown".into(),
            false,
            Some(format!("Cannot fetch latest version: {e}")),
        ),
    };

    Json(StatusResponse {
        current_version,
        latest_version,
        update_available,
        service_active,
        service_enabled,
        can_update,
        cooldown_remaining,
        last_checked: Local::now().format("%H:%M:%S").to_string(),
        error,
        updater_version: format!("v{}", env!("CARGO_PKG_VERSION")),
    })
}

async fn release_notes_handler(State(state): State<AppState>) -> Json<ReleaseNotesResponse> {
    let current = companion::read_installed_version().await;
    let latest = bitfocus::fetch_latest_stable_linux(&state.http).await;
    let list = state.releases.get(&state.http).await;
    Json(match (current, latest, list) {
        (Ok(c), Ok(l), Ok(list)) => {
            let picked = releases::select(&list, &c, &l);
            tracing::debug!(current = %c, latest = %l, shown = picked.len(), "release notes");
            ReleaseNotesResponse {
                releases: picked,
                error: None,
            }
        }
        (Err(e), _, _) => ReleaseNotesResponse {
            releases: vec![],
            error: Some(format!("Cannot read installed version: {e}")),
        },
        (_, Err(e), _) => ReleaseNotesResponse {
            releases: vec![],
            error: Some(format!("Cannot fetch latest version: {e}")),
        },
        (_, _, Err(e)) => ReleaseNotesResponse {
            releases: vec![],
            error: Some(format!("Cannot fetch release notes: {e}")),
        },
    })
}

async fn update_stream_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Sse<impl Stream<Item = Result<Event, std::convert::Infallible>>>, (StatusCode, String)>
{
    guard::reject_cross_site(&headers, guard::UPGRADE_REFUSAL)?;
    {
        let mut running = state.update_running.lock().await;
        if *running {
            return Err((StatusCode::CONFLICT, "Update already in progress".into()));
        }
        let last = state.last_update.lock().await;
        if let Some(t) = *last {
            let elapsed = t.elapsed().as_secs();
            if elapsed < COOLDOWN_SECS {
                return Err((
                    StatusCode::TOO_MANY_REQUESTS,
                    format!("Cooldown active. Wait {} seconds.", COOLDOWN_SECS - elapsed),
                ));
            }
        }
        *running = true;
    }

    let (tx, rx) = mpsc::channel::<update::UpdateEvent>(64);
    let state_clone = state.clone();

    tokio::spawn(async move {
        let succeeded = update::run_update(tx).await;
        let mut running = state_clone.update_running.lock().await;
        *running = false;
        // Only a successful run starts the cooldown. A failed one must be
        // retryable straight away — waiting 5 minutes to retry an upgrade that
        // did nothing helps nobody.
        if succeeded {
            let mut last = state_clone.last_update.lock().await;
            *last = Some(Instant::now());
        }
    });

    let stream = ReceiverStream::new(rx).map(|event| {
        let json = serde_json::to_string(&event).unwrap_or_else(|_| "{}".into());
        Ok(Event::default().data(json))
    });

    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    /// Requests go through the real router. The state says an update is
    /// already running, so a request that gets past the guard answers 409
    /// and never spawns an upgrade on the machine running the tests.
    async fn upgrade_request(headers: &[(&str, &str)]) -> StatusCode {
        let state = AppState {
            http: reqwest::Client::new(),
            last_update: Arc::new(Mutex::new(None)),
            update_running: Arc::new(Mutex::new(true)),
            releases: releases::ReleaseCache::default(),
            usage: Arc::new(ui_usage::Store::in_dir(
                std::env::temp_dir().join("cu-unused"),
            )),
        };
        let mut req = Request::builder().uri("/api/update/stream");
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        router(state)
            .oneshot(req.body(Body::empty()).unwrap())
            .await
            .unwrap()
            .status()
    }

    #[tokio::test]
    async fn the_stream_endpoint_refuses_a_cross_site_request() {
        let status = upgrade_request(&[
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-mode", "navigate"),
        ])
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn the_stream_endpoint_refuses_a_link_opened_from_another_app() {
        let status =
            upgrade_request(&[("sec-fetch-site", "none"), ("sec-fetch-mode", "navigate")]).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn the_dashboard_eventsource_gets_past_the_guard() {
        let status = upgrade_request(&[
            ("sec-fetch-site", "same-origin"),
            ("sec-fetch-mode", "cors"),
        ])
        .await;
        assert_eq!(
            status,
            StatusCode::CONFLICT,
            "past the guard, stopped by the running-update check"
        );
    }
}
