# The CNC Shop-Floor Downtime Log — Design

## 1. Purpose and users

A shop-floor log for CNC machining cells. Operators record why a machine stopped, supervisors
confirm/resolve, correct data and sign off shifts, and managers watch a live dashboard and a daily
report.

| Role | Typical user | Can do |
|---|---|---|
| Operator | Ravi, Meena, Karthik | Tag stops from a cell tablet (`POST /tags`, `POST /sync`), view own tablet's cell |
| Supervisor | Anitha | Confirm / resolve disputes, split / merge stops, sign off shifts, file amendments, view reports and audit |
| Manager | Suresh | Live dashboard (SSE), shift / daily reports, audit verification (read-only) |

Six cells `C1..C6`, four machines per cell (`M01..M24`), one tablet per cell (`TAB-C1..TAB-C6`).
A single plant `P1` is seeded, but **every table carries `plant_id`** so a second plant can be added
without a schema rewrite (g).

## 2. Data model (SQLite, UTC epoch milliseconds)

All instants are stored as integer UTC epoch ms. IST is a fixed `+05:30` offset (no DST), applied
only when mapping an instant to a shift/date. This avoids storing ambiguous local timestamps.

- `plants`, `cells`, `machines`, `tablets`, `users` (PIN hashes + salts, roles, plant).
- `taxonomy_reasons`, `taxonomy_subreasons`: versioned per plant, with rule flags
  (`supervisor_only`, `requires_comment`, `comment_min_length`, `requires_part_number`).
- `stops`: `id`, machine, `start_at`, `end_at` (NULL = open), `status` (`active|split|merged`),
  `parent_stop_id`, audit timestamps. Only `active` stops count in reports.
- `stop_segments`: derived shift-clipped pieces `(stop_id, shift_date, shift_code, start_at, end_at,
  minutes)`. Closed stops get one row per intersecting shift; an open stop has one open placeholder
  row and reports compute its clipping at read time.
- `tag_events`: append-only operator/supervisor tags. `event_uuid` is UNIQUE (client-generated,
  idempotent sync), plus user, tablet, stop, reason/subreason codes, comment, part number,
  `taxonomy_version`, `needs_mapping`, client `created_at`, server `received_at`.
- `stop_resolutions`: supervisor confirm/resolve decisions: `kind` (`confirm|resolve`),
  `chosen_event_id`, `max_event_id`, who, note, when.
- `stop_merges`: lineage of a merge (merged stop id, source ids JSON, who, when).
- `shift_signoffs`: frozen snapshot JSON + `snapshot_hash`, `prev_hash`, `chain_hash`, signer, time.
- `amendments`: post-sign-off corrections: signoff, stop, `original_value`, `new_value`, `why`, who, when.

DB triggers abort any `UPDATE` or `DELETE` on `tag_events`, `shift_signoffs` and `amendments`.

## 3. Two-tap tagging, conflicts and the "% tagged" metric (a, b, e)

