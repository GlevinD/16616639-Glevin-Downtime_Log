-- The CNC Shop-Floor Downtime Log - SQLite schema
-- Every table carries plant_id for a future second plant.
-- All timestamps are UTC epoch milliseconds (INTEGER).

CREATE TABLE IF NOT EXISTS plants (
  plant_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cells (
  id TEXT PRIMARY KEY,
  plant_id TEXT NOT NULL REFERENCES plants(plant_id),
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS machines (
  id TEXT PRIMARY KEY,
  plant_id TEXT NOT NULL REFERENCES plants(plant_id),
  cell_id TEXT NOT NULL REFERENCES cells(id),
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tablets (
  id TEXT PRIMARY KEY,
  plant_id TEXT NOT NULL REFERENCES plants(plant_id),
  cell_id TEXT NOT NULL REFERENCES cells(id),
  label TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  plant_id TEXT NOT NULL REFERENCES plants(plant_id),
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('operator', 'supervisor', 'manager')),
  pin_hash TEXT NOT NULL,
  pin_salt TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

-- Versioned taxonomy. Rules live on both reasons and sub-reasons; a sub-reason inherits
-- any rule set on its parent reason.
CREATE TABLE IF NOT EXISTS taxonomy_reasons (
  plant_id TEXT NOT NULL REFERENCES plants(plant_id),
  version INTEGER NOT NULL,
  code TEXT NOT NULL,
  label TEXT NOT NULL,
  supervisor_only INTEGER NOT NULL DEFAULT 0,
  requires_comment INTEGER NOT NULL DEFAULT 0,
  comment_min_length INTEGER NOT NULL DEFAULT 10,
  requires_part_number INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (plant_id, version, code)
);

CREATE TABLE IF NOT EXISTS taxonomy_subreasons (
  plant_id TEXT NOT NULL REFERENCES plants(plant_id),
  version INTEGER NOT NULL,
  reason_code TEXT NOT NULL,
  code TEXT NOT NULL,
  label TEXT NOT NULL,
  supervisor_only INTEGER NOT NULL DEFAULT 0,
  requires_comment INTEGER NOT NULL DEFAULT 0,
  comment_min_length INTEGER NOT NULL DEFAULT 10,
  requires_part_number INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (plant_id, version, reason_code, code),
  FOREIGN KEY (plant_id, version, reason_code)
    REFERENCES taxonomy_reasons(plant_id, version, code)
);

-- Stops of machines. Status 'active' counts in reports; 'split' and 'merged' are kept
-- non-destructively and point at their replacements via parent_stop_id / stop_merges.
CREATE TABLE IF NOT EXISTS stops (
  id TEXT PRIMARY KEY,
  plant_id TEXT NOT NULL REFERENCES plants(plant_id),
  machine_id TEXT NOT NULL REFERENCES machines(id),
  start_at INTEGER NOT NULL,
  end_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'split', 'merged')),
  parent_stop_id TEXT REFERENCES stops(id),
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (end_at IS NULL OR end_at > start_at)
);

-- Derived shift-clipped segments. Closed stops have concrete rows per intersecting shift.
-- An open stop has one placeholder row with end_at/minutes NULL; reports clip it at read time.
CREATE TABLE IF NOT EXISTS stop_segments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plant_id TEXT NOT NULL REFERENCES plants(plant_id),
  stop_id TEXT NOT NULL REFERENCES stops(id),
  shift_date TEXT NOT NULL,
  shift_code TEXT NOT NULL CHECK (shift_code IN ('A', 'B', 'C')),
  start_at INTEGER NOT NULL,
  end_at INTEGER,
  minutes REAL,
  UNIQUE (stop_id, shift_date, shift_code)
);

-- Append-only tag events. event_uuid is the client-generated idempotency key.
CREATE TABLE IF NOT EXISTS tag_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_uuid TEXT NOT NULL UNIQUE,
  plant_id TEXT NOT NULL REFERENCES plants(plant_id),
  stop_id TEXT NOT NULL REFERENCES stops(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  tablet_id TEXT REFERENCES tablets(id),
  reason_code TEXT NOT NULL,
  subreason_code TEXT NOT NULL,
  comment TEXT NOT NULL DEFAULT '',
  part_number TEXT,
  taxonomy_version INTEGER NOT NULL,
  needs_mapping INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL
);

