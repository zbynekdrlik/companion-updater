---
paths:
  - "updater/**"
  - "deploy.sh"
  - "host/**"
---

# companion-updater — mechanics and traps

## `update.sh` exits 0 when it installs NOTHING

`/usr/local/src/companionpi/update.sh stable` runs a version picker and, if the
picker writes no `/tmp/companion-version-selection`, prints `Skipping update`
and exits **0**. The picker prints `No matching stable build was found!` (also
exit 0) when its version whitelist rejects every published build.

**Exit status can never be the success signal.** Success = the version in
`/opt/companion/package.json` went UP. Anything else — unchanged, unreadable,
backwards — is an error. This is what `classify_outcome()` in
`updater/backend/src/update.rs` exists for; do not weaken it.

## The companion-pi checkout must be `git pull`ed FIRST

The picker lives in the checkout, and the checkout pins which Companion majors
it will install (the Apr 2026 copy whitelisted `^3 || ^4`, so it silently
refused every 5.x build). Upstream's own `companion-update` wrapper pulls
before running `update.sh`; anything that calls `update.sh` directly must do the
same, or it will install nothing forever with no visible error.

Upstream also rewrote the picker from `update-prompt/main.js` (node/yarn) to
`update-prompt/main.py` (python3) — do not assume the local file layout.

## Companion must be STOPPED across `update.sh`

`update.sh` does `rm -Rf /opt/companion` and re-extracts. Stop the service
first, start it after — and guarantee the start on every path. `CompanionDownGuard`
restarts it from `Drop` and leaves a marker in the state directory that
`reconcile_companion_state()` acts on at the next startup, which is what covers
a `kill -9` or the deploy's `systemctl stop companion-updater` tearing down the
cgroup mid-run. This box is a live A/V rig: leaving Companion down is the worst
possible outcome, worse than a failed update.

## The backend embeds the frontend — build order matters

`static_files.rs` has `include_dir!("$CARGO_MANIFEST_DIR/../frontend/dist")` and
`frontend/dist` is gitignored, so **`trunk build` must run before anything
compiles the backend** — including `cargo clippy` and `cargo test`. A clean
checkout that goes straight to the backend fails with `proc macro panicked …
is not a directory`. `updater/build.sh` and the CI job both do it in that order.

## `deploy.sh` installs the binary BEFORE it triggers the upgrade

Otherwise the currently-installed (old) binary runs the upgrade and a fix to the
upgrade path can never take effect in the deploy that ships it. Keep that order.

## Verifying a deploy

The dashboard shows its own version (`Dashboard: v<semver>` from
`CARGO_PKG_VERSION`, id `updater-version`) — read it from the DOM, not from
curl, and compare with `updater/Cargo.toml`. `/api/status` reports the same
value in `updater_version`.

## Release notes card (#41)

- `GET /api/release-notes` (`backend/src/releases.rs`): GitHub releases of bitfocus/companion, stable only (also no `-` in the tag), newer than installed up to the latest stable Linux build; up to date = the installed version's notes. Bitfocus's packages API has no notes.
- Unauthenticated GitHub = 60 requests/hour/IP: list cached 10 min, a failed fetch blocks retries for 60 s and serves the stale list.
- The frontend sets the notes with `inner_html`, so `render()` escapes raw HTML and rewrites every link/image target outside http(s)/mailto to `#`. Keep both when touching it.
- `cargo fmt --all` reformats files CI never checked (update.rs, safety.rs, ...). Format only the files you changed (`rustfmt --edition 2021 <file>`). `rustfmt main.rs` also formats every module it declares.

## Dashboard usage log (#84)

- Every control use is recorded by `frontend/src/usage.rs` (capture listener per `click`/`change`, named by the nearest `data-testid`, sent by `sendBeacon`); `backend/src/ui_usage.rs` stores it in `/var/lib/companion-updater/ui-usage.jsonl` (400 days, 16 MiB cap → 507) and answers `GET /api/ui-usage/summary?days=N`. Read it over the LAN (`http://<rig>:8081/api/ui-usage/summary`) or the public URL; only the POST is cross-site guarded.
- **A new control needs a `data-testid`**, or E2E `every control … carries a data-testid` fails. `CONTROLS` (what counts as a control) exists in `usage.rs` and in `e2e/tests/ui-usage.spec.ts`: change both.
- Playwright sessions record nothing (`navigator.webdriver`); the positive specs override it. Each live run of the suite on a rig adds 2 `refresh-button` clicks + 3 page views to that rig's statistics (the first ones, 2026-12-18, are deploy-verification traffic).
- E2E locally: port 8081 is taken on dev1, so start the binary with `STATE_DIRECTORY=$(mktemp -d) COMPANION_UPDATER_LISTEN=127.0.0.1:18081 target/debug/companion-updater &`, then `cd updater/e2e && BASE_URL=http://127.0.0.1:18081 npx playwright test`. `@playwright/test` is pinned to 1.64.0 because the box's shared browsers in `/opt/ms-playwright` stop at chromium-1248; never `playwright install` in this account (hook-blocked). Against a rig: `BASE_URL=http://companion.lan:8081`, pp `http://100.101.72.101:8081`.
- CI pins trunk (`v0.22.2`): `version: latest` once fell back to 0.19.1, whose loader makes wasm-bindgen 0.2.130 log a deprecation warning, and the console-clean E2E failed every test.