**Two taps.** On the tablet an operator first picks the stop (already scoped to the tablet's cell),
then taps a top-level reason and taps a sub-reason. If the rule for that sub-reason demands a
comment or part number, a small inline field must be filled before submitting; that is data entry,
not a third choice. Tags are **provisional** when submitted.

**Append-only events + idempotency.** Each tag is an immutable event with a client UUID. `POST /tags`
and each item in `POST /sync` first look up `event_uuid`; an existing UUID is a successful
`duplicate` and never inserts twice. Both tags are kept on conflict; nothing is overwritten.

**Dispute rule.** A "choice" is `(reason_code, subreason_code)`. An "actor" is
`(user_id, tablet_id or "")`. A stop is **DISPUTED** when events not covered by a later supervisor
resolution contain two different choices from two different actors (different user or different
tablet). Same choice from two users is not a dispute. Same user/tablet changing their mind resolves
to the newest event. A resolution stores `max_event_id`. Events received after it are compared with
the supervisor's chosen tag: a different choice from a different actor reopens the dispute, a tag
agreeing with the chosen choice leaves the stop confirmed (chosen event stays counted), and a
different choice from the same actor makes the stop uncontested again pending confirmation.

**Stop tag state** (computed from events + latest resolution):

1. *untagged* — no events.
2. *disputed* — conflicting choices by different actors; no counted tag.
3. *uncontested* — one choice (one or more actors); the latest relevant event is the provisional
   counted tag.
4. *confirmed* — the latest resolution covers every event on the stop (or no newer events exist);
   the chosen event is the counted tag. Resolving a dispute is also a confirmation.

**Metric.** For each stop's clipped minutes in a shift:
`tagged_minutes = confirmed_minutes + uncontested_minutes`.
The headline `tagged_pct = tagged_minutes / total_minutes` follows decision (a): a tag counts when it
is supervisor-confirmed **or uncontested**. Disputed and untagged minutes are reported separately
and never enter top drivers. Because step 5 also asks for "% tagged confirmed-only", the report
exposes `confirmed_only_pct = confirmed_minutes / total_minutes` next to `tagged_pct`, so the strict
view is always visible. Top drivers group counted minutes (confirmed + uncontested) by reason.

**Taxonomy versioning.** Every tag stores `taxonomy_version` (default 3 when omitted). If that
version exists in the DB, codes and rules are enforced strictly. If the version is unknown (for
example v4 sent by a newer tablet), the tag is **accepted**, `needs_mapping = 1` is stored, and
only structural checks run (non-empty codes, length limits); it is never rejected for unknown
codes. Labels for unknown codes display the raw code until mapped.

**Validation (v3).** Reason and sub-reason must exist and match; supervisor-only reasons
(`Planned maint/No prod`) return 403 for operators; comment ≥ 10 characters where required
(`Controller/software`, `Tool broken`, all `Program/drawing` and `Quality hold/Safety` sub-reasons);
part number matching `^PN-\d{5}$` for all `Waiting for material` sub-reasons. Unknown v3 codes are
400 with a clear message.

## 4. Shifts and clipping in IST (d)

Shifts are fixed IST windows keyed by the date the shift **starts**:

| Shift | IST window | `shift_date` |
|---|---|---|
| A | 06:00–14:00 | that calendar date |
| B | 14:00–22:00 | that calendar date |
| C | 22:00–06:00 next day | the date of 22:00 |

A stop is clipped at every boundary; each piece belongs to exactly one shift. Examples from seed:

- `S-1003` 13:40–14:25 on 2026-11-10 → shift A 2026-11-10: 20 min; shift B 2026-11-10: 25 min.
- `S-1007` 05:40–06:20 on 2026-11-11 → shift C 2026-11-10: 20 min; shift A 2026-11-11: 20 min.

A stop spanning several shifts produces one segment per shift. An open stop (`end_at IS NULL`) counts
in each overlapping shift up to `min(now, shift_end)`. A report's date is a `shift_date`, so the
daily report for 2026-11-10 covers A, B and C of that date (C runs into 2026-11-11 morning).

## 5. Sign-off, hash chain and amendments (c)

`POST /shifts/signoff` (supervisor) freezes the computed shift report into `shift_signoffs`:
`snapshot_json`, `snapshot_hash = SHA-256(snapshot_json)`, `prev_hash` (previous sign-off's
`chain_hash` for the plant, or 64 zeros), and
`chain_hash = SHA-256(prev_hash | snapshot_hash | plant | shift_date | shift_code | signed_by | signed_at)`.
There is at most one sign-off per plant/date/shift. Triggers block UPDATE/DELETE on sign-offs,
tag events and amendments.

Once any shift touched by a stop is signed off, tagging, confirming, resolving, splitting or merging
that stop returns 409 — corrections go through amendments. `POST /amendments` records
`original_value` (the counted tag in the current view, or null), `new_value` (a validated v3 tag),
`why`, who and when. The as-signed snapshot never changes; the **current** view of a signed shift is
the snapshot with amendments applied in order (tag replacement). Reports return
`as_signed`, `current` and the amendment list; unsigned shifts return `as_signed: null` and live
`current`. `GET /audit/verify` recomputes every snapshot hash and chain link per plant and reports
`ok` and any problems.

## 6. Split and merge (f)

Both are supervisor-only and non-destructive: no stop or tag event is deleted.

- **Split** (`POST /stops/:id/split`, closed active stop): body `{ "parts": [{ "minutes": 20 }, ...] }`.
  At least two positive whole-minute parts whose sum must equal the stop duration exactly (400
  otherwise). Children are created as `S-1003.1`, `S-1003.2`, ... with `parent_stop_id`; the
  original is marked `split` and stops counting. Tags stay on the original; children start untagged.
- **Merge** (`POST /stops/merge`, 2+ stops): same machine, closed, active, and exactly adjacent
  (each next `start_at` equals previous `end_at`). The new stop spans first start to last end
  (id `A+B`), sources are marked `merged` and stop counting, and `stop_merges` records lineage.
  Tags stay on the sources; the merged stop starts untagged.

## 7. API surface

`POST /auth/login`, `GET /auth/me`, `GET /taxonomy`, `GET /health`.
`POST /tags`, `POST /sync` (batch, per-item idempotent), `GET /tablets/:tabletId/stops`,
`GET /stops`, `GET /stops/:id`, `POST /stops/:id/confirm`, `POST /stops/:id/resolve`,
`POST /stops/:id/split`, `POST /stops/merge`, `POST /stops/:id/merge`.
`GET /reports/shift`, `GET /reports/daily`, `POST /shifts/signoff`, `POST /amendments`,
`GET /amendments`, `GET /audit/verify`, `GET /events` (SSE). All bodies JSON; errors are
`{ "error": "clear message" }` with 400/401/403/404/409/429 status.

## 8. Offline PWA and tablet security (h, i)

Vanilla JS, no build step, no frameworks. Scripts avoid optional chaining, nullish coalescing and
other post-2018 syntax; CSS and JS are small hand-written files. `manifest.webmanifest` plus a
service worker cache the app shell (HTML/CSS/JS/icons, including a static copy of taxonomy v3 for
offline two-tap selection). API calls are never cached.

Tablets store **no PIN and no token** anywhere persistent: the session token and user object live
only in a JS variable in memory. IndexedDB holds only queued tag payloads (`event_uuid`, `stop_id`,
`tablet_id`, `user_id`, reason/subreason, comment, part number, taxonomy version, `created_at`).
On submit, the app tries `POST /tags`; on network failure (or `navigator.onLine === false`) it
queues the payload and shows a "queued" badge. On the `online` event (and on app start/focus while
online) it drains the queue through `POST /sync`, removes accepted/duplicate items, removes and
reports rejected items, and refreshes stop state. A reload while offline loses the in-memory session
(login needs the server) but the queue survives. Logout clears memory and the queue is kept.

Supervisor and manager screens are part of the same single-page app; the manager dashboard opens an
EventSource to `/events?token=...` (EventSource cannot send headers, so the short-lived token is a
query parameter over HTTPS only), refreshes on events, and falls back to polling on reconnect.

## 9. Security and consistency

PINs are hashed with per-user random salt + scrypt; comparison is constant-time. Tokens are
HMAC-SHA256 signed payloads (`sub`, `role`, `plant`, `exp`, `iat`) with a 30-minute default TTL and
a secret read from `.env` (never committed). Role middleware guards every route; operator tags must
carry a `tablet_id` and are rejected unless that tablet belongs to the stop's cell (supervisors may
tag from the web without a tablet). There is a bounded in-memory failed-login throttle (5 failures
per IP+user in 5 minutes). HTTPS only on port 8080 (mkcert certs in `./certs`), HSTS, strict CSP,
`X-Content-Type-Options`, `X-Frame-Options`; JSON body limit; all SQL uses prepared statements;
frontend renders user text with `textContent`. Mutations run in SQLite transactions. SSE
broadcasts after committed writes from an in-process event bus.