-- Supervisor confirm/resolve decisions. max_event_id records the newest tag event the
-- decision covers; later events are evaluated as a fresh round.
CREATE TABLE IF NOT EXISTS stop_resolutions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plant_id TEXT NOT NULL REFERENCES plants(plant_id),
  stop_id TEXT NOT NULL REFERENCES stops(id),
  kind TEXT NOT NULL CHECK (kind IN ('confirm', 'resolve')),
  chosen_event_id INTEGER NOT NULL REFERENCES tag_events(id),
  max_event_id INTEGER NOT NULL,
  resolved_by TEXT NOT NULL REFERENCES users(id),
  note TEXT NOT NULL DEFAULT '',
  resolved_at INTEGER NOT NULL
);

-- Merge lineage (sources become status='merged', merged_stop_id is the new active stop).
CREATE TABLE IF NOT EXISTS stop_merges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plant_id TEXT NOT NULL REFERENCES plants(plant_id),
  merged_stop_id TEXT NOT NULL REFERENCES stops(id),
  source_stop_ids TEXT NOT NULL,
  merged_by TEXT NOT NULL REFERENCES users(id),
  merged_at INTEGER NOT NULL
);

-- Frozen shift sign-off snapshots, chained per plant with SHA-256.
CREATE TABLE IF NOT EXISTS shift_signoffs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plant_id TEXT NOT NULL REFERENCES plants(plant_id),
  shift_date TEXT NOT NULL,
  shift_code TEXT NOT NULL CHECK (shift_code IN ('A', 'B', 'C')),
  signed_by TEXT NOT NULL REFERENCES users(id),
  signed_at INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  chain_hash TEXT NOT NULL,
  UNIQUE (plant_id, shift_date, shift_code)
);

-- Post-sign-off corrections. Append-only; the current view of a signed shift is the frozen
-- snapshot with its amendments applied in order.
CREATE TABLE IF NOT EXISTS amendments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plant_id TEXT NOT NULL REFERENCES plants(plant_id),
  signoff_id INTEGER NOT NULL REFERENCES shift_signoffs(id),
  stop_id TEXT NOT NULL REFERENCES stops(id),
  original_value TEXT NOT NULL,
  new_value TEXT NOT NULL,
  why TEXT NOT NULL,
  amended_by TEXT NOT NULL REFERENCES users(id),
  amended_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_stops_plant_machine_start ON stops (plant_id, machine_id, start_at);
CREATE INDEX IF NOT EXISTS idx_segments_shift ON stop_segments (plant_id, shift_date, shift_code);
CREATE INDEX IF NOT EXISTS idx_tag_events_stop ON tag_events (stop_id, id);
CREATE INDEX IF NOT EXISTS idx_resolutions_stop ON stop_resolutions (stop_id, id);
CREATE INDEX IF NOT EXISTS idx_signoffs_plant ON shift_signoffs (plant_id, id);
CREATE INDEX IF NOT EXISTS idx_amendments_signoff ON amendments (signoff_id, id);

-- Append-only enforcement at the database level.
CREATE TRIGGER IF NOT EXISTS trg_tag_events_no_update
BEFORE UPDATE ON tag_events
BEGIN
  SELECT RAISE(ABORT, 'tag_events is append-only: UPDATE is blocked');
END;

CREATE TRIGGER IF NOT EXISTS trg_tag_events_no_delete
BEFORE DELETE ON tag_events
BEGIN
  SELECT RAISE(ABORT, 'tag_events is append-only: DELETE is blocked');
END;

CREATE TRIGGER IF NOT EXISTS trg_shift_signoffs_no_update
BEFORE UPDATE ON shift_signoffs
BEGIN
  SELECT RAISE(ABORT, 'shift_signoffs is append-only: UPDATE is blocked');
END;

CREATE TRIGGER IF NOT EXISTS trg_shift_signoffs_no_delete
BEFORE DELETE ON shift_signoffs
BEGIN
  SELECT RAISE(ABORT, 'shift_signoffs is append-only: DELETE is blocked');
END;

CREATE TRIGGER IF NOT EXISTS trg_amendments_no_update
BEFORE UPDATE ON amendments
BEGIN
  SELECT RAISE(ABORT, 'amendments is append-only: UPDATE is blocked');
END;

CREATE TRIGGER IF NOT EXISTS trg_amendments_no_delete
BEFORE DELETE ON amendments
BEGIN
  SELECT RAISE(ABORT, 'amendments is append-only: DELETE is blocked');
END;
