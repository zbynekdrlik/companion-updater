# Autopilot log

- #84 per-control UI usage log: PR #102 (a95847d bump, 47fc274 backend, 47fdf03 frontend, 0044204 E2E, 626be70 + d98e247 review fixes, merge 8d9c624) + PR #103 (trunk pin, merge bffb7ce). Tests: backend `ui_usage::tests::*` (17), E2E `updater/e2e/tests/ui-usage.spec.ts` (6). Decisions: JSON-lines store over SQLite (volume), sendBeacon per event (no buffer), POST guarded / summary GET open, `submit` not listened. Deployed v0.4.18-dev.44 to snv + pp.
