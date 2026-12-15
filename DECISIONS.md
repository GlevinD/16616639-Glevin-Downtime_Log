# Decisions

## What works

- HTTPS-only Express server on port 8080 (`src/server.js`) using mkcert files in `./certs`; `/health` with DB check; static PWA shell from `./public`.
- SQLite schema via `better-sqlite3`: plants, cells (C1–C6), machines (M01–M24), tablets (TAB-C1–C6), users, versioned taxonomy (v3: 9 reasons, 28 sub-reasons, rules), stops, stop_segments, stop_merges, tag_events, stop_resolutions, shift_signoffs, amendments; `plant_id` on every table; append-only triggers on `tag_events`, `shift_signoffs`, `amendments`.
- Seed (`npm run seed`): all five users with scrypt-hashed PINs, taxonomy v3, eight stops, clipped segments (S-1003 = 20 A + 25 B, S-1007 = 20 C 2026-11-10 + 20 A 2026-11-11, S-1005 = 30 B + 30 C, open S-1006 placeholder), no seeded tags.
- Auth: PIN login → short-lived HMAC token, role middleware, user reloaded from DB per request, bounded failed-login throttle; operator tags require a valid cell tablet.
- Validation: v3 reason/sub-reason match, comment ≥ 10 chars where required, part number `^PN-\d{5}$` for Waiting for material, supervisor-only Planned maint/No prod, clear 400/403 messages. Unknown taxonomy version (v4) is accepted and flagged `needs_mapping=1`.
- Tags: idempotent `POST /tags` and batch `POST /sync` by client `event_uuid`; append-only events; conflict = different (reason, subreason) from different (user, tablet); DISPUTED stops keep both tags; supervisor confirm/resolve; supervisor new-tag confirm; uncontested tags count in headline `tagged_pct`, confirmed-only in `confirmed_only_pct`, disputed and untagged minutes separately.
- Non-destructive split (parts sum exactly to stop duration; original kept as `split`, children `S-1005.1`, `.2`) and merge (same machine, closed, active, exactly adjacent; sources kept as `merged`, `stop_merges` lineage).
- IST shift clipping (A 06:00–14:00, B 14:00–22:00, C 22:00–06:00 keyed by start date), open stop counted up to min(now, shift end), shift and daily reports, top drivers from counted tags only.
- Shift sign-off freezes a snapshot with SHA-256 hash chain per plant; DB triggers block UPDATE/DELETE; signed shifts lock tagging/confirm/split/merge (409); amendments record original/new/who/why/when; reports show as-signed vs current; `GET /audit/verify` recomputes hashes/links and detects tampering.
- SSE `/events` stream for the live manager dashboard (with 15 s polling fallback).
- Offline PWA: manifest, app-shell service worker (API never cached), offline taxonomy v3 copy, big two-tap tablet screen scoped to tablet cell, inline comment/part-number rules, IndexedDB queue storing only tag payloads, "queued" badges, auto-sync on reconnect, role screens for tablet/supervisor/dashboard.
- 38 automated tests pass (`npm test`): shift clipping (S-1003, S-1007, S-1005), open stop, dispute logic, validation rules, split sum rule, merge rules, sign-off hash chain/tamper detection, trigger blocks, idempotent sync, amendments, SSE, login throttle.
- Full flow was also driven in headless Chrome over HTTPS: Ravi 2-tap tag on TAB-C2, DevTools-offline queue (no token/PIN in IndexedDB/local/session storage), auto-sync on reconnect, Meena conflict → DISPUTED, supervisor resolve, sign-off, amendment, audit OK, dashboard SSE update, offline app-shell reload.

## What partly works

