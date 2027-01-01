---
paths:
  - "module/**"
---

# Our own Companion modules (resolume-simple, bkshading-simple, vdisplay-simple, ssh-simple, songplayer-simple, vswitcher-simple, streamer-simple, wall-simple)

## resolume-simple — Resolume

## Why it exists (do not "simplify" it back to WebSocket)

- `resolume-arena` (official) in WebSocket mode stalls ~10 s after every column change on our big composition. Arena pushes the whole 14.5 MB composition to every WS client after each change, and the module pegs a core parsing it, so actions time out.
- `generic-osc` resolves the hostname once at init, so a DNS hiccup at boot leaves it silently sending nowhere.
- Evidence and measurements are on companion-updater#10.

So the module only uses tiny REST calls:

- `GET /api/v1/composition[/layergroups/{g}]/columns/{n}` (about 1.6 KB each) and `GET /api/v1/composition/decks/{n}` (about 360 B each) for name lookup. Both answer 404 after the last item.
- `POST …/columns/{n}/connect` and `POST …/decks/{n}/select` (204) to act.
- `GET /api/v1/product` for health.
- Plain OSC goes through Companion's `oscSend`.

Never add a call that fetches `/api/v1/composition` itself. The allowlist `ALLOWED_REQUEST` in `testing/fake-arena.js` is asserted by the tests, so a new endpoint has to be added there deliberately.

