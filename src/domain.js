'use strict';

// Business rules: tag state, disputes, split/merge, shift reports, sign-off hash chain, amendments, audit.
const crypto = require('crypto');
const { httpError } = require('./errors');
const { loadTaxonomy, validateTagFields } = require('./validate');
const { shiftWindow, formatIst, clipRangeToShift, clipStopToShifts } = require('./shifts');

const GENESIS_HASH = '0'.repeat(64);

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// Supervisor-only operations are also guarded here (defence in depth; the routes guard them too).
function assertSupervisor(user) {
  if (!user || user.role !== 'supervisor') throw httpError(403, 'This action requires role: supervisor');
}

function round1(n) { return Math.round(n * 10) / 10; }
function round2(n) { return Math.round(n * 100) / 100; }

function makeTaxCache(db, plantId) {
  const cache = {};
  return function getTax(version) {
    if (!Object.prototype.hasOwnProperty.call(cache, version)) {
      cache[version] = loadTaxonomy(db, plantId, version);
    }
    return cache[version];
  };
}

function labelsFor(getTax, version, reasonCode, subreasonCode) {
  const tax = getTax(version);
  let reasonLabel = reasonCode;
  let subreasonLabel = subreasonCode;
  if (tax) {
    for (let i = 0; i < tax.reasons.length; i++) {
      const r = tax.reasons[i];
      if (r.code !== reasonCode) continue;
      reasonLabel = r.label;
      for (let j = 0; j < r.subreasons.length; j++) {
        if (r.subreasons[j].code === subreasonCode) {
          subreasonLabel = r.subreasons[j].label;
          break;
        }
      }
      break;
    }
  }
  return { reason_label: reasonLabel, subreason_label: subreasonLabel };
}

function decorateEvent(row, getTax) {
  const labels = labelsFor(getTax, row.taxonomy_version, row.reason_code, row.subreason_code);
  return {
    event_id: row.id,
    event_uuid: row.event_uuid,
    user_id: row.user_id,
    user_name: row.user_name || row.user_id,
    tablet_id: row.tablet_id || null,
    reason_code: row.reason_code,
    reason_label: labels.reason_label,
    subreason_code: row.subreason_code,
    subreason_label: labels.subreason_label,
    comment: row.comment,
    part_number: row.part_number || null,
    taxonomy_version: row.taxonomy_version,
    needs_mapping: !!row.needs_mapping,
    created_at: row.created_at,
    created_at_ist: formatIst(row.created_at),
    received_at: row.received_at
  };
}

function decorateEventRow(db, eventId, getTax) {
  const row = db.prepare(
    'SELECT e.*, u.display_name AS user_name FROM tag_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.id = ?'
  ).get(eventId);
  return row ? decorateEvent(row, getTax) : null;
}

// ---------------------------------------------------------------------------
// Stops and tag state
// ---------------------------------------------------------------------------

function getStopRow(db, plantId, stopId) {
  const row = db.prepare(
    'SELECT s.*, m.cell_id AS cell_id FROM stops s JOIN machines m ON m.id = s.machine_id WHERE s.id = ? AND s.plant_id = ?'
  ).get(stopId, plantId);
  if (!row) throw httpError(404, 'Stop ' + stopId + ' not found');
  return row;
}

// Computes the stop's tag state from append-only events and the latest supervisor resolution.
// States: untagged | contested as disputed | uncontested (provisional counted) | confirmed.
function getStopTagState(db, plantId, stopId, getTax) {
  const events = db.prepare(
    'SELECT e.*, u.display_name AS user_name FROM tag_events e LEFT JOIN users u ON u.id = e.user_id ' +
    'WHERE e.stop_id = ? AND e.plant_id = ? ORDER BY e.id'
  ).all(stopId, plantId);
  const resRow = db.prepare(
    'SELECT r.*, u.display_name AS resolved_by_name FROM stop_resolutions r LEFT JOIN users u ON u.id = r.resolved_by ' +
    'WHERE r.stop_id = ? AND r.plant_id = ? ORDER BY r.id DESC LIMIT 1'
  ).get(stopId, plantId) || null;

  const decorated = events.map(function (e) { return decorateEvent(e, getTax); });
  const byId = {};
  decorated.forEach(function (d) { byId[d.event_id] = d; });

  const resolution = resRow ? {
    id: resRow.id,
    kind: resRow.kind,
    chosen_event_id: resRow.chosen_event_id,
    max_event_id: resRow.max_event_id,
    resolved_by: resRow.resolved_by,
    resolved_by_name: resRow.resolved_by_name || resRow.resolved_by,
    note: resRow.note,
    resolved_at: resRow.resolved_at,
    resolved_at_ist: formatIst(resRow.resolved_at)
  } : null;

  if (events.length === 0) {
    return { state: 'untagged', tag: null, tags: [], resolution: resolution };
  }

  let relevant = events;
  let chosenRaw = null;
  if (resRow) {
    chosenRaw = null;
    for (let c = 0; c < events.length; c++) {
      if (events[c].id === resRow.chosen_event_id) { chosenRaw = events[c]; break; }
    }
    const after = events.filter(function (e) { return e.id > resRow.max_event_id; });
    if (after.length === 0) {
      const chosen = byId[resRow.chosen_event_id] || null;
      return { state: chosen ? 'confirmed' : 'untagged', tag: chosen, tags: decorated, resolution: resolution };
    }
    // New events arrived after the resolution: compare them with the supervisor's chosen tag.
    relevant = chosenRaw ? [chosenRaw].concat(after) : after;
  }

  // Dispute = two different (reason, subreason) choices from two different (user, tablet) actors.
  let conflict = false;
  for (let i = 0; i < relevant.length && !conflict; i++) {
    for (let j = i + 1; j < relevant.length; j++) {
      const a = relevant[i];
      const b = relevant[j];
      const choiceA = a.reason_code + '|' + a.subreason_code;
      const choiceB = b.reason_code + '|' + b.subreason_code;
      const actorA = a.user_id + '|' + (a.tablet_id || '');
      const actorB = b.user_id + '|' + (b.tablet_id || '');
      if (choiceA !== choiceB && actorA !== actorB) {
        conflict = true;
        break;
      }
    }
  }
  if (conflict) {
    return { state: 'disputed', tag: null, tags: decorated, resolution: resolution };
  }
  const latest = relevant[relevant.length - 1];
  if (resRow && chosenRaw && latest.id !== chosenRaw.id) {
    const chosenChoice = chosenRaw.reason_code + '|' + chosenRaw.subreason_code;
    const latestChoice = latest.reason_code + '|' + latest.subreason_code;
    // A newer tag that agrees with the confirmed choice leaves the stop confirmed.
    if (chosenChoice === latestChoice) {
      return { state: 'confirmed', tag: byId[chosenRaw.id], tags: decorated, resolution: resolution };
    }
  }
  return { state: 'uncontested', tag: byId[latest.id], tags: decorated, resolution: resolution };
}

