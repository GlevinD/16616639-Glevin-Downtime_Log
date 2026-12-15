# The CNC Shop-Floor Downtime Log

Offline-first downtime tagging for CNC machining cells: operators tag stops on cell tablets in two
taps, a supervisor confirms/resolves disputes, splits/merges stops, signs off shifts with a SHA-256
hash chain and files amendments, and a manager watches a live dashboard and daily report.

- **Server:** Node.js + Express + SQLite (`better-sqlite3`), HTTPS only on port 8080 with mkcert certs in `./certs`.
- **Frontend:** vanilla JS offline PWA (no build step, ES2018-safe for 2018 Android Chrome), IndexedDB offline queue, SSE live dashboard.
- **Docs:** [`DESIGN.md`](DESIGN.md), [`ASSUMPTIONS.md`](ASSUMPTIONS.md), [`DECISIONS.md`](DECISIONS.md).

## 1. Clean-clone setup (exact steps)

Prerequisites: **Node.js 22+** (`better-sqlite3` 13 requires Node ≥ 22; tested on Node 22.20), npm,
git, and mkcert.

```bash
git clone <your-repo-url> cnc-downtime-log
cd cnc-downtime-log

# 1) Install dependencies (includes better-sqlite3's bundled native prebuilt for your platform)
npm install
```

The committed `.npmrc` sets `ignore-scripts=true`: `better-sqlite3` 13 ships prebuilt binaries inside
the npm package, so no install script / Visual Studio C++ toolchain is needed. If you override
`.npmrc`, use `npm install --ignore-scripts`.

### 2) Create HTTPS certificates with mkcert (in `./certs`)

Install mkcert if needed:
- Windows: `choco install mkcert -y` (or download the mkcert release `.exe`)
- macOS: `brew install mkcert nss`
- Debian/Ubuntu: `sudo apt install mkcert` (or use the release binary)

Then:

```bash
mkcert -install
mkdir -p certs
mkcert -cert-file certs/cert.pem -key-file certs/key.pem localhost 127.0.0.1 ::1
```

PowerShell equivalent for `mkdir`: `New-Item -ItemType Directory -Force certs`.
`mkcert -install` shows a Windows trust prompt; accept it so Chrome trusts `https://localhost:8080`.
If that prompt is cancelled, import `rootCA.pem` from the folder printed by `mkcert -CAROOT` into
"Trusted Root Certification Authorities" (or click through the browser warning once).
`certs/` is gitignored; never commit private keys.

### 3) Create `.env` (never commit it)

```bash
node scripts/init-env.js
```

This writes `.env` with a freshly generated random `AUTH_SECRET` (the value is not printed).
`.env` is gitignored and is never read/printed by any script except the app at runtime. Without it
you can also copy `.env.example` to `.env` and set a long random `AUTH_SECRET` yourself.

### 4) Seed the database, run tests, start the server

```bash
npm run seed     # resets data/cnc.db and inserts the demo data
npm test         # 38 tests (in-memory DB; no certs or .env needed)
npm start        # HTTPS only: https://localhost:8080
```

Open <https://localhost:8080/health> — it should return `{"status":"ok",...,"db":"ok"}`.
`npm run seed` is repeatable: it deletes and recreates `data/cnc.db`.

### Seed data at a glance

- Plant `P1`; cells `C1..C6`; machines `M01..M24` (4 per cell: C1=M01-M04, C2=M05-M08, C3=M09-M12, C4=M13-M16, C5=M17-M20, C6=M21-M24); tablets `TAB-C1..TAB-C6` (one per cell).
- Taxonomy v3: 9 reasons, 28 sub-reasons, rules (comment ≥ 10 chars, part number `^PN-\d{5}$`, supervisor-only).
- Stops (all IST, 2026-11-10 unless stated): `S-1001` M01 06:12–06:31; `S-1003` M05 13:40–14:25; `S-1004` M05 14:25–14:40; `S-1005` M09 21:30–22:30; `S-1006` M09 22:50–open; `S-1007` M13 2026-11-11 05:40–06:20; `S-1008` M21 10:00–10:03; `S-1009` M21 10:03–10:41.
- No tags are seeded: every stop starts untagged so the conflict walkthrough below is reproducible.

