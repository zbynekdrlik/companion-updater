//! The dashboard's usage log (companion-updater#84, fleet rule
//! airuleset#1450): every use of every control is recorded generically, so
//! the owner can judge from data which controls are used.
//!
//! - ONE capture-phase listener on `document` per kind (`click`, `change`):
//!   every control is covered, a new one too, with no code of its own.
//!   Capture phase: the use is recorded before the control's own handler
//!   runs. A form's submit is not listened to: it comes from a click on its
//!   submit button (recorded) or Enter in a field, and its target, the
//!   `<form>`, is no control. The backend still takes the `submit` kind
//!   (songplayer's wire format).
//! - Only a use of a CONTROL ([`CONTROLS`]) is recorded; a click on text or
//!   empty space is not. The control is named by its nearest `data-testid`,
//!   else by its tag as `<tag>`, so a control with no id shows up in the
//!   summary as a gap (the E2E suite fails such a control).
//! - One `page` event per load, once the page is visible (a tab opened in
//!   the background counts when it is first shown).
//! - Each event goes out at once by `navigator.sendBeacon` to
//!   `POST /api/ui-usage` (fire and forget, survives a closed tab). A lost
//!   event is statistics, never an error: nothing is logged or shown.
//! - Nothing is installed in an automated session (`navigator.webdriver`,
//!   which every Playwright run sets) or in a browser with the localStorage
//!   key [`NO_USAGE_KEY`] (any value), for other tools that drive the page.
//!
//! The backend side (bounds, store, summary) is `backend/src/ui_usage.rs`.

use serde::Serialize;
use wasm_bindgen::closure::Closure;
use wasm_bindgen::{JsCast, JsValue};

/// Copy of `backend/src/ui_usage.rs` `INGEST_PATH`: change both together.
const INGEST_PATH: &str = "/api/ui-usage";

/// Everything a person can operate. The E2E suite
/// (`e2e/tests/ui-usage.spec.ts`, `CONTROLS`) checks every match has an id:
/// change both together.
const CONTROLS: &str =
    "button, a[href], input, select, textarea, summary, [role=button], [onclick]";

/// The localStorage key that turns the log off in one browser.
pub const NO_USAGE_KEY: &str = "cu_no_usage";

/// The backend refuses a page or control longer than this (characters);
/// copy of `backend/src/ui_usage.rs` `MAX_TEXT_CHARS`.
const MAX_TEXT_CHARS: usize = 120;

#[derive(Serialize)]
struct UsageEvent {
    ts_ms: i64,
    page: String,
    control: String,
    kind: &'static str,
}

#[derive(Serialize)]
struct UsageBatch {
    events: Vec<UsageEvent>,
}

fn clip(text: &str) -> String {
    text.chars().take(MAX_TEXT_CHARS).collect()
}

/// `navigator.webdriver === true` (web-sys binds no getter for it).
fn automated(window: &web_sys::Window) -> bool {
    js_sys::Reflect::get(&window.navigator(), &JsValue::from_str("webdriver"))
        .ok()
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

fn opted_out(window: &web_sys::Window) -> bool {
    window
        .local_storage()
        .ok()
        .flatten()
        .and_then(|s| s.get_item(NO_USAGE_KEY).ok().flatten())
        .is_some()
}

fn page_path(window: &web_sys::Window) -> String {
    window.location().pathname().unwrap_or_default()
}

/// The control an event on `target` names: `None` when it hit no control,
/// else the control's nearest `data-testid`, else `<tag>`.
fn control_name(target: &web_sys::Element) -> Option<String> {
    let control = target.closest(CONTROLS).ok().flatten()?;
    let testid = control
        .closest("[data-testid]")
        .ok()
        .flatten()
        .and_then(|found| found.get_attribute("data-testid"))
        .filter(|id| !id.is_empty());
    Some(match testid {
        Some(id) => clip(&id),
        None => clip(&format!("<{}>", control.tag_name().to_ascii_lowercase())),
    })
}

fn send(window: &web_sys::Window, control: String, kind: &'static str) {
    let batch = UsageBatch {
        events: vec![UsageEvent {
            ts_ms: js_sys::Date::now() as i64,
            page: clip(&page_path(window)),
            control,
            kind,
        }],
    };
    if let Ok(body) = serde_json::to_string(&batch) {
        let _ = window
            .navigator()
            .send_beacon_with_opt_str(INGEST_PATH, Some(&body));
    }
}

/// Install the usage log, once, from `App` (whose root never unmounts, so
/// the listeners live for the page's life).
pub fn install() {
    let Some(window) = web_sys::window() else {
        return;
    };
    if automated(&window) || opted_out(&window) {
        return;
    }
    let Some(document) = window.document() else {
        return;
    };
    for kind in ["click", "change"] {
        let win = window.clone();
        let listener = Closure::<dyn FnMut(web_sys::Event)>::new(move |ev: web_sys::Event| {
            let Some(target) = ev
                .target()
                .and_then(|t| t.dyn_into::<web_sys::Element>().ok())
            else {
                return;
            };
            if let Some(control) = control_name(&target) {
                send(&win, control, kind);
            }
        });
        let _ = document.add_event_listener_with_callback_and_bool(
            kind,
            listener.as_ref().unchecked_ref(),
            true,
        );
        listener.forget();
    }
    if !document.hidden() {
        send(&window, String::new(), "page");
        return;
    }
    // Opened in the background: the view counts when it is first shown.
    let owed = std::rc::Rc::new(std::cell::Cell::new(true));
    let doc = document.clone();
    let on_visibility = Closure::<dyn FnMut(web_sys::Event)>::new(move |_ev: web_sys::Event| {
        if owed.get() && !doc.hidden() {
            owed.set(false);
            send(&window, String::new(), "page");
        }
    });
    let _ = document.add_event_listener_with_callback(
        "visibilitychange",
        on_visibility.as_ref().unchecked_ref(),
    );
    on_visibility.forget();
}