## Hosts

- `companion.lan` = companion-snv (x86_64), `companion-pp.lan` = the PP rig.
- Companion UI on `:8000`, updater dashboard on `:8081`.
- SSH user `newlevel`, key auth only since 2026-11-20 (airuleset#1385): `ssh -i ~/.ssh/companion_rigs_ed25519 -o IdentitiesOnly=yes newlevel@<rig>`. The key belongs to the `companion-updater` account; its public key is in `~newlevel/.ssh/authorized_keys` on both rigs. The newlevel password still exists but no tool here uses it.

## Time sync

`deploy.sh` step 3 runs `host/ensure-timesync.sh`. It runs `timedatectl set-ntp true` and fails unless the clock reports `NTPSynchronized=yes`. timesyncd was disabled on both rigs out of the box (#19).

Exception (#49): when `dsync.service` is enabled, dsync keeps the clock (PTP) and turns NTP off at its start, so the script changes nothing and logs that. Both rigs ran dsync on 2026-11-20 (`NTP=no` is then correct).

The NTP server comes from DHCP:

- pp uses `10.77.8.1`, its router.
- snv uses `strih.lan` (10.77.9.202), which itself runs about 0.9 s off.

"Synchronised" only means synchronised to that server. Measure the real offset with an SNTP query to `pool.ntp.org`, not with `timedatectl`.

## Backup pusher (#8)

`companion-backup-push.sh` pushes the newest `.companionconfig` across ALL `v*/backups` dirs. Companion writes them only when its scheduled backup rule is on: snv and pp both run "Hourly Backup" (export-json, `0 * * * *`, keep 90) since 2026-11-20. A Companion major bump moves backups to a new `v<major.minor>/backups` dir.

## Satellite guard (#9)

`companion-satellite-watch.service` runs on companion-snv only and watches the
PCs named in its unit (`songs-snv.lan`). Log: `journalctl -u
companion-satellite-watch`. "not answering" = PC off or Satellite not running;
the guard cannot help there. The changing trailing slash in that Satellite's
`wsAddress` is the guard's doing. Remove it all once a Satellite release fixes
bitfocus/companion-satellite#343 and the PC runs it.

## Web UI over Cloudflare (#26)

- **What serves what.**
  - `companion-snv.newlevel.media` and `companion-pp.newlevel.media` serve the Companion UI on `:8000`.
  - `companion-update-snv.newlevel.media` and `companion-update-pp.newlevel.media` serve the updater dashboard on `:8081`.
  - The older alias `companion.newlevel.media` → snv `:8000` also serves the snv Companion UI.
  - `companion.newlevel.media` and `companion-pp.newlevel.media` are both covered by the owner's hand-made Access app "newlevel" (policy "basic"; its own session and cookie settings). The tool only checks that app; it never changes it.
- **Login.** Every Companion host lets in the same people: the owner's reusable Access policy "basic", his "mail security" (the people he named, by e-mail).
  - The managed hosts (companion-snv, companion-update-snv, companion-update-pp) have their own apps with "basic", the same policy as his "newlevel" app (owner 2026-10-22); `plan` notes if "newlevel" ever stops using it.
  - Trade-off: an edit the owner makes to "basic" for another app reaches the managed apps too, the updater dashboards (stop + upgrade Companion) included. `plan`/`apply`/`install-token` refuse a loosened "basic", but only when someone runs them.
  - The tool only checks "basic", never changes it: exactly one policy by that name, `allow`, an include made only of `email` / `email_list` (require/exclude may only narrow it, so they are left to the owner). Anything else stops the run before the first write. `plan` prints how many distinct e-mail addresses and lists it names, never the e-mails.
  - Until 2026-10-22 the tool made its own policy "Companion owner (OTP email) · claude" with a single e-mail, and so refused the other people in "basic". It was deleted by hand once (no app used it). The tool never creates, changes or deletes a policy.
  - One-time PIN by e-mail; the account has no other identity provider and no WARP. Apps carry a 730h session (owner's choice of 2026-10-21; 120 days was offered and declined), but "basic" sets its own 24h, and a policy-level session overrides the app's; `plan` prints a note.
  - One Cloudflare login (team newlevelchurch, 730h organisation session) then opens every app whose policy allows that identity, without another PIN; an app session that ends (24h) is renewed through that login without a PIN.
  - A browser logged in as someone NOT in an app's policy is asked to log in again.
  - The PIN page says it e-mailed a code even for an address the policy does not allow, but sends nothing. "No PIN arrived" usually means the address is not in "basic".
- **Second layer.** Each ingress rule also has `originRequest.access.required` with the app's aud, so cloudflared on the rig itself rejects requests without a valid Access token. That covers a deleted app or a bypass policy. It does NOT cover a loosened allow policy (everyone, any PIN login, email_domain): those logins get a token with the same aud. That is why the policies themselves are checked to name people only.
- **Companion 5 refuses the UI WebSocket from the tunnel unless loopback is a trusted proxy.** Its tRPC upgrade handler rejects (403) a loopback client whose Host is not localhost/loopback, and also any Origin whose host differs from Host. cloudflared connects from loopback with the public Host, so the page loaded, `wss://…/trpc` got 502, and the UI sat on "connecting" while every 302 probe was green. Fix: `trustedProxies: loopback` in `/etc/companion/config.yaml` (launch.sh turns it into `--trusted-proxies`; update.sh's `config-tool init` never overwrites a set value; `config-tool validate` does NOT check the value's format). `host/ensure-companion-proxy.sh` sets it and fails unless a loopback handshake with the public Host and Origin answers 101.
  - It reads the value Companion will get from config-tool `generate`, the snippet launch.sh sources, and never parses the YAML itself. It edits only an unset value, then requires `generate` to read back exactly `loopback`. Probed on companion-pp 2026-10-21:
    - null, empty, `~` and `""` are unset;
    - quotes and comments are dropped;
    - an indented next line is the value;
    - with a duplicate key, the first wins;
    - ANY list (`[x]`, `[]`, `- x`) is a config-tool error, and launch.sh then starts Companion with NO flags (no extra module path).
    The script never restarts onto a file config-tool cannot read.
  - It restarts Companion when it changed the file. It also restarts once, after `validate`, on a 403 when the file already gives loopback: a hand edit, or an earlier run that died, leaves Companion running the older config. A 403 from a Companion it restarted fails at once.
  - Anything failing after its edit puts the old config back (temp file plus mv) and restarts Companion on it. If the restore itself fails, the backup is kept and its path printed.
  - The handshake goes over bash `/dev/tcp` and reads only the status line. A 101 keeps the WebSocket open, so curl would wait out its whole `-m` on every success, and an answer slower than that would read as dead.
  - deploy.sh runs it in step 7, before the tunnel starts, when Companion already has its launch config. It runs again in step 9, after the upgrade (which creates that config on a pre-5.0 rig), whenever this deploy started the tunnel or one is running.
  - Side effect: Companion sees the real client IP from X-Forwarded-For instead of 127.0.0.1.
  - Design trade-off (2026-10-21): trusting loopback switches off Companion's DNS-rebinding guard for a browser running ON the rig. Companion applies that guard only to loopback, so any LAN browser already bypasses it. The alternative, ingress to the rig's LAN name, would tie the tunnel to LAN DNS and addressing. Kept.
- **A 302 probe proves only the login gate.** The real-user check is a browser through the public URL: a temporary Access service token (`non_identity` policy) attached to the managed apps, Chromium sending `CF-Access-Client-Id/Secret` as extra headers, then the policy and token deleted and `plan` re-run clean. The covered hosts (companion-pp, companion.newlevel.media) belong to the owner's app and cannot be tested that way; their Companion is covered by the loopback handshake check.
- **The rig's `cloudflared.service` belongs to the presenter project** (tunnels presenter-prod / presenter-pp).
  - `cloudflared service install <token>` rewrites exactly that unit. That is how the companion tunnels sat dead unnoticed for weeks. Never use it for companion.
  - Companion runs its own `cloudflared-companion.service` (host/): `Restart=always`, DynamicUser, `TUNNEL_TOKEN` in `/etc/cloudflared-companion.env` (root 0600). It also has its own `--config /etc/cloudflared-companion.yml`, so cloudflared never falls back to the presenter's `/etc/cloudflared/config.yml`.
- **The tunnel runs http2, not QUIC (#33).** `protocol: http2` in `host/cloudflared-companion.yml`. On QUIC (the default) the snv tunnel logged 423 `timeout: no recent network activity` in 7 days, each stall flipping its health and sending a mail (12 mails by 10:48 on 2026-10-31), while the presenter tunnel on http2 beside it logged none. Ping stayed at 0 % loss, so a ping does not rule out these stalls. Count mails with `GET /accounts/{acc}/alerting/v3/history` and compare `protocol=` and reconnects per unit in the journal.
- **Cloudflare-side state is code: `host/cloudflare_companion.py`.**
  - `plan` (exit 3 = changes pending), `apply` (re-plans and must end clean), `status` (exit 1 = a tunnel is down).
  - It needs `COMPANION_ALERT_EMAILS` = the outage alert's recipients (see local memory); the alert is part of the desired state. `install-token` needs it too, because it refuses unless `plan` is clean. Who may log in is "basic", not this variable. Never commit e-mail addresses here (public repo).
  - Hostnames another Access app already covers (main domain OR extra destination: companion-pp is a destination of the owner's "newlevel" app) are only checked, never given a second app. A POST for a covered host answers 409. All apps are listed with paging, because a `domain=` filter misses extra destinations.
  - `plan`/`apply` also read the presenter tunnels on the rigs (presenter-prod / presenter-pp, routing `:80` on 2026-10-21; `status` does not). They stop on any of these:
    - a rule reaching `:8000` or `:8081`;
    - anything that can reach any port: `bastion`, `socks-proxy`, or `bastionMode` / `proxyType: socks` on a rule or tunnel-wide;
    - WARP routing;
    - a non-URL service outside the allowlist (`http_status:*`, `hello_world`, `unix:`);
    - a service URL they cannot parse;
    - a neighbour that is missing or managed on the rig.
    Unchecked is not safe: Companion trusts every loopback client, so such a rule would publish it under the presenter's Access.
  - `hosts <rig> [--ui]` prints a rig's hostnames from `TUNNELS` (no token needed); deploy.sh takes them from there, so the tunnel map has one copy.
  - It writes in a safe order: Access apps → alert → ingress → DNS. Every conflict is checked before the first write, so a hostname is never routed before its app exists.
  - The API token comes from `$CF_TOKEN_FILE`. This account has no such key (owner, 2026-12-23, airuleset#1241): `plan`, `apply`, `status` and `install-token` are run by airuleset, ask with a ticket there. `hosts` and `deploy.sh` need no key.
- **Run token.** `install-token <ssh-host>` picks the tunnel from the rig's `hostname` (companion-snv / companion-pp), so the snv token can never land on pp. It refuses unless `plan` is clean (Access in place), checks that the token's `t` is that tunnel, writes it over stdin, and restarts the unit.
- **`deploy.sh` step 7** (after the updater install, so the public dashboard always has its cross-site guard) installs the unit and FAILS when:
  - the token is missing (opt out with `COMPANION_TUNNEL=skip`);
  - the unit dies;
  - or the public URL does not answer `302` to `newlevelchurch.cloudflareaccess.com`.
  A `200` (public without login) stops the tunnel at once. Step 7 (before the tunnel starts) and step 9 (after the upgrade) also fail when Companion refuses the UI WebSocket from the tunnel.
- **Updater dashboard CSRF.** `GET /api/update/stream` stops and upgrades Companion. A link on another site, or one opened from mail or chat, would otherwise ride the Access cookie of anyone in "basic". So the updater answers 403 to `Sec-Fetch-Site: cross-site|same-site` and to any `Sec-Fetch-Mode: navigate` (`updater/backend/src/guard.rs`); router-level tests pin the wiring. Browsers send these headers only to the HTTPS public URLs; the LAN `http://<rig>:8081` has never had authentication. The managed apps also set SameSite=Lax.
- **Outage alert.** The notification "Companion tunnels health · claude" (`tunnel_health_event`, both tunnel ids, NO status filter) e-mails `COMPANION_ALERT_EMAILS` on every health change. The status filter's value format is undocumented, and a wrong value would never fire. Proof that it fires: `GET /accounts/{acc}/alerting/v3/history` after a controlled stop. In history, `policy_id` is the dashed UUID while the policies list gives the same id WITHOUT dashes, so compare them normalised. `alert_body.new_status` is e.g. `TUNNEL_STATUS_TYPE_DOWN` / `TUNNEL_STATUS_TYPE_HEALTHY`. Observed 2026-10-21:
- The DOWN mail went out 3 s after a stop, and HEALTHY 20–25 s after the start.
- A 10-minute outage sent HEALTHY on recovery.
- A deploy (step 7 restarts the unit) sends DOWN + HEALTHY per rig.
- A DOWN for the same tunnel shortly after its previous DOWN alert was not sent: 33 s later, and also 18 min later at the pp deploy. So repeated DOWNs are deduplicated per tunnel for some undocumented window.
- To test it, stop a tunnel that has had no recent DOWN alert, and read the history.
- **Tooling without a Companion upgrade.** `COMPANION_UPGRADE=skip ./deploy.sh` deploys this repo's pieces (udev, time sync, backup pusher, updater, tunnel) and leaves Companion at its version. Without it, step 8 upgrades Companion to the latest stable.
- **Besiedka in MEDIA ON / OFF (snv 22/0/0, 22/0/1).** MEDIA ON sends WOL (MAC 88:AE:DD:06:D7:97) and turns `switch.besiedka_repraky` on; MEDIA OFF ends with `besiedka_repraky` off. MEDIA OFF also turns TELKY (`switch.sonoff_10027f6182`) off right after the speakers and counts it (`x/9 zap.`) since 2026-12-06: MEDIA ON switched it on, but MEDIA OFF never switched it off. Keep the ON and OFF lists symmetric. Never press 4/2/3 from MEDIA ON/OFF: it is a toggle.
- **Besiedka power = the socket only (owner 2026-12-15).** The Besiedka PC is a single-purpose Linux box that may lose power hard, so no SSH shutdown: the `ssh-besiedka` connection was deleted (its `shutdown /s` was a Windows command anyway). Keys: 4/2/3 and 23/3/0 toggle on `$(homeassistant-server:entity.switch.besiedka_repraky.value) == 'on'` (on: socket off; off: socket on, then WOL); 23/1/0 ON = socket on + WOL; 23/2/0 OFF = socket off. All four look like the other socket keys of page 22 row 3 (owner 2026-12-15: "ako ostatne power tlacitka"): feedback `homeassistant-server` `switch_state` `switch.besiedka_repraky` = on, text black + box0 65280. 4/2/3 and 23/3/0 show the watts, `Besiedka\n$(homeassistant-server:entity.sensor.besiedka_repraky_current_consumption.value)\nW`, at font size 24 (30 wraps "Besiedka" and drops the `W`). Backups: `db.sqlite.bak-before-besiedka-20261215`, `db.sqlite.bak-before-besiedka-watts-20261215`.
- **Hall lights ±5 % (snv page 7 "svetla sala", 2026-11-20).** 0/2 `SÁLA -5%` and 0/3 `SÁLA +5%` run the HA scripts `script.svetla_sala_minus5` / `script.svetla_sala_plus5`: `light.turn_on light.svetla_sala` with a templated `brightness_pct` (current ±5, clamped 1-100) and `transition: 1`, mode queued. A fade needs the HA script: the Companion action `adj_light_pct` jumps without a transition. The key text shows `$(homeassistant-server:entity.light.svetla_sala.brightness)` (already in %). HA templates can be checked read-only with `POST /api/template`. SVETLA ALL moved to 2/4.
- **Automatic start scenes and the AUTO marker follow the Presenter countdown (snv, owner 2026-12-31, #130).** Triggers "5min" (300 s left), "1min" (90 s) and "Start Uvitanie" (state `completed`, 0 to -10 s) run on `condition_true`, Sunday and Thursday only; their old timeofday events are disabled, not deleted. "YT FAST auto" keeps fixed times (Sunday 8:30, 9:30, 9:45, Thursday 18:50) but not after that day's countdown has ended. ytfast (14/0/0) sets the countdown (10:00 / 19:00) only when none is running: a countdown set by hand is never overwritten. Presenter: `timer_countdown_state` goes `running` -> `completed`, the remaining seconds then go negative, the target (UTC) stays. Markers on 2/0/0-0/3 and 10/0/0-0/3 and the AUTO key 3/2/0 use the same conditions; only YT FAST's fixed times are repeated there as seconds, so change them with the trigger. pp's triggers of the same names are off. Test an expression without a key: tRPC subscription `preview.expressionStream.watchExpression {controlId:null, expression, isVariableString:false}` with the variables replaced by values. In a Companion expression `+` is numeric only: `'o ' + '18:55'` is `NaN`; use `concat` or a template string.
- **chvaly starts with the first AbleSet song (snv, #86, 2026-12-10).** Trigger "AbleSet prva piesen -> chvaly" (was "AbleSet go live -> chvaly") presses 10/0/4 when AbleSet plays, `previousSongName` contains `golive` and the active song does not start with `MODE`; only while `custom:live == 1` and `custom:scena` is not already `chvaly`. The song has to sit right after `MODE GO LIVE` in the setlist: starting at the second song does not fire it. The trigger "Start Uvitanie" (end of the countdown) does not look at the scene, so it still replaces chvaly when the first song starts earlier.
- **Evening hall lights (after sunset, #86).** Uvitanie (15/0/3) 10 %, chvaly (15/0/4) 7 %, 1:30 MIN (15/0/2) 5 %; 3 % while the sun is up. "Evening" is `$(homeassistant-server:entity.sun.sun.value) == 'below_horizon'` since 2026-12-11 (owner; was `$(internal:time_h) >= 17`). The HA module exposes an entity's state as `.value`, not `.state` (`entity.sun.sun.state` is empty). Each level is an HA scene plus a script `svetla_sala_<n>` with a 1 s fade; create both with `POST /api/config/scene/config/<new ms id>` and `POST /api/config/script/config/svetla_sala_<n>` (copy an existing one, brightness = n * 2.55), which does not touch the lights.
- **What happened during an event (read-only).** Scene times: `journalctl -u companion` lines `Presenter command stage.layout` / `stream_scene_set` (one pair per scene press). Light scripts: HA `/api/history` and `/api/logbook` (the recorder keeps no brightness). Last run of a trigger: MCP `list_triggers` `lastExecuted`. Companion does not log who pressed a key.
- **Scene tyzden (snv 10/2/5, #98, 2026-12-18).** The last scene, after party (copied from 10/2/4 with `gridBatchTransfer copy`, then `scena`, the highlight feedback and the text renamed; party's highlight had checked `cg-manual`, fixed). Also on page 3 "SCÉNY 2" at 0/4 (press + `bank_style` of 10/2/5, copied from party's 3/1/3). Only its zvuk part 17/2/5 acts: fohmixer scene `tyzden`; the owner sets its fader volumes in fohmixer (a scene with no rules answers `{"moved":0}`). The entrance button runs it: HA `script.zbor_prichod` (double press / hold, the ones that switch the speakers on) starts `script.fohmixer_tyzden_pulz`, which turns `input_boolean.fohmixer_tyzden` on for 20 s; Companion trigger "fohmixer tyzden (tlacidlo vstup, #98)" (`condition_true`, check_expression helper `on` and `media_live` `off`) presses 10/2/5. Never trigger on the speakers' switch: ytfast/ytslow switch them on too. Test without touching speakers or lights: run `script.fohmixer_tyzden_pulz`, then read `custom:scena`. fohmixer's `/api/status` needs a login; `POST /api/scene` with the zvuk keys' bearer answers `{scene, moved}`.
- **Presenter stage layout on scene chvaly (snv 14/0/4).** `stage.layout` = `worship-snv` is enabled since 2026-12-10 (owner). It was the only disabled `stage.layout` on page 14. Enable or disable one action with tRPC `controls.entities.setEnabled {controlId, entityLocation, entityId, enabled}`; the MCP has no operation for it.
- **Part pages (resolume 8, cg 9).** Page 8 "resolume" keys carry a `reference` layer and a press to `11/$(this:row)/$(this:column)`, so each key looks like and runs only the Resolume part of that scene. Page 9 "cg" (snv + pp, 2026-11-25) is a copy of page 8 retargeted to page 13 (the CG OBS part); home page 1/0/4 "CG" opens it. A new scene part page = copy page 8 (`gridBatchTransfer copy`), then rewrite every `11/` in the press `location` and the reference layer `location` (`controls.styles.updateOption key "location"`).
- **Do not gate end-of-event actions on `live` (snv page 15).** LIVE OFF (POST) can come before YT SLOW: on Sunday 2026-11-22 Home Assistant logged `media_live` off at 12:24:48 and `script.kaviaren_otvorit` at 12:32:40. So only the café CLOSE (`script.kaviaren_zatvorit` in 15/0/2 and 15/0/3) sits under `custom:live == 1` (2026-11-29); the café OPEN (15/0/0, 15/1/6) always runs, or the café would stay closed after a streamed event. For the same reason YT SLOW's hall lights (15/1/6, `script.svetla_sala_30`) and speakers (17/1/6, `switch.repraciky_sala` on) are not gated since 2026-11-29 (owner: YT SLOW always sets them). The other scenes' hall lights and speakers stay gated.
- **Scene buttons run through page 10.** Pages 2 and 3 press page 10, and each page 10 button loops pages 11 to 20 and presses the same row/column. `button_pressrelease` does NOT wait for the pressed key's actions (they run concurrently), so an action placed after the loop can overtake them; that is why YT SLOW (10/1/6) got a 3 s wait before it drops `live` (#54; its own lights and speakers are no longer gated, so the wait is now only a margin). Since #54, 5MIN (10/0/1) sets `live = 1` when the presenter countdown runs with 4-6 min left (`timer_countdown_state == 'running'`, `timer_countdown_remaining_seconds` within 300 ± 60), a 03:00 trigger resets `live` when not streaming, and YT SLOW sets `live = 0` when stream_obs is not streaming. On snv, page 15 (lights) runs only while the Home Assistant switch `SVETLA 01` (`switch.sonoff_10022c5f8d`) is on (#36), and a new page 15 button needs the same `logic_if`.
- **Scene link snv <-> pp (#64, both directions, 2026-11-30).** Key 3/2/3 ("SCÉNY + PP" / "SCÉNY + SNV") on either rig turns it on or off on both. It shows ZAP, VYP, or CHYBA (link on, but the last request got no 200).
  - State: `custom:scene_link` (persisted) and `custom:scene_link_status`. The status is cleared before each POST, and generic-http writes a status code only when it gets an answer, so "other rig unreachable" stays empty.
  - The last action of each of the 20 shared page 10 keys presses its OUT key on page 21. Its location is the expression `$(custom:scene_link) == 1 && $(this:surface_id) != 'http' ? '21/r/c' : ''`; an empty location presses nothing. OUT POSTs to `/api/location/25/r/c/press` on the other rig. The IN key on page 25 presses the local `10/r/c` only if its own `scene_link` is 1.
  - Loop guard: an HTTP press has `this:surface_id` = `http`, and nested `button_pressrelease` keeps it; a trigger's is `trigger:<id>`. It exists only in ACTION options, not in `logic_if` conditions. Consequence: anything that presses a page 10 key (or a key leading to it) over the HTTP API starts the scene on that rig only.
  - IN keys 25/3/6 and 25/3/7 set the link on and off, as absolute values, never a toggle. Both rigs must have the link on, so a rig that missed a switch-off cannot control the other.
  - Pages 21 "scény von" and 25 "scény dnu" must stay outside 11-20, the pages every scene key loops over. PARTY (10/2/4) exists only on snv and is not linked. A new shared scene needs the same cell on page 10 of both rigs, an OUT and an IN key on each, and the gated press.
  - Names: the rigs do not see each other over the LAN (on pp, `companion.lan` is pp itself). `/etc/hosts` maps `companion-pp.internal` (on snv) and `companion-snv.internal` (on pp) to the Tailscale addresses. If a rig's Tailscale address changes, update the other rig's entry.
  - Test only with throwaway counter keys, as was done before page 10 was connected. A failed POST leaves a red triangle on every key that uses the `http` connection, until the next request succeeds. When comparing with a DB backup, ignore entity ids and the added `duration: 0`: Companion rewrites both when it saves a key. New keys can be made with `controls.resetControls {locations, newType:"button-layered"}`. Default page-up/number/down keys also have `bank:` ids, so check the type before replacing one.
- **`update_button` cannot put actions inside a `logic_if`.** Use Companion's tRPC WebSocket instead (no restart): `controls.entities.add` / `setOption` / `move`, recipe in `.claude/rules/module.md`. When a DB read is needed, pick the DB of the running version, not simply the newest `v5.*` directory (`active_db()` in `module/verify-deploy.py`).
- **Copy a key between rigs without the MCP (2026-12-18, pp `STRIH 2ME` 1/3 CG-manual from snv `strih-obs` 1/3).** The pp MCP `get_button` / `create_button` time out ("Subscription timed out after 10s"); use tRPC. Move or swap keys: `controls.gridBatchTransfer {operation:'move'|'copy'|'swap', pairs:[{fromLocation, toLocation}]}`, a location being `{pageNumber,row,column}` (the `pages` table key is the page number). New empty key: `controls.resetControls {locations:[loc], newType:'button-layered'}`, then read its control id from `pages`. Text, font size, background: `controls.styles.updateOption {controlId, elementId:'text0'|'box0', key:'text'|'fontsize'|'color', value:{isExpression:false,value}}`. Button action location is `{stepId:'0', setId:'down'}`. A new feedback comes with default style overrides (white text, green background); remove them with `controls.entities.removeStyleOverride {..., overrideId}` before adding your own with `replaceStyleOverride`, or two background colours compete.
- **Other tRPC paths used live (2026-11-20, Companion 5.1, `ws://<host>:8000/trpc`):** `instances.connections.delete {connectionId}` deletes a connection and its actions/feedbacks on every key (DB backup first); `importExport.backupRules.updateRuleField {ruleId, field, value}` and `.runBackupNow {ruleId}` edit the scheduled backup (`userconfig.backups` refuses a direct `setConfigKey`).
- **Stream Deck sleep (#97, #137, both rigs).** Trigger "Sleep every 1h" (`trigger:8hBa3Q9fObXlT8Gnmj3CY`) sets page 50 WAKE + brightness 0 on every known real deck, by serial: the USB deck of the host (snv `streamdeck:DL13L1A84553` H rack SNV, pp `streamdeck:DL34L2A81510` H strih add PP) and the decks on PCs through Satellite (owner 2027-01-01; before that only the USB deck). Emulators and `fohmixer` stay out. Offline decks are not touched. Trigger "Wake" (`button_press`) toggles the sleep trigger off/on, which restarts its hour, so it fires only after 1 h with no press anywhere on the rig. Page 50 is all wake keys: 0/0 `set_page 1` + `set_brightness 100` on `self`, the other 31 press 0/0 (the press carries the surface, so `self` works over Satellite too). One press wakes only its own deck.
  - **A new deck** does not sleep until it is in four places: "Sleep every 1h" (page 50, then brightness 0), its own "Sleep guard: … reconnect", "Sleep poistka: tmavy deck mimo strany WAKE sa rozsvieti" (an if for the deck and two `variable_changed` events) and "Sleep: po restarte … (decky cez PC)". Add the sleep last.
  - "Sleep poistka" is what keeps a deck from being dark with live keys (the case of 16.12.2026): `$(internal:surface_streamdeck_<serial>_brightness) == 0 && $(internal:surface_streamdeck_<serial>_page) != 50` -> brightness 100. So nobody can set 0 % by hand on another page.
  - Brightness and page are stored per serial (`streamdeck:<serial>`, same id local or via Satellite), so a deck unplugged asleep came back dark on any PC. Guard trigger "Sleep guard: … reconnect = brightness 100" (snv `trigger:zb9yjz0VXOr0zlQ_8LogA`, pp `trigger:PGNt-Z3wGl6eJXmYgcQ9b`): `condition_true` on `surface_connected(<deck>)` -> `set_brightness <deck> 100`.
  - The guard also fires at every Companion restart (the presenter deploy restarts it up to ten times a day), so trigger "Sleep: po restarte Companionu znova spat" (both rigs, #122) darkens the deck 60 s after a start while it is still on page 50.
  - When did it sleep, or when did `live` change: the hourly exports in `v5.1/backups` hold `surfaces.<deck>.config.brightness`, `last_page` and `custom_variables.live.defaultValue` (the current value).
  - A "not on page 50 -> lit" guard does NOT work: across a replug the inverted `surface_on_page` stays true, so `condition_true` never fires.
  - Test without a real deck: a fake Satellite client on TCP 16622 (`ADD-DEVICE DEVICEID=zz-x ... TEXT=1 BRIGHTNESS=1`, `KEY-PRESS DEVICEID=zz-x KEY=n PRESSED=1/0`) sees every `BRIGHTNESS VALUE=` Companion sends; dim it with tRPC `surfaces.surfaceSetConfigKey {surfaceId,key:'brightness',value:0}`, set its start page with `surfaces.groupSetConfigKey`, remove it with `surfaces.surfaceForget`. Press only on page 50 (other pages run live actions).
  - MCP `update_trigger` `update_entity_options` / `set_entity_inverted` fail on 5.1 ("Invalid or malformed input"); use tRPC `controls.entities.setOption {controlId, entityLocation:'feedbacks'|'trigger_actions', entityId, key, value:{isExpression:false,value}}`. Trigger from scratch: `controls.triggers.create`, `controls.setOptionsField {controlId,key,value}`, `controls.events.add {controlId,eventType}`, `controls.entities.add {..., entityType:'feedback'|'action', entityDefinition}`.
- **`set_page` with page `0` means "this page".** A navigation button set to 0 silently does nothing (snv 1/2/0 RESOLUME was 0, now 8).
- **NEVER press a power-socket key to test it (#44, owner: "to ty prepinas zasuvky?!!! nesmiess").** Keys on snv pages 4 / 22 / 23 switch real sockets through Home Assistant (speakers, rack, PCs). Verify them read-only:
  - the stored action list (DB dump);
  - the emulator look, without clicking;
  - Home Assistant state through `get_variable_value homeassistant-server entity.switch.<id>.value`.
- **PC shutdown keys on snv page 4 "POWER" (#81, 2026-12-05).** Hold 1 s (`runWhileHeld [1000]`, actions in set `1000`; HTTP test = `down`, wait 1.6 s, `up` — `/press` releases at once and runs nothing). 2/2 DSG OFF: `ssh-dsg` `exec "shutdown /s /t 0 /f"` (green while `ssh-dsg` is connected). 2/4 COMPANION OFF: `if instance_custom_state(ssh-dsg) == good` do nothing (owner: Companion must never go down before DSG, it could not shut DSG down any more), else `ssh-companion` `sudo -n /sbin/poweroff`; green while `ssh-companion` is connected, grey "najprv vypni DSG" while DSG is connected (the DSG feedback is after the green one, so it wins). Shutting companion-snv down also takes the presenter app and the remoteos fleet gateway (`linux-presenter`) with it.
  - Both connections are OUR module `ssh-simple` (`module/ssh-simple`, since 2026-12-16, #95) with KEY auth (`keyPath`, keys `/home/companion/.ssh/poweroff_{local,dsg}_20261216`, rotated 2026-12-16). Each key is pinned by a forced command in `authorized_keys`: companion-snv `restrict,command="sudo -n /sbin/poweroff",from="127.0.0.1,::1"`; DSG (user `dsg`, admin) `C:\ProgramData\ssh\administrators_authorized_keys` `command="shutdown /s /t 0 /f",no-pty,…,from="<companion-snv LAN IPs>"` (comment `companion-snv-poweroff-dsg-20261216`). Safe because the module only authenticates on connect (status Ok on `ready`) and opens a channel only for `exec`. Test a key with `ssh -N` (no session), never a plain `ssh`; on DSG compare the line's `ssh-keygen -lf` fingerprint when companion-snv cannot reach it.
  - DSG OFF stays dark while DSG is on → read DSG's `OpenSSH/Operational` event log (remoteos `fleet` → `win-dsg`). `correct key but not from a permitted host (host=…, required=…)` means companion-snv's address changed: since 2026-12-09 it is static `10.77.9.25` (enp2s0) and `10.77.7.25` (Dante VLAN 70), was DHCP `10.77.9.205`. The `from=` list now holds those two (2026-12-12, backup `administrators_authorized_keys.bak-20261212`). Companion's log only says `All configured authentication methods failed`. Count matches with `[regex]::Matches`: Windows PowerShell 5 `String.Split("<string>")` splits on each character.
  - After a network blip on DSG (NIC restart) `ssh-dsg` keeps showing connected until its keepalive gives up, and a press in that window runs nothing. Restart the connection (`instances.connections.setConfig` with the same config) before testing.
  - DSG (Acer Veriton N1502G, AMI BIOS 1.03) powers itself back on 66-67 s after every clean power off (#81). Not a WOL sender: no broadcast WOL frame on the LAN, and Fast Startup is off. Its Realtek NIC wake settings (`S5WakeOnLan`, `*WakeOnMagicPacket`, `WolShutdownLinkSpeed`) reset to Enabled / 10 Mbps First at every boot even after a registry write + `pnputil /restart-device`, which would need a BIOS change. Owner 2026-12-18: keep it. After DSG OFF at an event the power is pulled at once, and self power-on is wanted when DSG sits under the stage at PP and goes off by accident. Do not "fix" it. From the remoteos MCP, `Restart-NetAdapter` hangs the call and a `Start-Process` child is killed; a SYSTEM scheduled task running `pnputil /restart-device <PnPDeviceID>` works.
  - **NEVER use `generic-ssh` again.** 1.4.0 (latest) logs `JSON.stringify(clientConfig)` on every connection error, the private key included (bitfocus/companion-module-generic-ssh#25). With dsg.lan unresolvable it wrote the DSG key into the journal once a second (950 188 journal entries, ~1.3 M syslog lines) until #95 replaced it with `ssh-simple`, rotated both keys, filtered `privateKey` lines out of `/var/log/syslog*` and vacuumed the journal (2026-12-16). Known in the playbook since 2026-12-05 and left unfixed: a secret in a log is fixed the same day, never just noted. Grep journal lines with `| grep -v privateKey`; a key that reached a transcript must be rotated.
  - **DSG OFF dead since 2026-12-15:** dcontroller#224 gave DSG static `10.77.7.50` (Dante VLAN 70 only) and `dsg.lan` no longer resolves (`getaddrinfo ENOTFOUND dsg.lan`). On 2026-12-16 DSG did not even answer ARP on companion-snv's VLAN 70 (fleet `win-dsg` reached it over Tailscale), and companion-snv routes `10.77.7.50` from `10.77.9.25` via the router, not via `enp2s0.70` (policy table 100 only for source `10.77.7.25`). Needs a DNS name for DSG and DSG back on the SNV Dante VLAN.
- **MCP `create_button` fails on Companion 5.1** with `No "mutation"-procedure on path "controls.resetControl"`. To add a key, stop Companion and back up the DB. Then insert a `controls` row (`bank:<21-char id>`) and the same id into `pages.value.controls[row][col]`.
- **Expressions in a key.**
  - Text: `"text": {"value": "`A\\n${expr}`", "isExpression": true}` (a template literal).
  - Feedback: `definitionId: "check_expression"`, option `expression: {"value": "...", "isExpression": true}`.
  - Inside both, `$(homeassistant-server:entity.switch.<id>.value) == 'on' ? 1 : 0` counts a socket that is on. An HA entity can read `unavailable` (snv SD1, 2026-11-11), so a count never reaches the total while it is offline.