### PINs

| User | Username | PIN | Role | Notes |
|---|---|---|---|---|
| Ravi | `ravi` | `1111` | operator | uses a cell tablet (e.g. TAB-C2) |
| Meena | `meena` | `2222` | operator | uses a cell tablet (e.g. TAB-C2) |
| Karthik | `karthik` | `3333` | operator | uses a cell tablet |
| Anitha | `anitha` | `4444` | supervisor | disputes, split/merge, sign-off, amendments, audit |
| Suresh | `suresh` | `5555` | manager | live dashboard, reports, audit (read-only) |

PINs are hashed with scrypt + per-user salt in SQLite. The login token is short-lived (30 min
default) and lives only in page memory; tablets store no PIN and no token.

## 2. Roles and screens

- **Operator tablet:** open `https://localhost:8080/?tablet=TAB-C2` (the tablet selector on the login
  card is preset from `?tablet=`). Shows only active stops in that tablet's cell. Tap a stop, tap a
  reason, tap a sub-reason → saved (2 taps). Sub-reasons with rules show a small inline
  comment/part-number field before saving.
- **Supervisor:** log in as `anitha`/`4444` → Supervisor screen: disputes, active stops, split, merge,
  shift sign-off, amendments, audit verify.
- **Manager (also supervisor):** log in as `suresh`/`5555` → Live dashboard. The date defaults to
  `2026-11-10` (the seeded demo day; change it or pass `?date=YYYY-MM-DD&shift=A|B|C`). It refreshes
  live via SSE (`/events`) with a 15 s polling fallback.

## 3. Evaluator walkthrough

### A. Disconnect, tag offline on TAB-C2, reconnect, verify sync

1. `npm run seed` then `npm start`. In Chrome (normal or Incognito) open
   `https://localhost:8080/?tablet=TAB-C2` and log in as **Ravi / 1111**. The tablet is scoped to
   **Cell C2** and lists `S-1003` and `S-1004` (both on M05).
2. Simulate disconnection: DevTools → **Network → Offline** (keep the tab open). On a separate
   physical device you can instead turn Wi-Fi off; on localhost itself, loopback still works when
   Wi-Fi is off, so DevTools Offline is the reliable way. A banner says you are offline. (Do not
   reload while offline: the session token is memory-only by design; queued tags survive a reload.)
3. Tap **S-1003** → tap **Machine breakdown** (tap 1) → tap **Electrical fault** (tap 2, no extra
   field needed). A **"1 queued"** badge appears, S-1003 shows a `queued` chip, and the payload is in
   IndexedDB (`cnc-downtime-queue` / store `tag_queue`) with only tag-payload fields — no token, no
   PIN, and localStorage/sessionStorage are empty.
4. Set DevTools → Network → **Online**. The `online` event auto-syncs through `POST /sync`; the
   badge returns to **"0 queued"** and S-1003 shows `UNCONTESTED` and
   "Machine breakdown / Electrical fault – provisional (Ravi)".