function getStopView(db, stop, getTax, now) {
  const machine = db.prepare(
    'SELECT m.id, m.name AS machine_name, m.cell_id, c.name AS cell_name FROM machines m JOIN cells c ON c.id = m.cell_id WHERE m.id = ?'
  ).get(stop.machine_id) || {};
  const tagState = getStopTagState(db, stop.plant_id, stop.id, getTax);
  const segments = db.prepare(
    'SELECT shift_date, shift_code, start_at, end_at, minutes FROM stop_segments WHERE stop_id = ? ORDER BY start_at, id'
  ).all(stop.id).map(function (s) {
    return {
      shift_date: s.shift_date,
      shift_code: s.shift_code,
      start_at: s.start_at,
      end_at: s.end_at,
      start_ist: formatIst(s.start_at),
      end_ist: formatIst(s.end_at),
      minutes: s.minutes
    };
  });
  return {
    id: stop.id,
    plant_id: stop.plant_id,
    machine_id: stop.machine_id,
    machine_name: machine.machine_name || stop.machine_id,
    cell_id: machine.cell_id || stop.cell_id || null,
    cell_name: machine.cell_name || null,
    start_at: stop.start_at,
    end_at: stop.end_at,
    start_ist: formatIst(stop.start_at),
    end_ist: formatIst(stop.end_at),
    open: stop.end_at === null,
    minutes: stop.end_at === null ? null : round2((stop.end_at - stop.start_at) / 60000),
    status: stop.status,
    parent_stop_id: stop.parent_stop_id || null,
    state: tagState.state,
    tag: tagState.tag,
    tags: tagState.tags,
    resolution: tagState.resolution,
    segments: segments
  };
}

// Returns the sign-off row of any signed shift that overlaps the stop's time range, else null.
function findSignedShiftForStop(db, stop, now) {
  const effectiveEnd = stop.end_at === null ? now : stop.end_at;
  if (effectiveEnd <= stop.start_at) return null;
  const signoffs = db.prepare('SELECT id, shift_date, shift_code FROM shift_signoffs WHERE plant_id = ? ORDER BY id').all(stop.plant_id);
  for (let i = 0; i < signoffs.length; i++) {
    const so = signoffs[i];
    const win = shiftWindow(so.shift_date, so.shift_code);
    if (stop.start_at < win.end && effectiveEnd > win.start) {
      return { signoff_id: so.id, shift_date: so.shift_date, shift_code: so.shift_code };
    }
  }
  return null;
}

function assertStopNotLocked(db, stop, now) {
  const locked = findSignedShiftForStop(db, stop, now);
  if (locked) {
    throw httpError(409, 'Shift ' + locked.shift_code + ' ' + locked.shift_date + ' is already signed off; file an amendment instead');
  }
}

// ---------------------------------------------------------------------------
// Tag events
// ---------------------------------------------------------------------------