Timeouts (measured, not guessed — #10, 2026-10-01): Arena 7.28 on companion-snv stalled its webserver 708× in a week (median 3 s, p90 8 s) while in use, but answered in about 14 ms when idle. So:

- Presses (and name lookups) wait up to `ACTION_TIMEOUT_MS` = 5 s.
- The `/product` health check uses 2 s.
- The status turns red only after 2 consecutive failed checks.

Do not shorten these without new measurements.

Behaviour the tests pin down:

- The last press wins per list, even if that newer press then fails. Columns and decks have independent POST queues.
- `#` in an Arena name also matches the number Arena shows for it.
- An invalid layer group is refused and never falls back to the composition.
- "Connect column by number" (group + N) exists for rigs whose Arena was off at setup time (companion-pp). By-number and by-name presses on the same list share last-press-wins.

## Layout and tests

- Plain CommonJS, no build step, same shape as the `presenter` module. `lib/*.js` is pure logic with no `@companion-module/base` import. `index.js` is the Companion wrapper.
- Tests use a real local HTTP server shaped like Arena 7.27's REST API (`testing/fake-arena.js`). Do not mock the client.
- `index.test.js` loads `index.js` with only the SDK runtime (`InstanceBase`, `runEntrypoint`) stubbed.
- Only `index.js`, `lib/` (without tests), `companion/` and the production dependencies are deployed.
- `manifest.json` `version` must equal `package.json` `version`, and `runtime.apiVersion` must equal the pinned `@companion-module/base` (1.13.6 runs on both Companion 4.3.1 (pp) and 5.0.6 (snv)). `lib/package.test.js` enforces both.

## Deploy

- `module/deploy.sh <host> [module-id]` (companion.lan = snv, companion-pp.lan = pp; module-id defaults to `resolume-simple`). SSH key `~/.ssh/companion_rigs_ed25519` (`COMPANION_SSH_KEY` overrides), never a password. It deploys only committed, pushed code.
- A remote EXIT trap always restarts Companion.
- NEVER leave a second copy of a module inside `/opt/companion-module-dev`. Companion loads every directory there, and a duplicate id silently wins: a `resolume-simple.old` backup in that directory made Companion run the old version. The fallback lives in `/opt/companion-module-backup/<id>`, and the verify script fails if the id appears more than once.
- A deploy that passes verification stamps `${DEST}/.verified`, and the backup copy is always a verified module. At install time a stamped `DEST` becomes the backup; an unstamped leftover from a half-failed deploy is simply replaced.
- Verification (`module/verify-deploy.py`, run as root on the rig, reading the DB of the RUNNING Companion version) requires every enabled connection of the module to log the outcome of its first health check after the restart. `Connected to …` or `<Name> not reachable: …` counts (`health_outcomes()`, tested), because a switched-off Arena or strih PC is not a broken module. A new module must log exactly those two shapes.
- Any failure (install, restart, verification, unknown DB schema) rolls back to the backup in `/opt/companion-module-backup/<id>`.
- The duplicate-id check fails closed on purpose. If another directory with the same module id appears in `/opt/companion-module-dev` (for example a manual copy), every deploy fails verification and rolls back until someone removes that directory by hand; the verify output names it.
- The verify script exits 0 (ok), 3 (waiting), 2 (cannot verify), or 4 (module errors logged; only checked when no connection exists).
- Both rigs launch Companion with `--extra-module-path /opt/companion-module-dev`. The module lives in `/opt/companion-module-dev/resolume-simple`, and connections use module version id `dev`, so version bumps never break a connection's pin.
- Companion must be restarted to load a new or changed module; the script does it.
- Connection hosts are ALWAYS DNS names, never IPs (owner rule; swept on snv 2026-12-06, #83). Home Assistant is `ha-snv.lan` (10.77.9.146): `ha.lan` / `ha-church.lan` point to 10.77.9.208, which does not answer, and `ha-snv.local` (mDNS) is no longer used. `/opt/artnet-to-hass/.env` `HA_URL` uses `ha-snv.lan` too. Still IP or .local, no router name: `tascam-ping` 10.77.9.229, pp `knx_svetla_sala` `knxrpi.local`, snv `resolume-pp` / `cg_obs_pp` `resolume-pp.local`. The module resolves the name on every request. Resolume snv = `songs-snv.lan` (10.77.9.26, Arena 7.28, webserver 8090, OSC input 7002) since 2026-12-31: the wall's Arena and SongPlayer (`:8920`) moved there and resolume-snv was erased and sold, so `resolume.lan` / `resolume-snv.lan` lead to nothing (#128). The buttons use layer group 2 ("G# Kontent") names.
- Connection `resolume-songs` points at `songs-snv.lan` too, which now runs the wall's composition "Bridge". The songs decks are named `001`, `002`, …; AbleSet songs are named `<number> <title>` (e.g. `166 Almighty`). Trigger "AbleSet piesen -> songs deck + column 1" (snv, 2026-11-20) is OFF since 2026-12-31 (owner); keep it off, it would switch decks on the wall. What it does: on `AbleSet:activeSongName` or `AbleSet:isPlaying` change, if playing and the name starts with a 1-3 digit number different from `custom:songs_deck`, it stores the zero-padded number in `custom:songs_deck`, selects that deck, waits 2 s and connects column 1 of layer group 1. `MODE …` songs do nothing.
- Companion's "Add connection" list shows `<manufacturer>: <product>` and MERGES equal names. With products `["Arena"]` the module was invisible next to the official `Resolume: Arena`, so ours is `Resolume: Arena Simple` (guarded by `lib/package.test.js`). Connections are created in the web UI (MCP cannot create them).
- **Entity ids: always take them LIVE from MCP `get_button`, never from `db.sqlite`.** After a Companion restart the action/feedback ids in memory differ from the DB until that control is next saved. `update_entity_options` / `remove_entity` with a stale id return `success: true` and change NOTHING. This caught three snv preach-limit fixes on 2026-10-01 (#17). Verify every edit by a DB read-back after it.
- **Nesting an action inside a logic_if (MCP cannot): call Companion's tRPC directly, no restart.** MCP `add_action` only appends to the top level of step 0 down. The web UI's WebSocket `ws://<host>:8000/trpc` (tRPC v11, no transformer) takes `{"id":N,"method":"mutation","params":{"path":…,"input":…}}`. Node 20 needs `node --experimental-websocket`. With `entityLocation` = `{"stepId":"0","setId":"down"}`:
  - `controls.entities.add` `{controlId, entityLocation, ownerId:{parentId, childGroup:"actions"|"condition"|"else_actions"}, connectionId:"internal", entityType:"action"|"feedback", entityDefinition:"logic_if"|"variable_value"}` returns the new id.
  - `controls.entities.setOption` `{…, entityId, key, value:{isExpression:false, value}}`.
  - `controls.entities.move` `{controlId, moveEntityLocation, moveEntityId, newOwnerId:{parentId, childGroup}, newEntityLocation, newIndex}`.
  - Other live-tested paths (5.1): `controls.styles.updateOption {controlId, elementId:"text0", key:"text", value:{isExpression, value}}` sets a layered key's text; `controls.entities.setInverted {…, isInverted:{isExpression:false, value:true}}`; `controls.actionSets.remove {controlId, stepId, setId:1000}` drops a hold set (move its actions to `setId:"down"` first; a hold set uses a NUMBER setId); `controls.gridBatchTransfer {operation:"move", pairs:[{fromLocation:{pageNumber,row,column}, toLocation}]}` moves a key; `controls.resetControls {locations:[…], newType:null}` deletes keys (MCP `delete_button` fails on 5.1 with `controls.resetControl`). MCP `set_entity_inverted` on a trigger condition fails with "Invalid or malformed input"; use tRPC.
  - Evaluate an expression READ-ONLY (nothing pressed): subscribe `{"method":"subscription","params":{"path":"preview.expressionStream.watchExpression","input":{"expression":…,"controlId":null,"isVariableString":false}}}` (omit `contextResolution`, `null` is rejected); the first data message is `{"ok":true,"value":…}`.
  - Emulators: `surfaces.emulatorAdd {baseId, name, rows, columns}` creates `emulator:<baseId>` (URL `http://<host>:8000/emulator/<baseId>`); `surfaces.groupSetConfigKey {groupId:"emulator:<baseId>", key, value}` with `startup_page_id` / `last_page_id` (the page's uuid from `pages.value.id`, not its number) and `use_last_page:false` pins its page. Both rigs since 2026-12-05 (#77): ONE emulator `grading` 8x4 on page 34 "grading spolu"; the old `shading` (page 33) and `camera-control` (page 29) emulators were removed with `surfaces.emulatorRemove {id:"emulator:<baseId>"}`.
  - `instances.connections.setConfig {connectionId, label, config:{…plain values…}}` changes a connection's config live; the module restarts by itself.
  - `instances.connections.add {module:{type}, label, versionId}` creates a connection and returns its id (then `setConfig`; a config sent within ~1 s logs `Unknown command "updateConfigAndLabel"` but is stored and applied on the automatic restart). `controls.actionSets.add {controlId, stepId}` adds hold set 1000, `controls.actionSets.setRunWhileHeld {controlId, stepId, setId:1000, runWhileHeld:true}`; `controls.resetControls {locations, newType:"button-layered"}` creates empty keys.
  - `ownerId: null` = the top level of that action set. A trigger's actions use `entityLocation: "trigger_actions"` (controlId `trigger:<id>`).
  None of these presses the key. Used on 2026-11-19/20 to put every hall-light script of snv page 15 "svetla", the hall speakers (`switch.repraciky_sala`) of page 17 "zvuk", and the scene press of the triggers "AbleSet prva piesen -> chvaly" (then "AbleSet go live -> chvaly") / "AbleSet modlitba -> modlitba" under `if custom:live == 1` (YT SLOW 15/1/6 and 17/1/6 were taken out again on 2026-11-29, see `.claude/rules/updater.md`). Gate a trigger's ACTION, not its condition list: an extra `condition_true` condition would also fire the trigger the moment LIVE turns on. Read back from the DB after it.
- MCP `create_button` does not work on Companion 5.0.6 (returns `controlId: null`). Edit existing buttons with `update_button`, and press them through the HTTP API: `POST http://<host>:8000/api/location/<page>/<row>/<col>/press`.
- Companion 5.0.7 buttons are LAYERED (`button-layered`). MCP `update_button` `set_style` fails with `No "mutation"-procedure on path "controls.setStyleFields"`, and `create_button` is still unusable, so buttons are made in the web UI. Build a page like this (done for page 33 "grading kamera", #22):
  0. Use an existing empty page: pages 1–99 always exist, and the unused ones are named "PAGE". Check that nothing references it (`set_page`, `<page>/r/c` locations). Its default page-up/number/down buttons sit in column 0; remove them with MCP `delete_button` if you need that column.
  1. Create each button in the web UI: `http://<host>:8000/buttons/<page>`, click the cell titled `<page>/<row>/<col>`, then click "Regular button". The Playwright tool `browser_run_code_unsafe` can loop over the cells.
  2. Set the text in Style → "Button text string". `\n` is a new line and `$(label:var)` works. "Text Size" is a percentage: at 100 (also at 60 and 35), a 6–7-letter word wraps mid-word on a 72 px key; 24 % fits.
  3. Add actions with MCP `update_button` `add_action`. It returns the `entityId`, which the MCP op `update_entity_options` then takes.
  4. Read every result back from `db.sqlite`; the text is in `style.layers[type=text].text.value`. Read only text and options there: entity ids still come from MCP, as said above.

- A layered button can also be made by cloning a control's JSON in `db.sqlite` (Companion stopped, DB backup first; new `bank:` id, new entity ids, page grid updated). Set the real `connectionId` in every cloned action: an unknown one is silently dropped when Companion loads, leaving a key that does nothing (#39, snv/pp 33/2/4).

## Reading the rigs' logs

- In `journalctl -u companion` a connection label is followed by an ANSI colour reset (`Instance/Connection/<label>\x1b[0m <message>`). So `grep 'Connection/resolume '` and `journalctl -g 'Connection/x '` match NOTHING. Strip the colour codes first (`sed 's/\x1b\[[0-9;]*m//g'`) and use `grep -a`.
- A week of journal is several million lines. Run the scan in the background with a generous timeout; a 60 s foreground call times out.
- Successful presses log at debug, so the journal shows only failures (`… failed`), skipped presses, and health changes.
- Companion restarts that show `Stopping companion.service … Started` come from deploys (e.g. SSH from dev2), not crashes; see companion-updater#7.

## companion-pp specifics

- **snv also switches Resolume PP (#66, 2026-11-30).** The snv connection `resolume-pp` (resolume-simple `dev`, host `resolume-pp.local`, REST 8090, OSC 7000) is the last action of 19 snv page 11 scene keys. Since 2026-12-01 (#70) each key uses `connect_column_by_name` group 2 with the same name as its snv Arena action, and so do pp's own page 11 keys (`resolume-bridge`). Uctievacia piesen and party have none. Owner choice: always, also while the scene link (#64) is on.
  - The Resolume PP PC (composition "Bridge PP", Arena 7.22) sits on the SNV LAN, at 10.77.8.201 on 2026-11-30. Its mDNS name `resolume-pp.local` resolves there. `resolume-pp.lan` from the snv router DNS is the 10.76.x Tailscale alias of the PP LAN, and it does NOT reach this PC. The 10.76.x Tailscale route was tried and removed again (`accept-routes` is off on snv).
  - The CG OBS of PP (websocket 4456, no password) runs on the same PC, so pp's own `cg_obs` (host `resolume-pp.lan`) never connects either. obs-studio registers its actions only after it connects, so every pp press logs `Unknown action: preview_scene` / `do_transition`; that error means "not connected", not a wrong action id.
  - **snv also switches the CG OBS of PP (#74, 2026-12-02).** snv connection `cg_obs_pp` (obs-studio 3.15.3, `resolume-pp.local`, 4456): pp's page 13 "cg-obs" actions (`preview_scene` + `do_transition`, `set_transition_duration` 2000 on 0/0) copied to the same 17 positions of snv page 13, after snv's own `cg_obs` actions. The page 10 scene keys press pages 11..20 at their own position, so page 13 runs with every scene. pp's 2/3 uses scene `CG Manual`, which this OBS does not have (read with `GetSceneList` over the websocket).
  - **CG scenes of pp = snv (2026-12-16, owner).** pp page 13 does the same as snv page 13 per scene: ytfast (13/0/0) and ytslow (13/1/6) show `sp-fast` / `sp-slow`; in the Christmas season both show `sp-vianoce`, on both rigs and in snv's `songplayer_pp` actions (taken back 2026-12-27, owner), kazen `Blank` enabled, trailer fully disabled. Exception: evanjelium stays DISABLED for the PP CG (owner, 2026-12-16), on pp 13/0/6 and in snv's `cg_obs_pp` actions; snv's own `cg_obs` still shows `sp-worship`. The CG "OBS" on both rigs is SongPlayer (port 4456; playlists at `:8920/api/v1/playlists`), a scene `sp-<x>` is playlist `SP-<x>`. Since 2026-12-18 (#99) page 13 drives SongPlayer with `songplayer-simple` `cut` actions, see that section; the `cg_obs*` connections are disabled. Its PP instance has no `Svedectvo` and no `CG Manual` scene, so those two keys do nothing there. On 2026-12-16 the PC was back at PP: pp reached it as `resolume-pp.lan`, and snv no longer resolved `resolume-pp.local`.
  - Find a moved Resolume: `curl -m 1.5 http://<ip>:8090/api/v1/product` over the LAN, then `/api/v1/composition` (composition name, group 2 column names) to tell which one it is.
- **Resolume PP column names (#70, 2026-11-30 / 12-01).** Composition "Bridge PP" (Arena 7.22), file `C:\Users\bridge\Documents\Resolume Arena\Compositions\Bridge PP.avc` on MCP `win-resolume-pp` (3.7 MB XML, same structure and same save/edit/Open order as snv's `Bridge.avc`; both "Bridge PP" entries in Open Recent are this file). Group 2 = layers 3..13 (`layerGroup="1"`).
  - The decks have TWO layouts. Poprad: 10 Kosik #, 11 Svedec., 12 Trailer, 13 Oznamy, 14 Kazen, 15 Host, 16 Yt Slow, 18 Default, 19 CG man., 26 Modlit. s., 27 Rozcvicka. 10x4, VIANOCE, Izrael, Tarzus: 10 Svedec., 11 Trailer, 12 Oznamy, 13 Kazen, 14 Yt Slow, 15 CG man., 16 Default, and empty columns at the end named Kosik #, Host, Modlit. s., Rozcvicka. That is why both rigs switch Resolume PP BY NAME (snv spellings; the module matches case-insensitively and `#` matches the number). Deck `/` is empty and unnamed.
  - A missing column was added in the file: `numColumns`+1, one `<Column uniqueId columnIndex="N"/>` without groupIndex plus one per `groupIndex` 0..4 (after that group's last column), and 24 empty `<Clip name="Clip" uniqueId layerIndex="0..23" columnIndex="N"/>` after the deck's last clip. An empty clip is a self-closing `<Clip …/>`; a used one has children.
  - Check names offline: `findColumnIndex` from `module/resolume-simple/lib/resolume.js` against the names parsed from the file, per deck.
  - Arena 7.22 answers 405 to `PUT …/columns/N`. Rename the selected deck with `PUT /api/v1/parameter/by-id/<name param id>` `{"value":…}` instead.
  - While another deck is loading, its `/layergroups/2/columns/N` still returns the PREVIOUS deck's columns. So never read or rename a non-selected deck over REST on this PC: use the file.
  - On pp, the DB entity ids are stale and MCP `update_button` `update_entity_options` fails on 5.1. Read the live config with the tRPC SUBSCRIPTION `controls.watchControl {controlId}` (first data message = full config with live entity ids), then `controls.entities.remove` / `add` / `setOption`. Removing with a DB id returns `false`.
- **snv Arena column names (#66, 2026-11-30).** Companion's snv scene keys find layer group 2 columns BY NAME, and every deck has its own column names. On 2026-11-30, 87 names that differed only by case, spaces or `#` were renamed in all 25 decks of `Bridge.avc` (for example `Yt Fast` to `YTFAST` and `Kosik` to `Kosik #`). HOST and ROZCVICKA have no column in most decks.
  - REST renames (`PUT …/layergroups/2/columns/N {"name":{"value":…}}`) act only on the SELECTED deck. Each deck has to be selected first, which changes what the operator sees, and some decks take more than 30 s to load. They also stay in memory until the composition is saved.
  - The file route (written for the erased PC resolume-snv, MCP `win-resolume`; find the path on songs-snv first): `C:\Users\Resolume\Documents\Resolume Arena\Compositions\Bridge.avc` is plain XML. Each `<Deck>` holds `<Column … groupIndex="1" columnIndex="N-1">` with `<Param name="Name" … value="…"/>`, and `groupIndex` 1 is layer group 2. Back up first, then edit the value in place. Never re-serialise the 37 MB file.
  - Order: save in Arena first (Composition > Save; a Ctrl+S sent over MCP did not save). Then edit the file. Then reopen with Composition > Open Recent > Bridge > **Open**, not "Save & Open", which would write the in-memory copy over the edit. The reload changes the live output (another column gets connected).


- Companion 5.0.6 since 2026-10-01. The active DB is `v5.0`; an old `v4.3/db.sqlite` is still on disk, so do not read it by mistake.
- The pp page 11 buttons switched Resolume PP with `connect_column_by_number` (group 2) from the migration until #70 moved them to `connect_column_by_name` (2026-12-01). The same buttons also drive cg Arena (`cg_resolume`, group 1 + layer 13/9 clips); leave those alone.
- Page 11 r3c0 is an old "reset connections" button pointing at connection ids that no longer exist.


## bkshading-simple — camera ISO / clona / WB / tint (companion-updater#22)

- Talks to the **bkshading** service from the camera-box repo (issue 808) on the strih PC: `strih.lan:8770` on both rigs. On pp, `strih.lan` = strih-pp.lan 10.77.8.202. It uses only `GET /api/cameras` (polled every 2 s, and once after each aperture step) and `PUT /api/cameras/:id/params` (absolute values, except the relative `apertureStep`).
- camera-box is a foreign repo: never change bkshading from here; file a ticket there.
- The +/− steps mirror the bkshading panel:
  - ISO uses `stepChoice` over `caps.isoChoices` and is sent as the absolute `iso`.
  - Aperture is the relay's RELATIVE fine step `{ apertureStep: ±1 }` (bkshading v0.2.1+, shading `docs/CONTRACT.md`), never `apertureNorm` over `caps.fNumberChoices`. That list is much coarser than the lens (pp cam6 lists 2.8, 3.2, 3.5 …; the fine step goes 2.8, 2.95, 3.1, 3.2, 3.3), and walking it made the Stream Deck jump (companion-updater#46, PP operator 18.11.2026).
  - The landing of a fine step is only known afterwards: `controller.readBack` does one `GET /api/cameras` right after the PUT (the service polls the relays live and the relay answers the PUT after the iris settled) and takes that camera's whole view. At the lens end the relay moves nothing and reports `notApplied: ["apertureStep"]`; the press is then logged as "already at the end". The f-number is `2^(apertureAv/2)`. A poll that left before that read-back keeps the read-back's `notApplied` (`readBackSent`), or the old answer would flash a lens-end refusal the step just cleared. A failed read-back shows `?` and leaves the camera to the next poll.
  - WB steps ±100 K and tint ±1, FROM WHERE THE PANEL'S SLIDER SITS: the camera value is clamped and snapped to the slider grid first (WB 2500–10000 in steps of 50, tint −50…50), see `sliderValue`. At a slider end nothing is sent, just as the panel disables the button there. So 5627 K "+" sends 5750, and 2000 K "−" sends nothing.
  - If the panel's step logic changes, update `lib/steps.js` and its tests.
- Writes: the module waits 12 s, because the service waits up to 10 s for the relay. A write the service completes must never be reported as failed, or the next queued step would resend the same target.
- Clocks: the "poll older than the write" decisions use `performance.now()`, never `Date.now()`, because these rigs step their clocks through NTP.
- Measured on pp, 2026-10-14: a PUT takes 0.4 s and the very next GET already shows the new value. Writes to one camera are serialised; each step is computed when its turn comes, from the value the previous write set; and a poll that started before a write never rolls it back (`applyAggregate(…, pollStartedAt)`).
- Camera ids: snv cam1–cam7; pp cam4, cam6, cam7 and handheld-1..3. The OBS sources "Cam N" on the Grading page map to `camN`. A camera that is not in bkshading shows `-` and the press logs why.
- Camera next/previous (`step_camera`, #39) walks `controller.order` (bkshading's list order) and wraps; a selection bkshading does not have starts at the first/last camera. Page 33 on both rigs: the camera-name key steps to the next camera, 2/4 steps back.
- No key records on the cameras' cards: the owner refused it on 2026-12-23 (#108, shading#87). 0.3.0 had the code, 0.4.0 does not.
- Live tests change a real camera on the rig. Step it back afterwards so the camera is left as it was.
- **Page 34 "grading spolu" (#77, #79, both rigs, 2026-12-05) holds NO logic: every key is a `button-reference`** (`controls.createReferenceControl {fromLocation, toLocation}`, Companion 5.1). A reference key draws its target key (feedbacks/tally included) and forwards presses to it, so all logic stays on page 29 "grading" (camera switching; Reset visibili., Reset filter., False color, MW live ONLY there, owner 2026-12-05) and page 33 (camera control). Layout: cols 0..2 rows 0..2 = 29 CAM keys/PGM; col 3 empty gap; cols 4..7 rows 0..2 = 33 cols 0..3; 3/4 camera name (next), 3/5 KAMERA ◀, 3/7 page name (29/0/4); pp 3/0..3/2 = 29/1/3, 29/1/4, 29/2/4. Change a key on 29/33 and page 34 follows by itself. Read back: `type == "button-reference"`, `options.location.value`.
- **Tally on the camera control keys (#76).** Every page 33 key has two `internal:check_expression` feedbacks: PVW `toLowerCase(replaceAll($(<obs>:scene_preview), ' ', '')) == $(bkshading:camera)` box0 51200, then PGM (`scene_active`) box0 13107200, so PGM wins. `<obs>` = snv `strih-obs`, pp `2ME_obs` (OBS scenes "Cam N" -> `camN`, the source page 29 already uses).
  - tRPC: `controls.entities.add` (entityLocation `"feedbacks"`) of a check_expression ALREADY creates default style overrides (text0 white, box0 red 16711680). Change box0 with `controls.entities.replaceStyleOverride {controlId, entityLocation, entityId, override:{overrideId, elementId, elementProperty, override:{value,isExpression}}}` using the EXISTING overrideId (read it with the `controls.watchControl` subscription); a new overrideId adds a second box0 override.


## vdisplay-simple — NDI source of a vdisplay box (companion-updater#91)

- Talks to **vdisplay** (vstack `display/vdisplay`, port 8790) on a media box; snv connection `besiedka-vdisplay` → `mediabox-besiedka-snv.lan` (10.77.9.27; owner 2026-12-15, replaced the NDI Studio Monitor connection `Besiedka-NDI`). `besiedka.lan` / `besiedka-snv.lan` still resolve to 10.77.9.135, the OLD Besiedka PC, which no longer answers: the Linux box (same MAC 88:AE:DD:06:D7:97, so the WOL keys still fit) is `mediabox-besiedka-snv.lan`. Find a box by its MAC with `ip neigh` on companion-snv, then `getent hosts <ip>`. `besiedka-ping` points there too since 2026-12-15. vstack is a foreign repo: never change vdisplay from here; file a ticket there.
- API (v0.1.46): `GET /api/status` polled every 2 s (`health`, `problems`, `screens.<key>.ndi_source_name` = what plays), `GET /api/sources` every 30 s for the picker (`ndi[].name`; 503 while another listing runs: the old list stays), `GET /api/config` + `ETag`, `PUT /api/config` with `If-Match`.
- A source change is read-modify-write of the WHOLE config: only `screens.<key>.video.ndi_source` changes (`null` = fleet default, shown as `(default)`); every other field goes back exactly as read, because vdisplay refuses unknown keys (`deny_unknown_fields`). 412 = changed elsewhere (dcontroller edits the same file): read again, up to `STALE_RETRIES` (3). Same source already set = nothing sent. Last press wins.
- The module sends `User-Agent: companion vdisplay-simple/<ver> (<connection label>)`: vdisplay logs it as the author of every config change (`api: config changed by …`).
- Status: green = vdisplay `health` ok, yellow (`UnknownWarning`) = its problems, red = no answer twice in a row. Right after a switch vdisplay reports "not connected" until the NDI find finishes (up to 10 s), so a short yellow is normal.
- Test locally against the REAL service: `gh release download v<ver> -R zbynekdrlik/vstack -p vdisplay-x86_64-linux`, run it with `--config <tmp>.json --listen 127.0.0.1:<port> --usage <tmp>`; its API works without a GPU (health is then bad: no HDMI output, no tty0), and on this LAN `/api/sources` lists the real NDI sources.
- snv page 35 `BESIEDKA` (main page key 1/0/2, owner 2026-12-31, #131): one key per NDI source of the besiedka TV (`set_source` + `source_active`, red = plays now). Scenes still switch the TV after a manual choice: ytfast 12/0/0, ytslow 12/1/6 and party 11/2/4 set `SONGS-SNV (SP-program)`. A source name is `<COMPUTER> (<sender>)`, so a sender moved to another computer needs every key changed. Whether a switch worked: `GET :8790/api/status`, `ndi_connected` and `ndi_source_name`.
- Variable `activeSourceName` keeps the name the old NDI Studio Monitor module used, so `$(<label>:activeSourceName)` key texts only need the new label.

## ssh-simple — SSH key commands (companion-updater#95)

- Replaces `generic-ssh`, which logs its config with the private key on every connection error. Key auth only: `keyPath` is read from disk on each connect; the key is never stored in the connection config.
- Every log line goes through `lib/redact.js` `scrub()` with the loaded key as a known secret (PEM blocks and each key body line become `<key removed>`). A repeated failure is logged once; retries back off 1 s → 30 s. Tests run against a real ssh2 server (`testing/ssh-server.js`) and assert no key line ever reaches a log or status message.
- `runtime.permissions.filesystem: true` is required: Companion 5.1 runs node22 modules under `--permission` and lets them read only their own directory, so the key file gave `ERR_ACCESS_DENIED` without it.
- One action `exec` (`cmd`, variables allowed); exit 0 logs `done`, anything else logs the exit code + the first 300 chars of stderr as an error.

## songplayer-simple — SongPlayer program and playlists (companion-updater#99, songplayer#410)

- Talks to SongPlayer's own HTTP API (`:8920/api/v1`, no auth), never to its obs-websocket facade on :4456 and never to cg OBS or Arena. snv `songs-snv.lan`, pp `resolume-pp.lan`.
- ONE action `cut {source}` per scene key replaces the old studio-mode trio (`preview_scene` + `wait 10` + `do_transition`, + `set_transition_duration`): SongPlayer fades by itself (its transition setting).
- A key names its source by TEXT (scene `SP-fast`, playlist name `ytfast`, id, or `Blank` / `OBS manuál` / `Zdieľanie NB` = -2 / -1 / -3), resolved at press time: playlist ids differ per rig (ytvianoce 1303 snv, 912 pp). An unknown text re-reads `/playlists` once, then is logged and never sent.
- 409 = SongPlayer refused (logged as warn with its `reason` and Slovak `error`); 404 = unknown playlist / NDI input off / nobody shares (error). After a failed cut the program is polled at once.
- No program push exists (songplayer#410): `/program` is polled (default 500 ms, min 250), `/playlists` every 30 s; one request in flight per route; back-off 500 ms → 5 s while SongPlayer is silent. Verify-deploy log shapes: `Connected to SongPlayer at …` / `SongPlayer not reachable: …`.
- The old cg OBS manual scenes (`Svedectvo`, `CG Manual`) have no SongPlayer equivalent other than `OBS manuál` (-1); cg OBS itself (:4455) did not answer on 2026-12-18.
- Tests: `testing/fake-songplayer.js` is a real HTTP server with an allowlist of routes (`ALLOWED`); add a new endpoint there deliberately.
- Connections (2026-12-18): snv `songplayer` (`songs-snv.lan` since 2026-12-31) + `songplayer_pp` (`resolume-pp.local`, the PP PC on the SNV LAN; unreachable while it sits at PP), pp `songplayer` (`resolume-pp.lan`). Page 13 on both rigs: one `cut` per SongPlayer per key (snv: `songplayer` then `songplayer_pp`); the manual cg scenes (Svedectvo, CG Manual, Trailer, INTRO) cut `obs manuál`; disabled keys keep a disabled cut. The obs-studio connections `cg_obs` / `cg_obs_pp` (port 4456) are DISABLED on both rigs, not deleted; nothing references them.
- Migrated with tRPC (`controls.watchControl` for live entity ids, then `entities.add` `cut` + `setOption source` + `setEnabled`, `entities.remove` of `preview_scene` / `do_transition` / `set_transition_duration` / `internal wait 10`). Disable a connection: `instances.connections.setEnabled {connectionId, enabled:false}`.
- snv page 9 (`SP`, the CG page of the 15-key deck, owner 2026-12-27): one key per SongPlayer source (11 playlists, `Zdieľanie NB`, `OBS manuál`, `Blank`; no presentations), `cut` on `songplayer` only (owner 2026-12-27: with `songplayer_pp` on them the keys showed the red triangle all the time), red = `on_program`, grey = `refused`. It no longer presses page 13, which stays for the scene keys. pp page 9 still mirrors its page 13.
- Live test without touching the picture: a temporary key on empty page 99 with `cut` to the source ALREADY on program (SongPlayer's `bus.cut` returns early for the selected source), and `cut zdieľanie nb` while `share.state` is `idle` (404 "nobody shares a screen"). Check the program right before pressing; delete the key with `controls.resetControls {locations, newType:null}`.
- Deploy to pp from this box: `companion-pp.lan` does not resolve here, and `deploy.sh`'s local `curl` needs the name, so run `module/deploy.sh 100.101.72.101 <module>` (`~/.ssh/config` has `Host 100.101.72.101` / `HostKeyAlias companion-pp.lan`).

## vswitcher-simple — our own vision mixer, beside the strih OBS (companion-updater#106, vswitcher#2)

- Speaks vswitcher's API v1 over one WebSocket (`ws://<strih>:8780/api/v1/ws`, zbynekdrlik/vswitcher `docs/API.md`): state pushed, commands answered by `id`. Commands are never queued.
- **snv: vswitcher cuts for good since 2026-12-25 (owner, vswitcher#8); pp since 2026-12-27 23:13 (camera-box#1711).** The API is refused or 503 only while OBS cuts. The `obs-studio` connection (snv `strih-obs`, pp `2ME_obs`) stays enabled and its actions stay on the keys beside the vswitcher ones: OBS stays installed on the strih as the way back. While OBS is off every key with an OBS part shows Companion's red triangle; the vswitcher part works all the same.
- **Only pp sends tally from Companion** (connection `tally`, `ws://strih.lan:9240`): a trigger per camera for OBS (`2ME PGM n`, `2ME PVW n`, `Tally TRS2`) and its copy named `… vswitcher`. Neither reaches the lamps: the server (`strih-tally` on the strih) reads the switcher itself and drops these `TALLY-…2` texts (vswitcher, 2026-12-27).
- pp `FADE` takes its length from `custom:trs_int` in ms (500 to 4000); on snv `trs_int` is the number of a key on page 32.
- Test switcher keys without touching the live strih: copies on page 99, everything but the vswitcher entities removed, `setConnection` to a temporary connection on the simulator (from pp by dev1's tailscale address).
- Way back to OBS (both rigs, same positions): page 99 (`OBS odlozene`) holds the keys that only OBS had, at the positions they had on page 29 (`0/7` and `1/7` resets, `2/1` CAM 8, `3/7` MW), and the old `False color` (`3/6`). Move them back to page 29 and make `34/2/1` a reference to `29/2/1`. The CAM keys of page 29 still press `29/0/7`, which does nothing while it is empty.
- A vswitcher action never goes inside a branch that asks OBS (`logic_if scene_item_active` on the `CG` key): with OBS gone the answer is always "off". Use vswitcher's own `toggle`.
- Same things, two names: OBS `CG-presenter` = layer `presenter`, OBS `CG-obs` in `CG bridge` = layer `sp-program`, scene `Cam 1` = `cam1`.
- `vswitcher not reachable` is the normal state only while the strih runs OBS; presses are then only debug lines.
- In a recording `active` is only the wish; `file` is there while it is really written. REC is red with both, orange with `active` alone, and dark while a stopped file is still being closed; a toggle turns `active` round.
- snv recording keys: `24/1/2` REC OFF stops stream-snv, the strih OBS and vswitcher at once (owner, 2026-12-27). `24/2/2` LIVE OFF (trigger `POST`) stops the strih and vswitcher itself and stream-snv after 30 s; it must not press `24/1/2`, that would cut the 30 s.
- `controls.entities.add` returns null for a connection that is down (its definitions are not registered). Duplicate an action of a running connection of the same module and use `controls.entities.setConnection`.
- snv scene Development of the stream OBS (#124): trigger `DEVELOPMENT` presses `24/2/3` (both CG layers off) however the scene was switched. Its `internal:uptime > 90` (process uptime) sits in a `logic_if`, not in the condition: there it would fire by itself at 90 s. Test such a trigger without a scene change by turning its feedback's `setInverted` on and off, with the press aimed at a copy on page 99.
- No key records a camera alone through vswitcher: the owner wants that automated (2026-12-23). The module has the action, no key uses it.
- `ndi`, `false-color` and `camera-recording` need vswitcher 0.8.0. `False color` (29/3/6) shows vswitcher's own type by an expression, an own LUT by its id (`lut:lut-1` as `lut-1`); no `button_text` action may go back on it, it would overwrite the expression.
- It uses `ws`, not the WebSocket built into Node: only a TCP reset (`resetAndDestroy`) throws away a press held back by a stalled network; after a normal close it would still arrive, seconds late. Real server without pictures: `vswitcher-sim` on dev1 (`dev1.lan:8780`).

## streamer-simple — our own broadcast application, in place of the stream's OBS (companion-updater#126)

- Speaks streamer's API v1 (`ws://stream-snv.lan:8785/api/v1/ws`, zbynekdrlik/streamer `docs/API.md`). `lib/link.js` is the same file as in vswitcher-simple; a test fails when they differ.
- It says `hello` as exactly `companion`. With anything added streamer takes it for a tool and refuses PRO (`people_only`).
- snv since 2026-12-30: connection `streamer` beside `stream_obs`, on the same keys (page 24, 30/0/4, 30/0/5). Only one of the two programs runs; OBS's actions, colours and triggers stay for the way back (a button on dcontroller's page).
- **Companion keeps the last answers of an OBS that is off** (scene, streaming, colours). So streamer has triggers of its own (`PRE streamer`, `PRODUCTION streamer`, `POST streamer`, `DEVELOPMENT streamer`) instead of an "or" in OBS's, and on each key a `connected` feedback first paints the plain key over OBS's old colour.
- "Nothing is broadcast" (`YT SLOW` 10/1/6 and the 03:00 reset of `live`) is one expression over variables: streamer decides while it answers, else OBS.
- After a restart of Companion with OBS off, OBS's feedbacks are unknown to it: `entities.add` gives null and `entities.move` into a `logic_operator` is refused without an error. Read the control back after every edit.
- `DEV` = streamer's TEST; streamer refuses it during a broadcast. No key begins or ends the broadcast on snv (nor did one with OBS).
- pp since 2027-01-01 (#133): connection `streamer` (`stream-pp.lan`) beside `stream_obs` on the same keys and three triggers (no `DEV`, no `CG OFF`). Other than snv, pp's `LIVE OFF` (24/2/2, pressed by the POST trigger) ENDS THE BROADCAST after 10 s, as it did with OBS; streamer then ends its recording by itself. pp cannot resolve `dev1.lan`: a test connection there needs dev1's Tailscale address.
- `LIVE OFF` stops streamer's recording after 30 s only when nothing is broadcast: during a broadcast streamer ends it by itself and takes that back when PRO returns.
- Test on the simulator `dev1.lan:8785` with copies on page 99 (see vswitcher-simple). On the real one no tool ever puts PRO on the air (owner); switch only under a rig lease.
- After `instances.connections.add` wait before `setConfig`, and again after it: Companion may restart the new connection once, and meanwhile `entities.add` gives null.

## wall-simple — our own program of the LED wall, in place of Arena's `Bridge` (companion-updater#135)

- Speaks the API v1 of wall-bridge's `wall-server` (`ws://songs-snv.lan:8930/api/v1/ws`, `/api/v1/openapi.json`; same door as vswitcher and streamer). `lib/link.js` is the same file as in vswitcher-simple; a test fails when they differ. wall-bridge is a foreign repo: what is missing goes on its ticket.
- While the program is off (`isOff`) it answers, but refuses a start with `off`; nothing is drawn, so no scene has a light even when `on` names one. Its hours come from dcontroller, wall-bridge turns it on for a trial.
- Trial: the scene keys of snv page 11 press both Arena's column and the new scene. All other keys and triggers reach the scenes through page 11, so a scene is changed only there.
- What the operator sees is page 8 "resolume": its keys draw the keys of page 11 (a `reference` layer), so the lights set on page 11 show there: red = on the wall, green = comes. Evanjelium, trailer, host, default, modlitby-streda, cg-manual and party have no scene in wall-bridge and start nothing there.
- 8/0/5 `STENA` switches cam3 (connection `cam3-vdisplay`, every screen) between `SONGS-SNV (Arena - bridge)` and `SONGS-SNV (wall-bridge)`. It goes to wall-bridge only from Arena and only while wall-bridge is on, in every other case to Arena: otherwise a press could make the wall black. 8/1/5 `STENA znova` = `again`, orange when the scene was changed since it came.
