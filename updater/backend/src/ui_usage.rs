//! The dashboard's usage log (companion-updater#84, fleet rule
//! airuleset#1450 "UI usage data drives UI layout").
//!
//! The dashboard records every use of every control generically (the
//! frontend's `usage.rs`: one capture-phase listener per kind, keyed on the
//! nearest `data-testid`) and sends it here. The owner judges from
//! [`SUMMARY_PATH`] which controls are used before one is added or removed.
//!
//! - `POST /api/ui-usage` takes one batch `{"events": [{ts_ms, page, control,
//!   kind}]}` ([`parse_batch`]: typed, bounded, never `serde_json::Value`).
//!   The body is read as bytes whatever its content type, because the
//!   dashboard sends by `navigator.sendBeacon`, whose string body is
//!   `text/plain`. A refused batch is a 400 with [`BATCH_REFUSAL`] and
//!   nothing written; a stored one is a 204.
//! - `GET /api/ui-usage/summary?days=N` (1..=400, default 400): per page,
//!   control and kind the count, the distinct days used (the rig's local
//!   calendar), the first and the last use. The updater has no live window,
//!   so there is no "used while live" column.
//! - The store is an append-only JSON-lines file in the unit's
//!   `StateDirectory` ([`Store`]), pruned to [`RETENTION_DAYS`] at startup
//!   and daily ([`spawn_pruner`]). The volume is a few events a day on one
//!   page; the store is this one type if that ever changes. The file never
//!   grows past [`MAX_FILE_BYTES`] (the LAN path has no login, and the
//!   service writes as root onto the rig's system disk): a batch that would
//!   is refused with a 507.
//! - The POST sits behind [`crate::guard::reject_cross_site`]: another site
//!   cannot write into the statistics through a logged-in browser. The
//!   summary is a read the owner opens by URL (a navigation), so it is not
//!   guarded; another site cannot read it without CORS.
//! - The frontend keeps copies of [`INGEST_PATH`] and [`MAX_TEXT_CHARS`]
//!   (`frontend/src/usage.rs`): change both together.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write as _;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::TimeZone as _;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use crate::AppState;

/// Where the dashboard sends its events (POST).
pub const INGEST_PATH: &str = "/api/ui-usage";

/// The read endpoint (GET, `?days=N`).
pub const SUMMARY_PATH: &str = "/api/ui-usage/summary";

/// At most this many events in one batch.
pub const MAX_EVENTS: usize = 200;

/// A page or a control is at most this many characters (not bytes).
pub const MAX_TEXT_CHARS: usize = 120;

/// How long the log is kept, in days: a yearly action still shows.
pub const RETENTION_DAYS: u32 = 400;

/// The largest body the ingest route reads (200 events of 120-character
/// fields stay far below it).
pub const MAX_BODY_BYTES: usize = 128 * 1024;

const DAY_MS: i64 = 86_400_000;

/// The file in the state directory.
const FILE_NAME: &str = "ui-usage.jsonl";

/// The largest the log may grow (about 100 000 events, decades of this
/// dashboard's real use).
pub const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;

/// The 507 text of a batch the full log cannot take.
pub const FULL_REFUSAL: &str = "the ui usage log is full; nothing written";

/// The guard's 403 text for a usage batch from another site.
const CROSS_SITE_REFUSAL: &str = "Usage events can only be sent from the dashboard itself.";

/// The 400 text of a batch that is not taken (never echoes the body).
pub const BATCH_REFUSAL: &str =
    "a usage batch is {\"events\": [{\"ts_ms\", \"page\", \"control\", \
     \"kind\"}]}: at most 200 events, ts_ms not negative, page and control at most 120 \
     characters each, kind click, change, submit or page";

/// The 400 text of a `days` that is not 1..=400 (never echoes the value).
pub const DAYS_REFUSAL: &str = "days must be a whole number from 1 to 400";

/// What the person did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UsageKind {
    Click,
    Change,
    Submit,
    /// The dashboard was opened (and visible).
    Page,
}

impl UsageKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Click => "click",
            Self::Change => "change",
            Self::Submit => "submit",
            Self::Page => "page",
        }
    }
}

/// One recorded use.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageEvent {
    /// When, by the browser's clock (UTC unix ms), capped at the server's.
    pub ts_ms: i64,
    /// The dashboard's path (`/`).
    pub page: String,
    /// The nearest `data-testid`, else `<tag>`; empty for a page view.
    pub control: String,
    pub kind: UsageKind,
}

/// One POST of the dashboard.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageBatch {
    pub events: Vec<UsageEvent>,
}