// Creates one tag event, idempotently by event_uuid. Caller wraps batches in a transaction.
// Returns { duplicate, event, stopId }.
function createTagEvent(db, params) {
  const plantId = params.plantId;
  const user = params.user;
  const envelope = params.envelope;
  const now = params.now || Date.now();
  const getTax = params.getTax || makeTaxCache(db, plantId);

  const existing = db.prepare('SELECT id FROM tag_events WHERE event_uuid = ?').get(envelope.event_uuid);
  if (existing) {
    const row = db.prepare(
      'SELECT e.*, u.display_name AS user_name FROM tag_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.id = ?'
    ).get(existing.id);
    return { duplicate: true, event: decorateEvent(row, getTax), stopId: row.stop_id };
  }

  const stop = getStopRow(db, plantId, envelope.stop_id);
  if (stop.status !== 'active') {
    throw httpError(409, 'Stop ' + stop.id + ' is ' + stop.status + ' and cannot be tagged');
  }
  assertStopNotLocked(db, stop, now);

  // Operators must tag from a tablet, and that tablet must belong to the stop's cell.
  // Supervisors may tag from the web (no tablet_id) or from a valid tablet.
  if (user.role === 'operator' && !envelope.tablet_id) {
    throw httpError(400, 'tablet_id is required for operator tags');
  }
  if (envelope.tablet_id) {
    const tablet = db.prepare('SELECT * FROM tablets WHERE id = ? AND plant_id = ?').get(envelope.tablet_id, plantId);
    if (!tablet) throw httpError(400, 'Unknown tablet_id "' + envelope.tablet_id + '"');
    if (user.role === 'operator' && tablet.cell_id !== stop.cell_id) {
      throw httpError(403, 'Tablet ' + tablet.id + ' is scoped to cell ' + tablet.cell_id +
        '; stop ' + stop.id + ' belongs to cell ' + stop.cell_id);
    }
  }

  const fields = validateTagFields(db, plantId, params.input, user);
  const createdAt = envelope.created_at === null ? now : envelope.created_at;

  const info = db.prepare(
    'INSERT INTO tag_events (event_uuid, plant_id, stop_id, user_id, tablet_id, reason_code, subreason_code, comment, part_number, ' +
    'taxonomy_version, needs_mapping, created_at, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    envelope.event_uuid, plantId, stop.id, user.id, envelope.tablet_id, fields.reason_code, fields.subreason_code,
    fields.comment, fields.part_number, fields.taxonomy_version, fields.needs_mapping, createdAt, now
  );
  const event = decorateEventRow(db, Number(info.lastInsertRowid), getTax);
  return { duplicate: false, event: event, stopId: stop.id };
}

function cleanNote(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw httpError(400, 'note must be a string');
  const trimmed = value.trim();
  if (trimmed.length > 500) throw httpError(400, 'note must be at most 500 characters');
  return trimmed;
}

function parseEventId(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw httpError(400, 'event_id must be a positive integer');
  }
  return value;
}

function maxEventIdForStop(db, stopId) {
  const row = db.prepare('SELECT MAX(id) AS max_id FROM tag_events WHERE stop_id = ?').get(stopId);
  return row && row.max_id ? row.max_id : 0;
}

function insertResolution(db, params) {
  db.prepare(
    'INSERT INTO stop_resolutions (plant_id, stop_id, kind, chosen_event_id, max_event_id, resolved_by, note, resolved_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(params.plantId, params.stopId, params.kind, params.chosenEventId, params.maxEventId, params.user.id, params.note, params.now);
}

// Supervisor chooses one of the tags on a disputed stop. Both tags stay in tag_events.
function resolveDispute(db, params) {
  assertSupervisor(params.user);
  const plantId = params.plantId;
  const user = params.user;
  const now = params.now || Date.now();
  const getTax = params.getTax || makeTaxCache(db, plantId);
  const stop = getStopRow(db, plantId, params.stopId);
  if (stop.status !== 'active') throw httpError(409, 'Stop ' + stop.id + ' is ' + stop.status + ' and cannot be resolved');
  assertStopNotLocked(db, stop, now);

  const current = getStopTagState(db, plantId, stop.id, getTax);
  if (current.state !== 'disputed') {
    throw httpError(409, 'Stop ' + stop.id + ' is not disputed (current state: ' + current.state + ')');
  }
  const eventId = parseEventId(params.eventId);
  const eventRow = db.prepare('SELECT id FROM tag_events WHERE id = ? AND stop_id = ? AND plant_id = ?').get(eventId, stop.id, plantId);
  if (!eventRow) throw httpError(400, 'event_id ' + eventId + ' does not belong to stop ' + stop.id);

  const note = cleanNote(params.note);
  const maxEventId = maxEventIdForStop(db, stop.id);
  insertResolution(db, { plantId: plantId, stopId: stop.id, kind: 'resolve', chosenEventId: eventId, maxEventId: maxEventId, user: user, note: note, now: now });
  return { stop: getStopView(db, stop, getTax, now) };
}

// Supervisor confirms a tag: picks an existing event, confirms the latest one, or supplies a new
// supervisor tag (reason_code + subreason_code) which is appended as an event and confirmed.
function confirmStop(db, params) {
  assertSupervisor(params.user);
  const plantId = params.plantId;
  const user = params.user;
  const now = params.now || Date.now();
  const getTax = params.getTax || makeTaxCache(db, plantId);
  const stop = getStopRow(db, plantId, params.stopId);
  if (stop.status !== 'active') throw httpError(409, 'Stop ' + stop.id + ' is ' + stop.status + ' and cannot be confirmed');
  assertStopNotLocked(db, stop, now);

  const body = params.body || {};
  const current = getStopTagState(db, plantId, stop.id, getTax);
  const note = cleanNote(body.note);
  const hasNewTag = body.reason_code !== undefined || body.subreason_code !== undefined;
  let chosenEventId = null;

  if (hasNewTag) {
    const fields = validateTagFields(db, plantId, body, user);
    const uuid = crypto.randomUUID();
    const info = db.prepare(
      'INSERT INTO tag_events (event_uuid, plant_id, stop_id, user_id, tablet_id, reason_code, subreason_code, comment, part_number, ' +
      'taxonomy_version, needs_mapping, created_at, received_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(uuid, plantId, stop.id, user.id, fields.reason_code, fields.subreason_code, fields.comment,
      fields.part_number, fields.taxonomy_version, fields.needs_mapping, now, now);
    chosenEventId = Number(info.lastInsertRowid);
  } else if (body.event_id !== undefined && body.event_id !== null) {
    chosenEventId = parseEventId(body.event_id);
    const row = db.prepare('SELECT id FROM tag_events WHERE id = ? AND stop_id = ? AND plant_id = ?').get(chosenEventId, stop.id, plantId);
    if (!row) throw httpError(400, 'event_id ' + chosenEventId + ' does not belong to stop ' + stop.id);
  } else {
    if (current.state === 'disputed') {
      throw httpError(400, 'Stop ' + stop.id + ' is disputed; provide event_id to choose one of the existing tags');
    }
    if (current.state === 'untagged') {
      throw httpError(400, 'Stop ' + stop.id + ' has no tag to confirm; provide event_id or reason_code + subreason_code');
    }
    if (current.state === 'confirmed') {
      throw httpError(409, 'Stop ' + stop.id + ' is already confirmed');
    }
    chosenEventId = current.tag.event_id;
  }

  const kind = (current.state === 'disputed') ? 'resolve' : 'confirm';
  const maxEventId = maxEventIdForStop(db, stop.id);
  insertResolution(db, { plantId: plantId, stopId: stop.id, kind: kind, chosenEventId: chosenEventId, maxEventId: maxEventId, user: user, note: note, now: now });
  return { stop: getStopView(db, stop, getTax, now) };
}

// ---------------------------------------------------------------------------
// Non-destructive split and merge (supervisor only)
// ---------------------------------------------------------------------------

function replaceClosedStopSegments(db, stop) {
  db.prepare('DELETE FROM stop_segments WHERE stop_id = ?').run(stop.id);
  const segments = clipStopToShifts(stop.start_at, stop.end_at, null);
  const ins = db.prepare(
    'INSERT INTO stop_segments (plant_id, stop_id, shift_date, shift_code, start_at, end_at, minutes) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  segments.forEach(function (seg) {
    ins.run(stop.plant_id, stop.id, seg.shift_date, seg.shift_code, seg.start_at, seg.end_at, Math.round((seg.end_at - seg.start_at) / 60000));
  });
}