- **Taxonomy v4:** the API accepts unknown versions and flags `needs_mapping`, and the dashboard/supervisor UI display a "needs mapping" badge with raw codes, but the tablet UI only offers taxonomy v3 (offline copy) and there is no mapping workflow. Creating a v4 tag must be done via the API/sync payload.
- **Supervisor tagging of untagged stops:** supported by `POST /stops/:id/confirm` with `reason_code`/`subreason_code` (and by `POST /tags` as supervisor), but the supervisor UI only exposes Confirm for uncontested stops and the amendment form for signed shifts; there is no general "add tag" form for untagged stops.
- **Split/merge UI:** works with a stop dropdown, comma-separated minute parts, and a multi-select for merges, but there is no visual lineage/undo view of splits and merges beyond status and IDs.
- **Offline sessions:** tags queue fine while the tab stays open, but the session token is deliberately memory-only, so reloading the page while offline requires reconnecting and logging in again. Queue draining happens on `online`, focus, app start, after enqueue, and every 15 s; there is no Background Sync.
- **SSE:** works and was verified; behind a restarting server EventSource reconnects, and the dashboard also polls every 15 s. The in-process event bus is single-process only.
- **Open stop:** reports count it correctly (to now / shift end) and it is clipped across shifts, but there is no API/UI to close it or to create new stops.
- **Daily report scope:** a date covers shifts A, B, C by `shift_date` (C of 2026-11-10 includes 2026-11-11 00:00–06:00). There are no custom date ranges or weekly/monthly rollups.
- **Contract tests vs real browser:** browser flow was exercised with headless Chrome via CDP and `--ignore-certificate-errors`; the interactive `mkcert -install` trust prompt could not be accepted in this non-interactive environment (cert files were generated normally).

## What I did not do

