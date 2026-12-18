use super::*;
use axum::body::Body;
use axum::http::Request;
use tower::ServiceExt;

/// A test directory of its own under the system temp dir, removed on drop.
struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cu-ui-usage-{name}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn state_with(dir: &TempDir) -> AppState {
    AppState {
        http: reqwest::Client::new(),
        last_update: Arc::new(Mutex::new(None)),
        update_running: Arc::new(Mutex::new(false)),
        releases: crate::releases::ReleaseCache::default(),
        usage: Arc::new(Store::in_dir(&dir.0)),
    }
}

async fn send(state: &AppState, req: Request<Body>) -> (StatusCode, String) {
    let resp = crate::router(state.clone()).oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

fn post(body: &str, content_type: &str) -> Request<Body> {
    Request::post(INGEST_PATH)
        .header("content-type", content_type)
        .body(Body::from(body.to_string()))
        .unwrap()
}

fn get(uri: &str) -> Request<Body> {
    Request::get(uri).body(Body::empty()).unwrap()
}

fn event(ts_ms: i64, control: &str, kind: &str) -> String {
    format!(r#"{{"ts_ms":{ts_ms},"page":"/","control":"{control}","kind":"{kind}"}}"#)
}

fn batch(events: &[String]) -> String {
    format!(r#"{{"events":[{}]}}"#, events.join(","))
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// `k` ms after 12:00 UTC, `days_ago` whole days ago. Time zones are at
/// most 14 h off UTC in whole quarter hours, so a block of a few ms after
/// noon UTC never contains a local midnight (at ±12 h noon IS midnight, and
/// `k >= 0` keeps the block after it): distinct days count the same in
/// every time zone the test runs in.
fn noon(days_ago: i64, k: i64) -> i64 {
    (now_ms() / DAY_MS - days_ago) * DAY_MS + 12 * 3_600_000 + k
}

async fn summary(state: &AppState, query: &str) -> UsageSummary {
    let (status, body) = send(state, get(&format!("{SUMMARY_PATH}{query}"))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    serde_json::from_str(&body).unwrap()
}

fn row<'a>(s: &'a UsageSummary, control: &str, kind: &str) -> &'a UsageRow {
    s.rows
        .iter()
        .find(|r| r.control == control && r.kind == kind)
        .unwrap_or_else(|| panic!("no row {control} {kind} in {:?}", s.rows))
}

#[tokio::test]
async fn a_beacon_batch_is_stored_and_summarised_per_control() {
    let dir = TempDir::new("beacon");
    let state = state_with(&dir);
    let body = batch(&[
        event(noon(3, 0), "refresh-button", "click"),
        event(noon(3, 1), "refresh-button", "click"),
        event(noon(1, 0), "refresh-button", "click"),
        event(noon(2, 0), "update-button", "click"),
        event(noon(2, 1), "", "page"),
    ]);
    // sendBeacon's string body arrives as text/plain.
    let (status, text) = send(&state, post(&body, "text/plain;charset=UTF-8")).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{text}");

    let s = summary(&state, "").await;
    assert_eq!(s.days, RETENTION_DAYS);
    assert_eq!(s.events, 5);
    assert_eq!(s.first_ms, Some(noon(3, 0)));
    assert_eq!(s.rows.len(), 3);
    // Most used first.
    assert_eq!(s.rows[0].control, "refresh-button");
    let refresh = row(&s, "refresh-button", "click");
    assert_eq!(refresh.page, "/");
    assert_eq!(refresh.count, 3);
    assert_eq!(refresh.days_used, 2);
    assert_eq!(refresh.first_ms, noon(3, 0));
    assert_eq!(refresh.last_ms, noon(1, 0));
    let update = row(&s, "update-button", "click");
    assert_eq!((update.count, update.days_used), (1, 1));
    assert_eq!(row(&s, "", "page").count, 1);
}

#[tokio::test]
async fn batches_add_up_across_posts() {
    let dir = TempDir::new("add");
    let state = state_with(&dir);
    for _ in 0..3 {
        let body = batch(&[event(noon(0, 0), "refresh-button", "click")]);
        assert_eq!(
            send(&state, post(&body, "application/json")).await.0,
            StatusCode::NO_CONTENT
        );
    }
    assert_eq!(
        row(&summary(&state, "").await, "refresh-button", "click").count,
        3
    );
}

#[tokio::test]
async fn the_window_counts_only_its_days() {
    let dir = TempDir::new("window");
    let state = state_with(&dir);
    let body = batch(&[
        event(noon(10, 0), "refresh-button", "click"),
        event(noon(1, 0), "refresh-button", "click"),
    ]);
    send(&state, post(&body, "application/json")).await;
    let s = summary(&state, "?days=5").await;
    assert_eq!(s.days, 5);
    assert_eq!(s.from_ms, s.now_ms - 5 * DAY_MS);
    assert_eq!(s.events, 1);
    assert_eq!(row(&s, "refresh-button", "click").first_ms, noon(1, 0));
}

#[tokio::test]
async fn a_stamp_ahead_of_the_server_is_stored_at_the_server_clock() {
    let dir = TempDir::new("ahead");
    let state = state_with(&dir);
    let before = now_ms();
    let body = batch(&[event(before + 365 * DAY_MS, "refresh-button", "click")]);
    send(&state, post(&body, "application/json")).await;
    let after = now_ms();
    let stored = state.usage.read_all().await.unwrap();
    assert_eq!(stored.len(), 1);
    assert!(stored[0].ts_ms >= before && stored[0].ts_ms <= after);
}

#[tokio::test]
async fn a_bad_batch_is_refused_whole_and_writes_nothing() {
    let dir = TempDir::new("refuse");
    let state = state_with(&dir);
    let long = "x".repeat(MAX_TEXT_CHARS + 1);
    let too_many: Vec<String> = (0..=MAX_EVENTS)
        .map(|i| event(noon(0, i as i64), "refresh-button", "click"))
        .collect();
    let bad = [
        "not json".to_string(),
        batch(&[event(-1, "refresh-button", "click")]),
        batch(&[event(noon(0, 0), &long, "click")]),
        batch(&[event(noon(0, 0), "refresh-button", "hover")]),
        batch(&too_many),
        // A good event beside a bad one: nothing of the batch is kept.
        batch(&[
            event(noon(0, 0), "refresh-button", "click"),
            event(-5, "x", "click"),
        ]),
    ];
    for body in bad {
        let (status, text) = send(&state, post(&body, "application/json")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(text, BATCH_REFUSAL);
    }
    assert!(state.usage.read_all().await.unwrap().is_empty());
}

#[test]
fn the_bounds_are_inclusive() {
    let at_max: Vec<String> = (0..MAX_EVENTS)
        .map(|i| event(i as i64, &"c".repeat(MAX_TEXT_CHARS), "click"))
        .collect();
    assert_eq!(
        parse_batch(batch(&at_max).as_bytes(), 1_000)
            .unwrap()
            .events
            .len(),
        MAX_EVENTS
    );
    // Characters, not bytes: 120 two-byte characters are taken.
    let wide = batch(&[event(0, &"č".repeat(MAX_TEXT_CHARS), "change")]);
    assert!(parse_batch(wide.as_bytes(), 1_000).is_ok());
    assert!(parse_batch(batch(&[event(0, "x", "submit")]).as_bytes(), 1_000).is_ok());
}

#[tokio::test]
async fn a_days_out_of_range_is_refused() {
    let dir = TempDir::new("days");
    let state = state_with(&dir);
    for q in ["0", "401", "-1", "abc", "1.5"] {
        let (status, text) = send(&state, get(&format!("{SUMMARY_PATH}?days={q}"))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "days={q}");
        assert_eq!(text, DAYS_REFUSAL);
    }
    assert_eq!(summary(&state, "?days=1").await.days, 1);
    assert_eq!(summary(&state, "?days=400").await.days, 400);
}

#[tokio::test]
async fn an_empty_log_answers_an_empty_summary() {
    let dir = TempDir::new("empty");
    let s = summary(&state_with(&dir), "").await;
    assert_eq!((s.events, s.first_ms, s.rows.len()), (0, None, 0));
    assert_eq!((s.log_bytes, s.log_max_bytes), (0, MAX_FILE_BYTES));
}

#[tokio::test]
async fn another_site_cannot_write_into_the_log() {
    let dir = TempDir::new("cross");
    let state = state_with(&dir);
    let body = batch(&[event(noon(0, 0), "refresh-button", "click")]);
    let req = Request::post(INGEST_PATH)
        .header("sec-fetch-site", "cross-site")
        .header("sec-fetch-mode", "no-cors")
        .body(Body::from(body))
        .unwrap();
    let (status, text) = send(&state, req).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(text, CROSS_SITE_REFUSAL);
    assert!(state.usage.read_all().await.unwrap().is_empty());
}

#[tokio::test]
async fn the_owner_can_open_the_summary_by_url() {
    // A typed URL or bookmark is a top-level navigation over the public
    // HTTPS name; the read changes nothing, so it is not guarded.
    let dir = TempDir::new("navigate");
    let state = state_with(&dir);
    let req = Request::get(SUMMARY_PATH)
        .header("sec-fetch-site", "none")
        .header("sec-fetch-mode", "navigate")
        .body(Body::empty())
        .unwrap();
    assert_eq!(send(&state, req).await.0, StatusCode::OK);
}

#[tokio::test]
async fn a_body_over_the_limit_is_refused_and_writes_nothing() {
    let dir = TempDir::new("limit");
    let state = state_with(&dir);
    let pad = " ".repeat(MAX_BODY_BYTES);
    let body = format!(
        "{}{pad}",
        batch(&[event(noon(0, 0), "refresh-button", "click")])
    );
    let (status, _) = send(&state, post(&body, "application/json")).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(state.usage.read_all().await.unwrap().is_empty());
}

#[tokio::test]
async fn a_full_log_refuses_the_batch_whole() {
    let dir = TempDir::new("full");
    let mut state = state_with(&dir);
    let one = batch(&[event(noon(0, 0), "refresh-button", "click")]);
    // Room for exactly two stored lines.
    let line = serde_json::to_string(&parse_batch(one.as_bytes(), now_ms()).unwrap().events[0])
        .unwrap()
        .len() as u64
        + 1;
    state.usage = Arc::new(Store::in_dir(&dir.0).with_max_bytes(2 * line));
    for _ in 0..2 {
        assert_eq!(
            send(&state, post(&one, "text/plain")).await.0,
            StatusCode::NO_CONTENT
        );
    }
    let (status, text) = send(&state, post(&one, "text/plain")).await;
    assert_eq!(status, StatusCode::INSUFFICIENT_STORAGE);
    assert_eq!(text, FULL_REFUSAL);
    assert_eq!(state.usage.read_all().await.unwrap().len(), 2);
    // The summary shows the log at its cap.
    let full = summary(&state, "").await;
    assert_eq!((full.log_bytes, full.log_max_bytes), (2 * line, 2 * line));
}

#[tokio::test]
async fn the_dashboard_beacon_gets_past_the_guard() {
    let dir = TempDir::new("same");
    let state = state_with(&dir);
    let req = Request::post(INGEST_PATH)
        .header("sec-fetch-site", "same-origin")
        .header("sec-fetch-mode", "no-cors")
        .body(Body::from(batch(&[event(
            noon(0, 0),
            "refresh-button",
            "click",
        )])))
        .unwrap();
    assert_eq!(send(&state, req).await.0, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn a_torn_line_is_skipped_and_the_rest_still_counts() {
    let dir = TempDir::new("torn");
    let state = state_with(&dir);
    send(
        &state,
        post(
            &batch(&[event(noon(0, 0), "refresh-button", "click")]),
            "text/plain",
        ),
    )
    .await;
    let path = dir.0.join(FILE_NAME);
    let mut text = std::fs::read_to_string(&path).unwrap();
    text.push_str("{\"ts_ms\":12,\"pa");
    std::fs::write(&path, text).unwrap();
    // The next append must start on a new line, or its first event would
    // merge with the torn fragment into one unreadable line.
    send(
        &state,
        post(
            &batch(&[event(noon(0, 1), "refresh-button", "click")]),
            "text/plain",
        ),
    )
    .await;
    let s = summary(&state, "").await;
    assert_eq!(row(&s, "refresh-button", "click").count, 2);
}

#[tokio::test]
async fn prune_keeps_the_cutoff_and_drops_older() {
    let dir = TempDir::new("prune");
    let store = Store::in_dir(&dir.0);
    let events: Vec<UsageEvent> = [99, 100, 101]
        .into_iter()
        .map(|ts_ms| UsageEvent {
            ts_ms,
            page: "/".into(),
            control: "refresh-button".into(),
            kind: UsageKind::Click,
        })
        .collect();
    store.append(&events).await.unwrap();
    assert_eq!(store.prune(100).await.unwrap(), 1);
    let left: Vec<i64> = store
        .read_all()
        .await
        .unwrap()
        .iter()
        .map(|e| e.ts_ms)
        .collect();
    assert_eq!(left, vec![100, 101]);
    assert_eq!(store.prune(100).await.unwrap(), 0);
    assert!(!dir.0.join("ui-usage.jsonl.tmp").exists());
}

#[tokio::test]
async fn a_write_cut_inside_a_multibyte_character_costs_one_line() {
    let dir = TempDir::new("utf8");
    let state = state_with(&dir);
    send(
        &state,
        post(
            &batch(&[event(noon(0, 0), "refresh-button", "click")]),
            "text/plain",
        ),
    )
    .await;
    let path = dir.0.join(FILE_NAME);
    let mut bytes = std::fs::read(&path).unwrap();
    // The first byte of `č` (0xC4 0x8D), then the power went.
    bytes.extend_from_slice(b"{\"ts_ms\":1,\"page\":\"/\",\"control\":\"\xc4");
    std::fs::write(&path, bytes).unwrap();
    send(
        &state,
        post(
            &batch(&[event(noon(0, 1), "refresh-button", "click")]),
            "text/plain",
        ),
    )
    .await;
    let s = summary(&state, "").await;
    assert_eq!(row(&s, "refresh-button", "click").count, 2);
    // The daily prune heals the file: the bad line is gone, the rest kept.
    assert_eq!(state.usage.prune(0).await.unwrap(), 1);
    assert!(std::str::from_utf8(&std::fs::read(&path).unwrap()).is_ok());
    assert_eq!(state.usage.read_all().await.unwrap().len(), 2);
}

#[test]
fn days_parse() {
    assert_eq!(parse_days(None), Ok(RETENTION_DAYS));
    assert_eq!(parse_days(Some("7")), Ok(7));
    assert_eq!(parse_days(Some("0")), Err(DAYS_REFUSAL));
    assert_eq!(parse_days(Some("401")), Err(DAYS_REFUSAL));
}
