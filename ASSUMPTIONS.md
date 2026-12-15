# Assumptions and interpretations

1. **Repo location.** The project lives in its own git repository folder (`cnc-downtime-log`); the
   home directory was not a repo. The app root is the repository root.
2. **Plant and IDs.** One seeded plant `P1`. IDs are readable text: cells `C1..C6`, machines `M01..M24`
   (`C1` = M01–M04, `C2` = M05–M08, `C3` = M09–M12, `C4` = M13–M16, `C5` = M17–M20, `C6` = M21–M24),
   tablets `TAB-C1..TAB-C6` (one per cell), users `ravi`, `meena`, `karthik`, `anitha`, `suresh`.
3. **PINs.** Seed PINs are hashed with scrypt and a random salt in the database. PINs are never
   stored in plaintext, returned by the API, or written to client storage.
4. **Time.** Instants are stored as UTC epoch milliseconds. IST is a fixed +05:30 offset. `shift_date`
   is the IST date on which the shift starts, so shift C of 2026-11-10 runs 2026-11-10 22:00 IST to
   2026-11-11 06:00 IST. A day's report covers A, B and C with that `shift_date`.
5. **Rule placement in taxonomy v3.** `comment >= 10` applies to `Controller/software` and
   `Tool broken` individually, and to every sub-reason under `Program/drawing` and `Quality hold/Safety`.
   `part_number` (`^PN-\d{5}$`) applies to every sub-reason under `Waiting for material`.
   `Planned maint/No prod` (reason and all sub-reasons) is supervisor-only. Comments and part numbers
   are trimmed before checks; optional comment max 500 chars, part number max 32 chars, codes max 80.
6. **"Different reasons".** A choice is `(reason_code, subreason_code)`. "Different users/tablets"
   means a different `(user_id, tablet_id)` actor. A conflict requires both a different choice and a
   different actor. Multiple identical choices are not a dispute. Tags received after a resolution
   are compared with the supervisor's chosen tag: a different choice from a different actor reopens
   the dispute; an agreeing choice keeps the stop confirmed; a different choice from the same actor
   makes it uncontested again (pending confirmation).
7. **Confirmed vs uncontested.** An uncontested tag is provisional but counts in the headline
   `tagged_pct` (decision a). `confirmed_only_pct` counts only supervisor-confirmed/resolved minutes
   (wording in step 5). Disputed and untagged minutes are separate buckets and are never in top drivers.
   A disputed stop's whole duration (all its shift segments) is disputed.
8. **Seed tags.** No tag events are seeded. Every seeded stop starts untagged so the evaluator can
   create the Ravi-vs-Meena conflict on S-1003 from a clean state.
9. **Sign-off lock.** A label/tag event, confirmation, resolution, split or merge touching any shift
   that is already signed off is rejected with 409; corrections after sign-off use amendments.
   Amendments only replace the counted tag of a stop in that signed shift (not its duration), and the
   current view of a signed shift is the frozen snapshot plus amendments in order. Unsigned shifts
   compute live from stops/tags.
10. **Split.** Only closed, active stops. `parts` are positive whole minutes summing exactly to the
    stop's duration. Children IDs are `<stop_id>.1`, `.2`, ...; the original stays in the DB with
    `status = 'split'`; tags stay on the original and children start untagged. Splits produce stops
    that may still cross shift boundaries and are clipped again.
11. **Merge.** Only two or more closed, active stops on the same machine that are exactly adjacent
    in time (next start == previous end). Source stops stay with `status = 'merged'`; the merged stop
    ID is the sorted source IDs joined with `+`; tags stay on the sources and the merged stop starts
    untagged. Overlapping or gapped stops are rejected.
12. **Open stop.** There is no automatic close job. An open stop counts up to `min(now, shift_end)`
    in every shift it overlaps, including shifts after the one it started in. An open stop cannot be
    split or merged (duration is not fixed). No close endpoint is provided in this version.
13. **Taxonomy versions.** Missing `taxonomy_version` defaults to 3. A version present in the DB is
    validated fully. Any other positive integer version is accepted as unknown, stored as sent with
    `needs_mapping = 1`, and only structurally validated; unknown codes are never rejected for that
    version. Supervisor-only and rule checks cannot be enforced for an unknown version.
14. **Idempotent sync.** `event_uuid` is globally unique. Re-sending an existing UUID returns
    `duplicate` (even if the payload differs) and never creates a second event. A batch sync returns
    200 with per-item `accepted | duplicate | rejected` results; only a malformed batch envelope is 400.
15. **Tablet session.** The token is kept in memory only. An offline page reload therefore requires
    reconnecting to log in again; queued payloads in IndexedDB are unaffected. There is no Background
    Sync API; sync happens on the `online` event, on app start, on focus, and after each enqueue
    attempt if the network is reachable. On localhost, a real Wi-Fi disconnect does not block loopback,
    so browser DevTools "Offline" is the standard way to simulate disconnection.
16. **SSE auth.** `GET /events` accepts the token as `?token=` because browser `EventSource` cannot set
    an Authorization header; the token is short-lived and only sent over HTTPS. API clients may use
    the normal `Authorization: Bearer` header on every other route.
17. **UI default dates.** The report/dashboard date picker defaults to `2026-11-10` to match the
    seeded demo day; any date can be entered. Tablet stop lists show all active stops for the cell
    (newest first), not just today's, so seeded stops remain taggable.
18. **Audit.** `GET /audit/verify` recomputes snapshot hashes and the per-plant chain over sign-offs;
    it does not hash live tag events individually (their immutability is enforced by triggers).
    It returns 200 with `{ ok, problems }` even when tampering is found, so callers can inspect details.
19. **Frontend syntax.** ES2018-safe JavaScript only: no optional chaining, no nullish coalescing, no
    `Array.prototype.flat`, no `Object.fromEntries`, no `String.replaceAll`, no `crypto.randomUUID`
    (UUID v4 is built from `crypto.getRandomValues`). `fetch`, `Promise`, `async/await` and
    `EventSource` are used, all supported by 2018 Android Chrome.
20. **Not included.** No user-management UI, no machine-data ingestion (stops are seeded/DB-created),
    no multi-plant switcher UI, no background push notifications, no offline stop creation.
21. **Operator tags require a tablet.** Every operator tag must include `tablet_id`, and the tablet's
    cell must match the stop's machine cell (403 otherwise). Supervisors may tag from the web without
    `tablet_id` (for example when confirming with a new supervisor tag). The `user_id` in a queued
    payload is informational only: the server always attributes an event to the authenticated token
    owner, and the tablet syncs only queued payloads whose `user_id` is the logged-in user.
22. **Snapshots are trusted only after verification.** If a signed snapshot is corrupted in the
    database, report generation fails with a 500 and logs "Signed snapshot is corrupted"; run
    `GET /audit/verify` to see the hash mismatch.
