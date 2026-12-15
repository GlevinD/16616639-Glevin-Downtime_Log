# PROMPTS.md

A record of the prompts used in this project, in the order they were given.

## Prompt 1 — Build the project step by step

Build "The CNC Shop-Floor Downtime Log" from scratch in this repo (Node.js + Express + SQLite via better-sqlite3, vanilla-JS offline PWA, HTTPS only on port 8080 using mkcert certs in ./certs). Work in this exact order and make a small git commit after each numbered step (never read, print or commit .env; never write secrets into code).

FIRST write DESIGN.md (1-2 pages) and ASSUMPTIONS.md, commit them, and only then write any application code.

## Promt 2 - u do one thing gimme the results in step by step order so that i can work along with it

Decisions to document:
      (a) operators tag in 2 taps, tags are provisional; only supervisor-confirmed or uncontested tags count in the "% tagged" metric; untagged and disputed time             is shown separately.
      (b) Tags are append-only events with a client UUID (idempotent sync); two different reasons on the same stop from different users/tablets make the stop                 DISPUTED until the supervisor resolves it, with both tags kept.
      (c) Shift sign-off stores a frozen snapshot with a SHA-256 hash chain; DB triggers block UPDATE/DELETE on tag_events, snapshots and amendments; later                   corrections are amendments (original, new value, who, why, when); reports show as-signed vs current; GET /audit/verify recomputes the chain.
      (d) Stops are clipped at shift boundaries in IST (A 06:00-14:00, B 14:00-22:00, C 22:00-06:00), e.g. S-1003 = 20 min in A and 25 min in B; open stops (end              null) count up to now or shift end.
      (e) Every tag stores taxonomy_version; unknown v4 codes are accepted and flagged needs_mapping, never rejected. (f) Split and merge are supervisor-only and             non-destructive.
      (g) plant_id on every table for a future second plant.
      (h) Tablets store no PIN or token; only queued tag payloads in IndexedDB.
      (i) Frontend must work on 2018 Android Chrome (no optional chaining, small bundle).

## Promt 3 - tell me the tech stack required for this

Scaffold: Express HTTPS server, /health, static ./public, npm scripts start/seed/test, config from .env.

## Promt 4 - desgin the schema and the database part of this keeping all the neccessary factors

SQLite schema + seed: plants, cells (C1-C6), 24 machines (M01-M24, 4 per cell), tablets TAB-C1..C6, users with hashed PINs (Ravi 1111 operator, Meena 2222 operator, Karthik 3333 operator, Anitha 4444 supervisor, Suresh 5555 manager), taxonomy v3 with sub-reasons and rules, stops, stop_segments, stop_merges, tag_events, shift_signoffs, amendments. Seed these stops: S-1001 M01 2026-11-10T06:12+05:30 to 06:31; S-1003 M05 13:40 to 14:25; S-1004 M05 14:25 to 14:40; S-1005 M09 21:30 to 22:30; S-1006 M09 22:50 to null; S-1007 M13 2026-11-11T05:40 to 06:20; S-1008 M21 10:00 to 10:03; S-1009 M21 10:03 to 10:41 (all +05:30, 2026-11-10 unless stated).
   Taxonomy v3: Machine breakdown (Mechanical fault; Electrical fault; Hydraulic/coolant; Spindle/axis; Controller/software = comment>=10 chars);
   Tooling (Scheduled tool change; Tool broken = comment>=10;Tool offset adj; Waiting for tool room);
   Changeover/setup (New job setup; Fixture change; Program loading & first-piece);
   Waiting for material (Raw material unavailable; Fixtures/gauges; Quality clearance; Wrong location) requires part numbers;
   Waiting for people (Operator absent; Waiting for supervisor/maintenance/programmer);
   Program/drawing (Drawing missing/wrong rev; Program error; Customer approval) comment>=10 required; Quality hold/Safety (Quality: 1st-piece/inspector/rework;       Safety: Near miss/injury/inspection) comment>=10 required;
   Breaks (Tea/meal break; Shift handover; Safety briefing);
   Planned maint/No prod (PM/Calibration/Cleaning; No order/Holiday/Trial run) supervisor-only.

## Promt 5 - autentication and validation step 

Auth and validation: PIN login returning a short-lived token, role middleware, server-side validation of reasons, sub-reasons, comment length, part number format and supervisor-only reasons, with clear error messages.

## Promt 6 - next step

API: POST /tags and batch POST /sync (idempotent), conflict/dispute logic, supervisor confirm/resolve, split (segment durations must sum exactly to the stop), merge (adjacent stops on same machine), shift report (top drivers per shift, % tagged confirmed-only, disputed and untagged minutes), sign-off, amendments, audit verify, and an SSE stream for the live manager screen.

## Promt 7 - next step

PWA frontend: manifest, service worker caching the app shell, big glove-friendly 2-tap tablet screen scoped to the tablet's cell, offline queue in IndexedDB with "queued" badge and auto-sync on reconnect, supervisor screen (disputes, split/merge, sign-off, amendments), manager live dashboard + daily report.

## Promt 8 - can u do the testing and check the complete file before pushing into the repository

Tests for: shift clipping (S-1003, S-1007), open stop, dispute logic, validation rules, split sum rule, hash-chain tamper detection, trigger blocks on UPDATE/DELETE. Run them and fix failures.

## Promt 9 - next step required for this

Review the codebase as a strict reviewer (bugs, timezone errors, races, security), fix important issues, then write README.md with exact clean-clone steps (install, mkcert, seed, start, PINs, and how an evaluator can disconnect the network, tag stops offline on TAB-C2, reconnect, and verify sync and the Ravi-vs-Meena conflict on S-1003) and a DECISIONS.md skeleton with 'What works / What partly works / What I did not do', ADR entries, and an empty section 'Where the AI was wrong and how I caught it'. Do not create PROMPTS.md content for me and do not write my approach document.
Keep the code simple enough that I can explain every line. After each step, tell me what changed and what to check.

## Prompt 10 — Push to GitHub in a specific commit order and add collaborator

how to push this whole project to repository of github using git like step by step need to push the whole project first design.md and then the decisions.md then assumptions.md after that the real code starts like frist the step 1 goes and then step 2 goes like wise for step 3,4,5,6 and 7 and yeah remember i need to collabrate with the another github account so need to had him as well so keep username of him as  pct so first need to collabrate with that guy and then start pushing into the github repo according to the design.md file

## Prompt 11 — Add this file

promt.md file needed