// Splits a closed active stop into contiguous parts. Sum of part minutes must equal the stop duration.
function splitStop(db, params) {
  assertSupervisor(params.user);
  const plantId = params.plantId;
  const user = params.user;
  const now = params.now || Date.now();
  const getTax = params.getTax || makeTaxCache(db, plantId);
  const stop = getStopRow(db, plantId, params.stopId);
  if (stop.status !== 'active') throw httpError(409, 'Stop ' + stop.id + ' is already ' + stop.status + ' and cannot be split');
  if (stop.end_at === null) throw httpError(400, 'Open stop ' + stop.id + ' cannot be split (it has no fixed duration)');
  assertStopNotLocked(db, stop, now);

  const parts = params.parts;
  if (!Array.isArray(parts) || parts.length < 2) throw httpError(400, 'parts must be an array of at least two { "minutes": n } objects');
  if (parts.length > 50) throw httpError(400, 'Too many parts (maximum 50)');

  let totalMinutes = 0;
  const minutesList = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || typeof part !== 'object' || typeof part.minutes !== 'number' || !Number.isInteger(part.minutes) || part.minutes <= 0) {
      throw httpError(400, 'parts[' + i + '].minutes must be a positive whole number');
    }
    minutesList.push(part.minutes);
    totalMinutes += part.minutes;
  }
  const durationMs = stop.end_at - stop.start_at;
  const expectedMinutes = durationMs / 60000;
  if (totalMinutes * 60000 !== durationMs) {
    throw httpError(400, 'Segment durations (' + totalMinutes + ' min) must sum exactly to the stop duration (' +
      expectedMinutes + ' min)');
  }

  // Mark the original non-destructively; its tags stay on it and it stops counting in reports.
  db.prepare("UPDATE stops SET status = 'split', updated_at = ? WHERE id = ?").run(now, stop.id);
  db.prepare('DELETE FROM stop_segments WHERE stop_id = ?').run(stop.id);

  const insertStop = db.prepare(
    'INSERT INTO stops (id, plant_id, machine_id, start_at, end_at, status, parent_stop_id, created_by, created_at, updated_at) ' +
    "VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)"
  );
  const childIds = [];
  let cursor = stop.start_at;
  for (let i = 0; i < minutesList.length; i++) {
    const childId = stop.id + '.' + (i + 1);
    const exists = db.prepare('SELECT id FROM stops WHERE id = ?').get(childId);
    if (exists) throw httpError(409, 'Generated child stop id ' + childId + ' already exists');
    const partEnd = cursor + minutesList[i] * 60000;
    insertStop.run(childId, plantId, stop.machine_id, cursor, partEnd, stop.id, user.id, now, now);
    const child = db.prepare('SELECT * FROM stops WHERE id = ?').get(childId);
    replaceClosedStopSegments(db, child);
    childIds.push(childId);
    cursor = partEnd;
  }

  const original = getStopRow(db, plantId, stop.id);
  return {
    original: getStopView(db, original, getTax, now),
    parts: childIds.map(function (id) { return getStopView(db, getStopRow(db, plantId, id), getTax, now); })
  };
}