fn too_long(text: &str) -> bool {
    text.chars().count() > MAX_TEXT_CHARS
}

/// The server's read of a POST body at `now_ms`: the typed batch, checked,
/// each stamp capped at `now_ms` (a use cannot come after its arrival; a
/// stamp years ahead would otherwise sit in every window and never be
/// pruned).
pub fn parse_batch(body: &[u8], now_ms: i64) -> Result<UsageBatch, &'static str> {
    let mut batch: UsageBatch = serde_json::from_slice(body).map_err(|_| BATCH_REFUSAL)?;
    if batch.events.len() > MAX_EVENTS
        || batch
            .events
            .iter()
            .any(|e| e.ts_ms < 0 || too_long(&e.page) || too_long(&e.control))
    {
        return Err(BATCH_REFUSAL);
    }
    for event in &mut batch.events {
        event.ts_ms = event.ts_ms.min(now_ms);
    }
    Ok(batch)
}

/// The summary's window in days: absent = all of it, else 1..=400.
pub fn parse_days(raw: Option<&str>) -> Result<u32, &'static str> {
    match raw {
        None => Ok(RETENTION_DAYS),
        Some(text) => match text.trim().parse::<u32>() {
            Ok(days) if (1..=RETENTION_DAYS).contains(&days) => Ok(days),
            _ => Err(DAYS_REFUSAL),
        },
    }
}

/// The first instant of a window of `days` ending at `now_ms`.
pub fn window_start(now_ms: i64, days: u32) -> i64 {
    now_ms - i64::from(days) * DAY_MS
}

/// One control on one page, one kind, over the window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageRow {
    pub page: String,
    pub control: String,
    pub kind: String,
    pub count: i64,
    /// Distinct days with a use, by the rig's local calendar.
    pub days_used: i64,
    pub first_ms: i64,
    pub last_ms: i64,
}

/// `GET /api/ui-usage/summary`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageSummary {
    pub now_ms: i64,
    pub days: u32,
    pub from_ms: i64,
    /// Every event in the window.
    pub events: i64,
    /// The oldest event in the window.
    pub first_ms: Option<i64>,
    /// Most used first; ties by page, control, kind.
    pub rows: Vec<UsageRow>,
    /// The log's size now and its cap ([`MAX_FILE_BYTES`]): at the cap new
    /// uses are refused (507) until old ones age out, so a full log shows
    /// here, not only as counts that stop growing.
    pub log_bytes: u64,
    pub log_max_bytes: u64,
}

/// The local calendar day of `ts_ms` on this rig.
fn local_day(ts_ms: i64) -> Option<chrono::NaiveDate> {
    chrono::Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|t| t.date_naive())
}

/// The summary of `events` over `from_ms..=now_ms`.
pub fn summarize(events: &[UsageEvent], now_ms: i64, days: u32) -> UsageSummary {
    struct Acc {
        count: i64,
        days: BTreeSet<chrono::NaiveDate>,
        first_ms: i64,
        last_ms: i64,
    }
    let from_ms = window_start(now_ms, days);
    let mut groups: BTreeMap<(String, String, UsageKind), Acc> = BTreeMap::new();
    for e in events
        .iter()
        .filter(|e| e.ts_ms >= from_ms && e.ts_ms <= now_ms)
    {
        let acc = groups
            .entry((e.page.clone(), e.control.clone(), e.kind))
            .or_insert(Acc {
                count: 0,
                days: BTreeSet::new(),
                first_ms: e.ts_ms,
                last_ms: e.ts_ms,
            });
        acc.count += 1;
        if let Some(day) = local_day(e.ts_ms) {
            acc.days.insert(day);
        }
        acc.first_ms = acc.first_ms.min(e.ts_ms);
        acc.last_ms = acc.last_ms.max(e.ts_ms);
    }
    let mut rows: Vec<UsageRow> = groups
        .into_iter()
        .map(|((page, control, kind), acc)| UsageRow {
            page,
            control,
            kind: kind.as_str().to_string(),
            count: acc.count,
            days_used: i64::try_from(acc.days.len()).unwrap_or(i64::MAX),
            first_ms: acc.first_ms,
            last_ms: acc.last_ms,
        })
        .collect();
    // Stable sort: the BTreeMap order (page, control, kind) breaks ties.
    rows.sort_by_key(|r| std::cmp::Reverse(r.count));
    UsageSummary {
        now_ms,
        days,
        from_ms,
        events: rows.iter().map(|r| r.count).sum(),
        first_ms: rows.iter().map(|r| r.first_ms).min(),
        rows,
        log_bytes: 0,
        log_max_bytes: MAX_FILE_BYTES,
    }
}