- No machine/PLC ingestion or stop creation/close UI; stops come from the seed (or direct DB/API extension).
- No user-management, PIN reset/change, or account lockout persistence (throttle is in memory).
- No multi-plant switcher UI (schema is ready: `plant_id` everywhere; APIs scope by the token's plant).
- No separate mapping screen/queue for `needs_mapping` tags, and no taxonomy v4 data.
- No push notifications, Background Sync API, or true offline login (prohibited by "no PIN or token on tablet").
- No i18n/localisation, dark/light theme switch, or print/export (CSV/PDF) of reports.
- No DB migration framework (schema is created from `src/schema.sql` by seed), no horizontal scaling or external session/event store, no request-rate limiting beyond login throttling.
- No PROMPTS.md and no separate approach document.

## ADRs

### ADR-001: Two-tap provisional tagging and the "% tagged" metric
- **Decision:** operators tap reason then sub-reason; tags are append-only provisional events. A stop's state is `untagged`, `disputed`, `uncontested` (provisional counted), or `confirmed` (supervisor chosen). Headline `tagged_pct = (confirmed + uncontested) / total`; `confirmed_only_pct = confirmed / total`; disputed and untagged minutes are separate buckets and never enter top drivers.
- **Why:** step (a) says confirmed or uncontested tags count, while step 5 asks for confirmed-only percentage; exposing both satisfies both without hiding the strict view.

### ADR-002: Append-only tag events, client UUID idempotency, dispute rule
- **Decision:** every tag has a client-generated UUID (unique); repeats return `duplicate` without inserting. A dispute needs different `(reason_code, subreason_code)` from different `(user_id, tablet_id)` actors; both events remain. Resolutions store the chosen event and `max_event_id`; later events are compared with the chosen tag (different choice + different actor reopens; agreeing choice stays confirmed; same-actor change becomes uncontested).
- **Why:** offline tablets retry; auditability requires never overwriting tags; the rule matches "two different reasons on the same stop from different users/tablets".

### ADR-003: Frozen sign-off snapshot with SHA-256 chain, triggers, amendments
- **Decision:** `shift_signoffs` stores the report JSON, `snapshot_hash`, `prev_hash` (previous sign-off's `chain_hash` per plant, zeros for genesis), and `chain_hash = SHA-256(prev_hash|snapshot_hash|plant|date|shift|signer|signed_at)`. Triggers block UPDATE/DELETE on sign-offs, tag events and amendments. A signed shift locks its overlapping stops (409). Corrections are append-only amendments (original state+tag, new tag, who, why, when); the current view = snapshot + amendments in order.
- **Why:** satisfies (c); locks prevent silent edits to signed data; `GET /audit/verify` recomputes every hash and link.

### ADR-004: UTC epoch milliseconds and fixed IST (+05:30) shift clipping
- **Decision:** store integers (UTC ms); define shifts by IST windows keyed by start date; clip stops per boundary; open stops count to `min(now, shift_end)`; `stop_segments` is derived data for active stops.
- **Why:** avoids timezone ambiguity; S-1003 = 20 A + 25 B and S-1007 = 20 C (2026-11-10) + 20 A (2026-11-11).

### ADR-005: Taxonomy versions and `needs_mapping`
- **Decision:** rules live in DB tables keyed by `(plant_id, version, code)` and are enforced for known versions. Missing version defaults to 3. A version with no rows in the DB is accepted with `needs_mapping = 1`; only structural checks run.
- **Why:** a newer tablet sending v4 must never lose tags; raw codes stay visible until mapped.

### ADR-006: Non-destructive split and merge
- **Decision:** split takes positive whole-minute parts summing exactly to the closed stop's duration, creates `original.N` active children with `parent_stop_id`, marks the original `split`; merge requires 2+ closed active same-machine exactly adjacent stops, creates `A+B`, marks sources `merged`, writes `stop_merges`. Tags stay on originals/sources; new stops start untagged.
- **Why:** (f) requires supervisor-only, non-destructive edits; history and tag events are never deleted.

### ADR-007: `plant_id` on every table
- **Decision:** every table, including `plants` itself (`plant_id` primary key) and taxonomy tables, carries `plant_id`; all queries and token scopes use the user's plant.
- **Why:** (g) second plant without schema rewrite.

### ADR-008: Tablet stores no PIN or token; IndexedDB holds only tag payloads
- **Decision:** token/user live in a JS closure variable; only queued payloads (`event_uuid`, `stop_id`, `tablet_id`, `user_id`, reason/sub-reason, comment, part number, taxonomy version, `created_at`) go into IndexedDB. Logout/reload drops the session; queue drains only for the logged-in user's payloads.
- **Why:** (h) plus the server always attributes to the token owner and never trusts payload `user_id`.

### ADR-009: ES2018-safe vanilla frontend and static app shell
- **Decision:** no framework/build; external scripts only (CSP), no optional chaining/nullish coalescing/etc., UUID via `crypto.getRandomValues`, hand-written CSS/JS, generated icons, service worker caches only the shell with network-first navigation.
- **Why:** (i) 2018 Android Chrome compatibility and a small, explainable bundle.

### ADR-010: PIN hashing and token format
- **Decision:** scrypt (32-byte key, 16-byte random salt) for PINs; tokens are `base64url(payload).base64url(HMAC-SHA256)` with `sub`, `iat`, `exp` (TTL from `.env`, default 1800 s); secret loaded from `.env` which is gitignored and generated without printing.
- **Why:** no extra dependencies, short-lived tokens, constant-time verification, no plaintext PINs/secrets in code or DB.

### ADR-011: SSE auth via query token and in-process bus
- **Decision:** `GET /events` accepts `?token=` (only on that path) because `EventSource` cannot set headers; events are named (`tag-created`, ...) and carry small hints; the client re-fetches reports (debounced 250 ms) and polls every 15 s as fallback.
- **Why:** simple live dashboard over HTTPS; events are hints so missed events self-heal on reconnect/poll.

### ADR-012: Review-fix decisions (step 8)
- **Decision:** require `tablet_id` for every operator tag (closes a cell-scope bypass via API without a tablet); bound login throttle map to 5000 keys and cap usernames at 64 chars (memory-abuse hardening); enforce supervisor role inside domain functions as well as routes (defence in depth); compare post-resolution tags with the chosen tag; reject corrupt signed snapshots with a logged error instead of an unstructured crash.
- **Why:** strict review found these as the important security/correctness gaps; all covered by tests (`npm test` 38/38).

### ADR-013: Node 22 baseline, bundled better-sqlite3 prebuilds and `.npmrc` `ignore-scripts=true`
- **Decision:** require Node ≥ 22 (`package.json` engines) and commit `.npmrc` with `ignore-scripts=true`.
- **Why:** a clean-clone check showed `npm install` otherwise triggers npm's default `node-gyp rebuild` for `better-sqlite3` 13.2.0, which fails on machines without the Visual Studio C++ workload. Version 13.2.0 already bundles `prebuilds/win32-x64.node` (plus other platforms) inside the npm tarball, so skipping lifecycle scripts makes `npm install` fast and toolchain-free (and reduces supply-chain script exposure). Verified from a fresh clone: `npm install` → `init-env` → seed → 38/38 tests passing → HTTPS `/health` OK.

## Where the AI was wrong and how I caught it