// Merges two or more adjacent closed active stops on the same machine into a new active stop.
function mergeStops(db, params) {
  assertSupervisor(params.user);
  const plantId = params.plantId;
  const user = params.user;
  const now = params.now || Date.now();
  const getTax = params.getTax || makeTaxCache(db, plantId);
  const ids = params.stopIds;
  if (!Array.isArray(ids) || ids.length < 2) throw httpError(400, 'stop_ids must contain at least two stop IDs');
  if (ids.length > 20) throw httpError(400, 'Too many stops to merge (maximum 20)');
  const seen = {};
  ids.forEach(function (id) {
    if (typeof id !== 'string' || !id.trim()) throw httpError(400, 'stop_ids must be non-empty strings');
    if (seen[id]) throw httpError(400, 'Duplicate stop id ' + id + ' in stop_ids');
    seen[id] = true;
  });

  const stops = ids.map(function (id) { return getStopRow(db, plantId, id); });
  stops.forEach(function (s) {
    if (s.status !== 'active') throw httpError(409, 'Stop ' + s.id + ' is ' + s.status + ' and cannot be merged');
    if (s.end_at === null) throw httpError(400, 'Open stop ' + s.id + ' cannot be merged');
    assertStopNotLocked(db, s, now);
  });
  const machineId = stops[0].machine_id;
  stops.forEach(function (s) {
    if (s.machine_id !== machineId) {
      throw httpError(400, 'All stops must be on the same machine (' + stops[0].id + ' is on ' + machineId + ', ' + s.id + ' is on ' + s.machine_id + ')');
    }
  });

  stops.sort(function (a, b) { return a.start_at - b.start_at; });
  for (let i = 1; i < stops.length; i++) {
    if (stops[i].start_at !== stops[i - 1].end_at) {
      throw httpError(400, 'Stops must be adjacent: ' + stops[i - 1].id + ' ends at ' + formatIst(stops[i - 1].end_at) +
        ' but ' + stops[i].id + ' starts at ' + formatIst(stops[i].start_at));
    }
  }

  const mergedId = stops.map(function (s) { return s.id; }).join('+');
  if (db.prepare('SELECT id FROM stops WHERE id = ?').get(mergedId)) {
    throw httpError(409, 'Merged stop id ' + mergedId + ' already exists');
  }
  const startAt = stops[0].start_at;
  const endAt = stops[stops.length - 1].end_at;

  const updateSource = db.prepare("UPDATE stops SET status = 'merged', updated_at = ? WHERE id = ?");
  stops.forEach(function (s) {
    updateSource.run(now, s.id);
    db.prepare('DELETE FROM stop_segments WHERE stop_id = ?').run(s.id);
  });
  db.prepare(
    'INSERT INTO stops (id, plant_id, machine_id, start_at, end_at, status, parent_stop_id, created_by, created_at, updated_at) ' +
    "VALUES (?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?)"
  ).run(mergedId, plantId, machineId, startAt, endAt, user.id, now, now);
  const merged = db.prepare('SELECT * FROM stops WHERE id = ?').get(mergedId);
  replaceClosedStopSegments(db, merged);

  db.prepare(
    'INSERT INTO stop_merges (plant_id, merged_stop_id, source_stop_ids, merged_by, merged_at) VALUES (?, ?, ?, ?, ?)'
  ).run(plantId, mergedId, JSON.stringify(stops.map(function (s) { return s.id; })), user.id, now);

  return {
    merged: getStopView(db, merged, getTax, now),
    sources: stops.map(function (s) { return getStopView(db, getStopRow(db, plantId, s.id), getTax, now); })
  };
}

// ---------------------------------------------------------------------------
// Shift reports
// ---------------------------------------------------------------------------

// Builds summary + top drivers from report entries. Headline tagged_pct counts confirmed AND
// uncontested minutes (decision a); confirmed_only_pct counts only supervisor-confirmed minutes.
function summarizeEntries(entries) {
  let total = 0;
  let confirmed = 0;
  let uncontested = 0;
  let disputed = 0;
  let untagged = 0;
  const drivers = {};

  entries.forEach(function (entry) {
    const minutes = entry.minutes;
    total += minutes;
    if (entry.state === 'confirmed') confirmed += minutes;
    else if (entry.state === 'uncontested') uncontested += minutes;
    else if (entry.state === 'disputed') disputed += minutes;
    else untagged += minutes;

    if ((entry.state === 'confirmed' || entry.state === 'uncontested') && entry.tag) {
      const code = entry.tag.reason_code;
      if (!drivers[code]) {
        drivers[code] = { reason_code: code, reason_label: entry.tag.reason_label, minutes: 0 };
      }
      drivers[code].minutes += minutes;
    }
  });

  const tagged = confirmed + uncontested;
  const pct = function (part, whole) { return whole > 0 ? round1((part / whole) * 100) : 0; };
  const topDrivers = Object.keys(drivers).map(function (code) {
    const d = drivers[code];
    return {
      reason_code: d.reason_code,
      reason_label: d.reason_label,
      minutes: round2(d.minutes),
      pct_of_total: pct(d.minutes, total),
      pct_of_tagged: pct(d.minutes, tagged)
    };
  }).sort(function (a, b) {
    if (b.minutes !== a.minutes) return b.minutes - a.minutes;
    return a.reason_code < b.reason_code ? -1 : 1;
  });

  return {
    summary: {
      total_minutes: round2(total),
      confirmed_minutes: round2(confirmed),
      uncontested_minutes: round2(uncontested),
      disputed_minutes: round2(disputed),
      untagged_minutes: round2(untagged),
      tagged_minutes: round2(tagged),
      tagged_pct: pct(tagged, total),
      confirmed_only_pct: pct(confirmed, total)
    },
    top_drivers: topDrivers
  };
}