/// The append-only JSON-lines log, one event per line. One lock serialises
/// every append, read and prune.
#[derive(Debug)]
pub struct Store {
    path: PathBuf,
    max_bytes: u64,
    lock: Mutex<()>,
}

/// Why an append was not stored.
#[derive(Debug)]
pub enum AppendError {
    /// The log would grow past its cap; nothing was written.
    Full,
    Io(std::io::Error),
}

impl From<std::io::Error> for AppendError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

impl Store {
    /// The store in `dir` (created on the first write).
    pub fn in_dir(dir: impl Into<PathBuf>) -> Self {
        Self {
            path: dir.into().join(FILE_NAME),
            max_bytes: MAX_FILE_BYTES,
            lock: Mutex::new(()),
        }
    }

    /// The same store with another size cap (tests).
    #[cfg(test)]
    pub fn with_max_bytes(mut self, max_bytes: u64) -> Self {
        self.max_bytes = max_bytes;
        self
    }

    /// The store in the unit's `StateDirectory`.
    pub fn in_state_dir() -> Self {
        Self::in_dir(crate::update::state_dir())
    }

    /// Append `events`, all in one write; refused whole when the log would
    /// grow past its cap.
    pub async fn append(&self, events: &[UsageEvent]) -> Result<(), AppendError> {
        let mut text = String::new();
        for e in events {
            text.push_str(&serde_json::to_string(e).map_err(std::io::Error::other)?);
            text.push('\n');
        }
        let _held = self.lock.lock().await;
        let path = self.path.clone();
        let max_bytes = self.max_bytes;
        tokio::task::spawn_blocking(move || -> Result<(), AppendError> {
            let mut text = text;
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let mut file = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .read(true)
                .open(&path)?;
            // A write torn by a power cut leaves a line with no end: start
            // on a new line, or the first event here would merge into it.
            if ends_without_newline(&mut file)? {
                text.insert(0, '\n');
            }
            let size = file.metadata()?.len();
            if size + text.len() as u64 > max_bytes {
                return Err(AppendError::Full);
            }
            file.write_all(text.as_bytes())?;
            Ok(())
        })
        .await
        .map_err(|e| AppendError::Io(std::io::Error::other(e)))?
    }

    /// The cap the log never grows past.
    pub fn max_bytes(&self) -> u64 {
        self.max_bytes
    }

    /// The log's size in bytes (0 when it does not exist yet).
    pub async fn size_bytes(&self) -> std::io::Result<u64> {
        let _held = self.lock.lock().await;
        match tokio::fs::metadata(&self.path).await {
            Ok(meta) => Ok(meta.len()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(0),
            Err(e) => Err(e),
        }
    }

    /// Every stored event. A missing file is an empty log; a line that does
    /// not parse (a write torn by a power cut, even inside a multi-byte
    /// character) is skipped and logged.
    pub async fn read_all(&self) -> std::io::Result<Vec<UsageEvent>> {
        let _held = self.lock.lock().await;
        Ok(self.read_unlocked().await?.0)
    }

    /// The events and the number of unreadable lines skipped. Read as bytes
    /// and parsed line by line, so one bad byte costs one line, never the
    /// whole log.
    async fn read_unlocked(&self) -> std::io::Result<(Vec<UsageEvent>, usize)> {
        let bytes = match tokio::fs::read(&self.path).await {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((vec![], 0)),
            Err(e) => return Err(e),
        };
        let mut events = Vec::new();
        let mut skipped = 0usize;
        for line in bytes
            .split(|b| *b == b'\n')
            .filter(|l| !l.trim_ascii().is_empty())
        {
            match serde_json::from_slice::<UsageEvent>(line) {
                Ok(e) => events.push(e),
                Err(_) => skipped += 1,
            }
        }
        if skipped > 0 {
            tracing::warn!(skipped, path = %self.path.display(), "ui usage: unreadable lines skipped");
        }
        Ok((events, skipped))
    }

    /// Drop every event older than `cutoff_ms` and every unreadable line
    /// (temp file, fsync, rename: a power cut leaves either the old or the
    /// new log). The number of lines dropped.
    pub async fn prune(&self, cutoff_ms: i64) -> std::io::Result<usize> {
        let _held = self.lock.lock().await;
        let (events, unreadable) = self.read_unlocked().await?;
        let kept: Vec<&UsageEvent> = events.iter().filter(|e| e.ts_ms >= cutoff_ms).collect();
        let dropped = events.len() - kept.len() + unreadable;
        if dropped == 0 {
            return Ok(0);
        }
        let mut text = String::new();
        for e in kept {
            text.push_str(&serde_json::to_string(e).map_err(std::io::Error::other)?);
            text.push('\n');
        }
        let tmp = self.path.with_extension("jsonl.tmp");
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            let mut file = std::fs::File::create(&tmp)?;
            file.write_all(text.as_bytes())?;
            file.sync_all()?;
            std::fs::rename(&tmp, &path)?;
            if let Some(dir) = path.parent() {
                std::fs::File::open(dir)?.sync_all()?;
            }
            Ok(())
        })
        .await
        .map_err(std::io::Error::other)??;
        Ok(dropped)
    }
}