5. Optional API check (if mkcert's CA is trusted omit `-k`):
   ```bash
   curl -s -X POST https://localhost:8080/auth/login -H "Content-Type: application/json" \
     -d "{\"username\":\"anitha\",\"pin\":\"4444\"}"
   # copy token from the response, then:
   curl -s https://localhost:8080/stops/S-1003 -H "Authorization: Bearer PASTE_TOKEN"
   ```
   `state` is `uncontested`, `tag.user_id` is `ravi`, `tag.tablet_id` is `TAB-C2`.

### B. Ravi-vs-Meena conflict on S-1003

1. In the tablet tab click **Log out** (queued tags, if any, stay on the tablet; the token is gone).
2. Log in as **Meena / 2222** with `?tablet=TAB-C2` selected. Tap **S-1003** → **Tooling** →
   **Tool broken**. This sub-reason requires a comment of at least 10 characters: enter e.g.
   `Insert chipped on edge` and press **Save tag**.
3. S-1003 becomes **DISPUTED**: both tags are kept (Ravi: Machine breakdown / Electrical fault,
   Meena: Tooling / Tool broken) and none is counted. In reports, S-1003's 20 minutes in shift A
   2026-11-10 and 25 minutes in shift B 2026-11-10 are **disputed minutes**, excluded from
   `% tagged` and top drivers.
4. Log in as **Anitha / 4444** → **Supervisor**. The Disputes card shows both tags with user,
   tablet, time and comment. Optionally add a note and click **Resolve with this tag** on the
   correct tag. S-1003 becomes **CONFIRMED**; the other tag remains in `tag_events` and in the
   stop's `tags` list (both tags kept, nothing overwritten).
5. Log in as **Suresh / 5555** → **Dashboard**, date `2026-11-10`: shift A shows S-1003 as 20 min,
   shift B as 25 min. The cards show `% tagged (confirmed + uncontested)`, `% confirmed only`,
   total, untagged, disputed, confirmed and uncontested minutes; the daily table covers A, B and C of
   the shift date (C runs 22:00–06:00 next morning).

### C. Sign-off, amendments, split/merge, audit

Do split/merge before signing off a shift that overlaps the stops (signed shifts lock their stops).

- **Split:** Supervisor → Split a stop → e.g. `S-1005` with `30,30` (60 min) → children `S-1005.1`
  (30 min in B) and `S-1005.2` (30 min in C); original is kept with status `split` and its tags.
  A sum that does not match (e.g. `30,20`) returns 400
  `Segment durations (50 min) must sum exactly to the stop duration (60 min)`.
- **Merge:** Supervisor → Merge adjacent stops → select `S-1008` and `S-1009` (Ctrl/Cmd-click) →
  `S-1008+S-1009` (41 min); sources are kept with status `merged`, and `stop_merges` records lineage.
- **Sign off:** Supervisor → date `2026-11-10`, shift `A` → **Sign off shift**. The frozen snapshot
  and `snapshot_hash`, `prev_hash`, `chain_hash` are shown. Signing off B next links its `prev_hash`
  to A's `chain_hash`. Any tag/confirm/split/merge touching a signed shift then returns 409
  ("Shift A 2026-11-10 is already signed off; file an amendment instead").
- **Amendment:** on the signed shift choose stop, reason, sub-reason and **Why** → **File amendment**.
  The report now shows **As signed** (unchanged) and **Current** (snapshot + amendments), and the
  amendment list shows original value, new value, who, why, when.
- **Audit:** **Verify audit chain** (or `GET /audit/verify` as supervisor/manager) → `ok: true` and
  the number of sign-offs checked. Tampering with a frozen snapshot/chain link makes it return
  `ok: false` with problem details (see tests).

## 4. API summary

All request/response bodies are JSON. Errors are `{ "error": "clear message" }`.
Auth: `Authorization: Bearer <token>` (SSE also accepts `?token=` because EventSource cannot send headers).

| Method & path | Role | Purpose |
|---|---|---|
| `GET /health` | public | liveness + DB check |
| `POST /auth/login` | public | `{ username, pin }` → short-lived token + user |
| `GET /auth/me` | any | current user |
| `GET /taxonomy?version=3` | any | taxonomy + rules |
| `GET /tablets/:tabletId/stops` | any | tablet's cell, machines and active stops |
| `POST /tags` | operator, supervisor | one tag event, idempotent by `event_uuid` (201 accepted / 200 duplicate) |
| `POST /sync` | operator, supervisor | `{ events: [...] }` → per-item `accepted`/`duplicate`/`rejected` |
| `GET /stops` | supervisor, manager | active stops with state/tags (`?state=disputed&cell_id=C2&status=all`) |
| `GET /stops/:id` | any | stop detail, tags, resolution, segments |
| `POST /stops/:id/confirm` | supervisor | confirm `event_id`, latest tag, or a new supervisor tag (`reason_code`, `subreason_code`, ...) |
| `POST /stops/:id/resolve` | supervisor | `{ event_id, note? }` resolve a dispute with one kept tag |
| `POST /stops/:id/split` | supervisor | `{ parts: [{ minutes: 30 }, { minutes: 30 }] }` |
| `POST /stops/merge` | supervisor | `{ stop_ids: ["S-1008", "S-1009"] }` |
| `POST /stops/:id/merge` | supervisor | `{ other_stop_id }` (alias) |
| `GET /reports/shift?date=YYYY-MM-DD&shift=A` | supervisor, manager | signed? `as_signed`, `current`, amendments |
| `GET /reports/daily?date=YYYY-MM-DD` | supervisor, manager | A, B, C shifts + day totals |
| `POST /shifts/signoff` | supervisor | `{ shift_date, shift_code }` → frozen snapshot + chain hashes |
| `POST /amendments` | supervisor | `{ shift_date, shift_code, stop_id, new_value, why }` |
| `GET /amendments` | supervisor, manager | optional `?shift_date=&shift_code=` |
| `GET /audit/verify` | supervisor, manager | recompute snapshot hashes + chain |
| `GET /events` | supervisor, manager | SSE: `hello`, `tag-created`, `stop-confirmed`, `dispute-resolved`, `stop-split`, `stop-merged`, `shift-signed-off`, `amendment-filed` |

Tag payload:
`{ event_uuid, stop_id, tablet_id, reason_code, subreason_code, comment?, part_number?, taxonomy_version?, created_at? }`.
Operators must send `tablet_id` (their cell's tablet). A known taxonomy version (v3) is validated
fully; an unknown version (e.g. `taxonomy_version: 4`) is accepted with `needs_mapping = 1` and
never rejected for unknown codes.

## 5. Project layout

```
src/
  server.js        HTTPS entry point (port 8080, mkcert certs in ./certs)
  app.js           Express app, routes, SSE, error handler
  domain.js        tag state/disputes, split/merge, reports, sign-off chain, amendments, audit
  shifts.js        IST shift windows + clipping (UTC epoch ms storage)
  validate.js      taxonomy v3 rules, envelope validation
  auth.js          PIN login, token sign/verify, role middleware
  pins.js          scrypt PIN hashing
  schema.sql       SQLite schema (plant_id on every table, append-only triggers)
  seed.js          demo data          taxonomy-data.js  taxonomy v3 single source of truth
  db.js, config.js, errors.js
public/
  index.html, css/app.css, js/app.js, js/idb.js, js/taxonomy.js (generated offline copy)
  sw.js (app-shell cache only), manifest.webmanifest, icons/
scripts/
  seed.js, init-env.js, export-taxonomy.js, make-icons.js
tests/
  shifts.test.js, validation.test.js, domain.test.js, api.test.js, helpers.js
```

## 6. Security notes and limitations

- HTTPS only (TLS 1.2+), HSTS, strict CSP, `nosniff`, `X-Frame-Options: DENY`; no CORS; JSON body limit 100kb; dotfiles and `data/`, `certs/`, `.env` are never served.
- PINs: scrypt + per-user salt, constant-time compare; tokens: HMAC-SHA256 with TTL from `.env`; user reloaded from DB on each request; bounded in-memory login throttle (5 failures per IP+user per 5 min).
- Append-only tables (`tag_events`, `shift_signoffs`, `amendments`) are protected by DB triggers; sign-offs are SHA-256 hash-chained per plant. An amendment never mutates the frozen snapshot.
- Known limits: single-process in-memory SSE bus and login throttle; 4-digit PINs are demo-strength; SSE token is a query parameter (short-lived, HTTPS only); an offline page reload requires reconnecting to log in (queued payloads survive); no Background Sync API (sync runs on `online`, focus, app start, after enqueue/retry and every 15 s); `taxonomy_version` 4 tags can be sent via the API but the tablet UI only offers v3 and there is no mapping screen yet; no stop-creation/close, user-management, or multi-plant UI. See `DECISIONS.md`.

## 7. Regenerating generated files

- Offline tablet taxonomy copy: `npm run export-taxonomy` (writes `public/js/taxonomy.js` from `src/taxonomy-data.js`).
- PWA icons: `npm run make-icons` (writes `public/icons/icon-192.png`, `icon-512.png`).
- If you edit any app-shell file in `public/`, bump `CACHE_NAME` in `public/sw.js` so installed tablets refresh their cached shell.