// Live report for one shift, clipped in IST. An open stop counts up to min(now, shift end).
function buildShiftReport(db, plantId, shiftDate, shiftCode, now) {
  const win = shiftWindow(shiftDate, shiftCode);
  const getTax = makeTaxCache(db, plantId);
  const stops = db.prepare(
    "SELECT s.*, m.cell_id AS cell_id FROM stops s JOIN machines m ON m.id = s.machine_id " +
    "WHERE s.plant_id = ? AND s.status = 'active' AND s.start_at < ? AND (s.end_at IS NULL OR s.end_at > ?) " +
    "ORDER BY s.start_at, s.id"
  ).all(plantId, win.end, win.start);

  const entries = [];
  stops.forEach(function (stop) {
    const effectiveEnd = stop.end_at === null ? now : stop.end_at;
    const seg = clipRangeToShift(stop.start_at, effectiveEnd, shiftDate, shiftCode);
    if (!seg) return;
    const tagState = getStopTagState(db, plantId, stop.id, getTax);
    entries.push({
      stop_id: stop.id,
      machine_id: stop.machine_id,
      cell_id: stop.cell_id,
      start_at: seg.start_at,
      end_at: seg.end_at,
      start_ist: formatIst(seg.start_at),
      end_ist: formatIst(seg.end_at),
      minutes: round2(seg.minutes),
      open_stop: stop.end_at === null,
      state: tagState.state,
      tag: tagState.tag,
      tags: tagState.tags,
      resolution: tagState.resolution
    });
  });

  const computed = summarizeEntries(entries);
  return {
    plant_id: plantId,
    shift_date: win.shift_date,
    shift_code: win.shift_code,
    shift_start: win.start,
    shift_end: win.end,
    shift_start_ist: formatIst(win.start),
    shift_end_ist: formatIst(win.end),
    generated_at: now,
    entries: entries,
    summary: computed.summary,
    top_drivers: computed.top_drivers
  };
}

function parseAmendment(row) {
  let original = null;
  let newValue = null;
  try { original = JSON.parse(row.original_value); } catch (e) { original = row.original_value; }
  try { newValue = JSON.parse(row.new_value); } catch (e) { newValue = row.new_value; }
  return {
    id: row.id,
    signoff_id: row.signoff_id,
    shift_date: row.shift_date,
    shift_code: row.shift_code,
    stop_id: row.stop_id,
    original_value: original,
    new_value: newValue,
    why: row.why,
    amended_by: row.amended_by,
    amended_by_name: row.amended_by_name || row.amended_by,
    amended_at: row.amended_at,
    amended_at_ist: formatIst(row.amended_at)
  };
}

// Current view of a signed shift = frozen snapshot with amendments applied in order.
function applyAmendmentsToSnapshot(snapshot, amendmentRows, getTax) {
  const view = JSON.parse(JSON.stringify(snapshot));
  if (!view || !Array.isArray(view.entries)) {
    throw new Error('Signed snapshot is corrupted (missing entries); run GET /audit/verify');
  }
  amendmentRows.forEach(function (row) {
    let newValue;
    try { newValue = JSON.parse(row.new_value); } catch (e) { return; }
    const version = typeof newValue.taxonomy_version === 'number' ? newValue.taxonomy_version : 3;
    const labels = labelsFor(getTax, version, newValue.reason_code, newValue.subreason_code);
    let target = null;
    for (let i = 0; i < view.entries.length; i++) {
      if (view.entries[i].stop_id === row.stop_id) { target = view.entries[i]; break; }
    }
    if (!target) return;
    if (target.signed_state === undefined) {
      target.signed_state = target.state;
      target.signed_tag = target.tag;
    }
    const tag = {
      event_id: null,
      event_uuid: null,
      via: 'amendment',
      amendment_id: row.id,
      user_id: row.amended_by,
      user_name: row.amended_by_name || row.amended_by,
      tablet_id: null,
      reason_code: newValue.reason_code,
      reason_label: labels.reason_label,
      subreason_code: newValue.subreason_code,
      subreason_label: labels.subreason_label,
      comment: newValue.comment || '',
      part_number: newValue.part_number || null,
      taxonomy_version: version,
      needs_mapping: !!newValue.needs_mapping,
      created_at: row.amended_at,
      created_at_ist: formatIst(row.amended_at),
      received_at: row.amended_at
    };
    target.state = 'confirmed';
    target.tag = tag;
    target.tags = (target.tags || []).concat([tag]);
    target.amended = true;
  });
  const computed = summarizeEntries(view.entries);
  view.summary = computed.summary;
  view.top_drivers = computed.top_drivers;
  view.amended = amendmentRows.length > 0;
  view.computed_from = 'signed_snapshot+amendments';
  return view;
}