/// Whether `file` has content whose last byte is not a newline.
fn ends_without_newline(file: &mut std::fs::File) -> std::io::Result<bool> {
    use std::io::{Read as _, Seek as _, SeekFrom};
    if file.metadata()?.len() == 0 {
        return Ok(false);
    }
    file.seek(SeekFrom::End(-1))?;
    let mut last = [0u8; 1];
    file.read_exact(&mut last)?;
    Ok(last[0] != b'\n')
}

/// Prune to [`RETENTION_DAYS`] now and then once a day, for the process's
/// life.
pub fn spawn_pruner(store: Arc<Store>) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(86_400));
        loop {
            tick.tick().await;
            let cutoff = window_start(chrono::Utc::now().timestamp_millis(), RETENTION_DAYS);
            match store.prune(cutoff).await {
                Ok(0) => tracing::debug!("ui usage: nothing to prune"),
                Ok(n) => tracing::info!(dropped = n, "ui usage: pruned events older than 400 days"),
                Err(e) => tracing::warn!(error = %e, "ui usage: prune failed"),
            }
        }
    });
}

/// `POST /api/ui-usage`.
pub async fn post_ui_usage(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(refused) = crate::guard::reject_cross_site(&headers, CROSS_SITE_REFUSAL) {
        return refused.into_response();
    }
    let now_ms = chrono::Utc::now().timestamp_millis();
    let batch = match parse_batch(&body, now_ms) {
        Ok(batch) => batch,
        Err(refusal) => {
            tracing::warn!(
                bytes = body.len(),
                "ui usage: a batch was refused, nothing written"
            );
            return (StatusCode::BAD_REQUEST, refusal).into_response();
        }
    };
    match state.usage.append(&batch.events).await {
        Ok(()) => {
            tracing::debug!(
                events = batch.events.len(),
                "ui usage: a batch was recorded"
            );
            StatusCode::NO_CONTENT.into_response()
        }
        Err(AppendError::Full) => {
            tracing::error!(
                events = batch.events.len(),
                max_bytes = MAX_FILE_BYTES,
                "ui usage: the log is full, a batch was refused"
            );
            (StatusCode::INSUFFICIENT_STORAGE, FULL_REFUSAL).into_response()
        }
        Err(AppendError::Io(e)) => {
            tracing::warn!(error = %e, "ui usage: a batch could not be stored");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("the ui usage log could not be written: {e}"),
            )
                .into_response()
        }
    }
}

/// The summary's query, as text: parsed by [`parse_days`], so a refusal
/// never repeats what was sent.
#[derive(Debug, Deserialize)]
pub struct SummaryQuery {
    pub days: Option<String>,
}

/// `GET /api/ui-usage/summary?days=N`.
pub async fn get_ui_usage_summary(
    State(state): State<AppState>,
    Query(query): Query<SummaryQuery>,
) -> Response {
    let days = match parse_days(query.days.as_deref()) {
        Ok(days) => days,
        Err(refusal) => return (StatusCode::BAD_REQUEST, refusal).into_response(),
    };
    let read = async {
        let events = state.usage.read_all().await?;
        let bytes = state.usage.size_bytes().await?;
        Ok::<_, std::io::Error>((events, bytes))
    };
    match read.await {
        Ok((events, bytes)) => {
            let mut summary = summarize(&events, chrono::Utc::now().timestamp_millis(), days);
            summary.log_bytes = bytes;
            summary.log_max_bytes = state.usage.max_bytes();
            Json(summary).into_response()
        }
        Err(e) => {
            tracing::warn!(error = %e, "ui usage: the summary could not be read");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("the ui usage log could not be read: {e}"),
            )
                .into_response()
        }
    }
}

#[cfg(test)]
#[path = "ui_usage_tests.rs"]
mod tests;