// Report for one shift: as-signed (frozen) vs current (live when unsigned, snapshot+amendments when signed).
function getShiftReport(db, plantId, shiftDate, shiftCode, now) {
  shiftWindow(shiftDate, shiftCode); // validates date + shift code
  const getTax = makeTaxCache(db, plantId);
  const signoff = db.prepare(
    'SELECT s.*, u.display_name AS signed_by_name FROM shift_signoffs s LEFT JOIN users u ON u.id = s.signed_by ' +
    'WHERE s.plant_id = ? AND s.shift_date = ? AND s.shift_code = ?'
  ).get(plantId, shiftDate, shiftCode);

  if (!signoff) {
    const live = buildShiftReport(db, plantId, shiftDate, shiftCode, now);
    return {
      plant_id: plantId,
      shift_date: shiftDate,
      shift_code: shiftCode,
      signed: false,
      signoff: null,
      as_signed: null,
      current: live,
      amendments: []
    };
  }

  const asSigned = JSON.parse(signoff.snapshot_json);
  const amendmentRows = db.prepare(
    'SELECT a.*, u.display_name AS amended_by_name, s.shift_date AS shift_date, s.shift_code AS shift_code ' +
    'FROM amendments a JOIN shift_signoffs s ON s.id = a.signoff_id LEFT JOIN users u ON u.id = a.amended_by ' +
    'WHERE a.signoff_id = ? ORDER BY a.id'
  ).all(signoff.id);
  const current = applyAmendmentsToSnapshot(asSigned, amendmentRows, getTax);

  return {
    plant_id: plantId,
    shift_date: shiftDate,
    shift_code: shiftCode,
    signed: true,
    signoff: {
      id: signoff.id,
      plant_id: signoff.plant_id,
      shift_date: signoff.shift_date,
      shift_code: signoff.shift_code,
      signed_by: signoff.signed_by,
      signed_by_name: signoff.signed_by_name || signoff.signed_by,
      signed_at: signoff.signed_at,
      signed_at_ist: formatIst(signoff.signed_at),
      snapshot_hash: signoff.snapshot_hash,
      prev_hash: signoff.prev_hash,
      chain_hash: signoff.chain_hash
    },
    as_signed: asSigned,
    current: current,
    amendments: amendmentRows.map(parseAmendment)
  };
}

function combineSummaries(summaries) {
  let total = 0, confirmed = 0, uncontested = 0, disputed = 0, untagged = 0;
  summaries.forEach(function (s) {
    total += s.total_minutes;
    confirmed += s.confirmed_minutes;
    uncontested += s.uncontested_minutes;
    disputed += s.disputed_minutes;
    untagged += s.untagged_minutes;
  });
  const tagged = confirmed + uncontested;
  const pct = function (part, whole) { return whole > 0 ? round1((part / whole) * 100) : 0; };
  return {
    total_minutes: round2(total),
    confirmed_minutes: round2(confirmed),
    uncontested_minutes: round2(uncontested),
    disputed_minutes: round2(disputed),
    untagged_minutes: round2(untagged),
    tagged_minutes: round2(tagged),
    tagged_pct: pct(tagged, total),
    confirmed_only_pct: pct(confirmed, total)
  };
}

function getDailyReport(db, plantId, date, now) {
  shiftWindow(date, 'A'); // validates the date
  const shifts = {
    A: getShiftReport(db, plantId, date, 'A', now),
    B: getShiftReport(db, plantId, date, 'B', now),
    C: getShiftReport(db, plantId, date, 'C', now)
  };
  return {
    plant_id: plantId,
    date: date,
    shifts: shifts,
    totals: combineSummaries([shifts.A.current.summary, shifts.B.current.summary, shifts.C.current.summary])
  };
}

// ---------------------------------------------------------------------------
// Sign-off hash chain, amendments, audit
// ---------------------------------------------------------------------------

function computeChainHash(p) {
  return sha256Hex([
    p.prev_hash, p.snapshot_hash, p.plant_id, p.shift_date, p.shift_code, p.signed_by, String(p.signed_at)
  ].join('|'));
}

function signOffShift(db, params) {
  assertSupervisor(params.user);
  const plantId = params.plantId;
  const user = params.user;
  const now = params.now || Date.now();
  const shiftDate = params.shiftDate;
  const shiftCode = params.shiftCode;
  shiftWindow(shiftDate, shiftCode); // validates

  const existing = db.prepare('SELECT id FROM shift_signoffs WHERE plant_id = ? AND shift_date = ? AND shift_code = ?')
    .get(plantId, shiftDate, shiftCode);
  if (existing) throw httpError(409, 'Shift ' + shiftCode + ' ' + shiftDate + ' is already signed off');

  const snapshot = buildShiftReport(db, plantId, shiftDate, shiftCode, now);
  const snapshotJson = JSON.stringify(snapshot);
  const snapshotHash = sha256Hex(snapshotJson);
  const prevRow = db.prepare('SELECT chain_hash FROM shift_signoffs WHERE plant_id = ? ORDER BY id DESC LIMIT 1').get(plantId);
  const prevHash = prevRow ? prevRow.chain_hash : GENESIS_HASH;
  const signedAt = now;
  const chainHash = computeChainHash({
    prev_hash: prevHash,
    snapshot_hash: snapshotHash,
    plant_id: plantId,
    shift_date: shiftDate,
    shift_code: shiftCode,
    signed_by: user.id,
    signed_at: signedAt
  });

  let info;
  try {
    info = db.prepare(
      'INSERT INTO shift_signoffs (plant_id, shift_date, shift_code, signed_by, signed_at, snapshot_json, snapshot_hash, prev_hash, chain_hash) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(plantId, shiftDate, shiftCode, user.id, signedAt, snapshotJson, snapshotHash, prevHash, chainHash);
  } catch (err) {
    if (err && err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw httpError(409, 'Shift ' + shiftCode + ' ' + shiftDate + ' is already signed off');
    }
    throw err;
  }

  return {
    signoff: {
      id: Number(info.lastInsertRowid),
      plant_id: plantId,
      shift_date: shiftDate,
      shift_code: shiftCode,
      signed_by: user.id,
      signed_by_name: user.name || user.id,
      signed_at: signedAt,
      signed_at_ist: formatIst(signedAt),
      snapshot_hash: snapshotHash,
      prev_hash: prevHash,
      chain_hash: chainHash
    },
    as_signed: snapshot
  };
}

function createAmendment(db, params) {
  assertSupervisor(params.user);
  const plantId = params.plantId;
  const user = params.user;
  const now = params.now || Date.now();
  const shiftDate = params.shiftDate;
  const shiftCode = params.shiftCode;
  shiftWindow(shiftDate, shiftCode); // validates

  if (typeof params.why !== 'string' || !params.why.trim()) {
    throw httpError(400, 'why is required (explain the correction)');
  }
  const why = params.why.trim();
  if (why.length > 500) throw httpError(400, 'why must be at most 500 characters');

  const signoff = db.prepare('SELECT id FROM shift_signoffs WHERE plant_id = ? AND shift_date = ? AND shift_code = ?')
    .get(plantId, shiftDate, shiftCode);
  if (!signoff) {
    throw httpError(409, 'Shift ' + shiftCode + ' ' + shiftDate + ' is not signed off yet; edit or tag directly instead');
  }

  const report = getShiftReport(db, plantId, shiftDate, shiftCode, now);
  let entry = null;
  for (let i = 0; i < report.current.entries.length; i++) {
    if (report.current.entries[i].stop_id === params.stopId) { entry = report.current.entries[i]; break; }
  }
  if (!entry) throw httpError(400, 'Stop ' + params.stopId + ' is not part of shift ' + shiftCode + ' ' + shiftDate);

  const fields = validateTagFields(db, plantId, params.newValueInput, user);
  const originalValue = JSON.stringify({ state: entry.state, tag: entry.tag });
  const newValue = JSON.stringify(fields);

  const info = db.prepare(
    'INSERT INTO amendments (plant_id, signoff_id, stop_id, original_value, new_value, why, amended_by, amended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(plantId, signoff.id, entry.stop_id, originalValue, newValue, why, user.id, now);

  const row = db.prepare(
    'SELECT a.*, u.display_name AS amended_by_name, s.shift_date AS shift_date, s.shift_code AS shift_code ' +
    'FROM amendments a JOIN shift_signoffs s ON s.id = a.signoff_id LEFT JOIN users u ON u.id = a.amended_by WHERE a.id = ?'
  ).get(Number(info.lastInsertRowid));
  return { amendment: parseAmendment(row), signoff_id: signoff.id, shift_date: shiftDate, shift_code: shiftCode };
}

function listAllAmendments(db, plantId) {
  return db.prepare(
    'SELECT a.*, u.display_name AS amended_by_name, s.shift_date AS shift_date, s.shift_code AS shift_code ' +
    'FROM amendments a JOIN shift_signoffs s ON s.id = a.signoff_id LEFT JOIN users u ON u.id = a.amended_by ' +
    'WHERE a.plant_id = ? ORDER BY a.id'
  ).all(plantId).map(parseAmendment);
}

// Recomputes every snapshot hash and chain link per plant. Returns { ok, checked, problems }.
function verifyAudit(db, plantId) {
  const rows = db.prepare('SELECT * FROM shift_signoffs WHERE plant_id = ? ORDER BY id').all(plantId);
  const problems = [];
  let prev = GENESIS_HASH;
  rows.forEach(function (row) {
    let parsedOk = true;
    try { JSON.parse(row.snapshot_json); } catch (e) { parsedOk = false; }
    if (!parsedOk) {
      problems.push({ signoff_id: row.id, shift_date: row.shift_date, shift_code: row.shift_code, problem: 'snapshot_json_invalid' });
    }
    const recomputedSnapshotHash = sha256Hex(row.snapshot_json);
    if (recomputedSnapshotHash !== row.snapshot_hash) {
      problems.push({
        signoff_id: row.id, shift_date: row.shift_date, shift_code: row.shift_code, problem: 'snapshot_hash_mismatch',
        expected: recomputedSnapshotHash, stored: row.snapshot_hash
      });
    }
    const recomputedChainHash = computeChainHash({
      prev_hash: row.prev_hash,
      snapshot_hash: row.snapshot_hash,
      plant_id: row.plant_id,
      shift_date: row.shift_date,
      shift_code: row.shift_code,
      signed_by: row.signed_by,
      signed_at: row.signed_at
    });
    if (recomputedChainHash !== row.chain_hash) {
      problems.push({
        signoff_id: row.id, shift_date: row.shift_date, shift_code: row.shift_code, problem: 'chain_hash_mismatch',
        expected: recomputedChainHash, stored: row.chain_hash
      });
    }
    if (row.prev_hash !== prev) {
      problems.push({
        signoff_id: row.id, shift_date: row.shift_date, shift_code: row.shift_code, problem: 'prev_hash_mismatch',
        expected: prev, stored: row.prev_hash
      });
    }
    prev = row.chain_hash;
  });
  return { ok: problems.length === 0, checked: rows.length, problems: problems, verified_at: Date.now() };
}

module.exports = {
  GENESIS_HASH,
  sha256Hex,
  makeTaxCache,
  labelsFor,
  decorateEvent,
  getStopRow,
  getStopTagState,
  getStopView,
  findSignedShiftForStop,
  assertStopNotLocked,
  createTagEvent,
  resolveDispute,
  confirmStop,
  splitStop,
  mergeStops,
  summarizeEntries,
  buildShiftReport,
  applyAmendmentsToSnapshot,
  getShiftReport,
  combineSummaries,
  getDailyReport,
  computeChainHash,
  signOffShift,
  createAmendment,
  listAllAmendments,
  verifyAudit
};
