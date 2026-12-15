'use strict';

// Seeds the demo data set. Assumes the schema already exists.
const { TAXONOMY_VERSION, TAXONOMY_V3 } = require('./taxonomy-data');
const { newSalt, hashPin } = require('./pins');
const { shiftForInstant, clipStopToShifts } = require('./shifts');

const PLANT_ID = 'P1';

// Seed users. PINs are hashed before storage and never returned by the API.
const SEED_USERS = [
  { username: 'ravi', display_name: 'Ravi', role: 'operator', pin: '1111' },
  { username: 'meena', display_name: 'Meena', role: 'operator', pin: '2222' },
  { username: 'karthik', display_name: 'Karthik', role: 'operator', pin: '3333' },
  { username: 'anitha', display_name: 'Anitha', role: 'supervisor', pin: '4444' },
  { username: 'suresh', display_name: 'Suresh', role: 'manager', pin: '5555' }
];

// Times are IST (+05:30); they are converted to UTC epoch ms when inserted.
const SEED_STOPS = [
  { id: 'S-1001', machine_id: 'M01', start: '2026-11-10T06:12:00+05:30', end: '2026-11-10T06:31:00+05:30' },
  { id: 'S-1003', machine_id: 'M05', start: '2026-11-10T13:40:00+05:30', end: '2026-11-10T14:25:00+05:30' },
  { id: 'S-1004', machine_id: 'M05', start: '2026-11-10T14:25:00+05:30', end: '2026-11-10T14:40:00+05:30' },
  { id: 'S-1005', machine_id: 'M09', start: '2026-11-10T21:30:00+05:30', end: '2026-11-10T22:30:00+05:30' },
  { id: 'S-1006', machine_id: 'M09', start: '2026-11-10T22:50:00+05:30', end: null },
  { id: 'S-1007', machine_id: 'M13', start: '2026-11-11T05:40:00+05:30', end: '2026-11-11T06:20:00+05:30' },
  { id: 'S-1008', machine_id: 'M21', start: '2026-11-10T10:00:00+05:30', end: '2026-11-10T10:03:00+05:30' },
  { id: 'S-1009', machine_id: 'M21', start: '2026-11-10T10:03:00+05:30', end: '2026-11-10T10:41:00+05:30' }
];

function seedDatabase(db) {
  const now = Date.now();
  const insertPlant = db.prepare('INSERT INTO plants (plant_id, name, timezone, created_at) VALUES (?, ?, ?, ?)');
  const insertCell = db.prepare('INSERT INTO cells (id, plant_id, name) VALUES (?, ?, ?)');
  const insertMachine = db.prepare('INSERT INTO machines (id, plant_id, cell_id, name) VALUES (?, ?, ?, ?)');
  const insertTablet = db.prepare('INSERT INTO tablets (id, plant_id, cell_id, label) VALUES (?, ?, ?, ?)');
  const insertUser = db.prepare(
    'INSERT INTO users (id, plant_id, username, display_name, role, pin_hash, pin_salt, active) VALUES (?, ?, ?, ?, ?, ?, ?, 1)'
  );
  const insertReason = db.prepare(
    'INSERT INTO taxonomy_reasons (plant_id, version, code, label, supervisor_only, requires_comment, comment_min_length, requires_part_number, sort_order) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const insertSubreason = db.prepare(
    'INSERT INTO taxonomy_subreasons (plant_id, version, reason_code, code, label, supervisor_only, requires_comment, comment_min_length, requires_part_number, sort_order) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const insertStop = db.prepare(
    'INSERT INTO stops (id, plant_id, machine_id, start_at, end_at, status, parent_stop_id, created_by, created_at, updated_at) ' +
    "VALUES (?, ?, ?, ?, ?, 'active', NULL, 'seed', ?, ?)"
  );
  const insertSegment = db.prepare(
    'INSERT INTO stop_segments (plant_id, stop_id, shift_date, shift_code, start_at, end_at, minutes) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );

  const run = db.transaction(function () {
    insertPlant.run(PLANT_ID, 'Plant 1', 'Asia/Kolkata', now);

    for (let c = 1; c <= 6; c++) {
      insertCell.run('C' + c, PLANT_ID, 'Cell C' + c);
      insertTablet.run('TAB-C' + c, PLANT_ID, 'C' + c, 'Tablet C' + c);
    }

    for (let m = 1; m <= 24; m++) {
      const id = 'M' + String(m).padStart(2, '0');
      const cell = 'C' + (Math.floor((m - 1) / 4) + 1);
      insertMachine.run(id, PLANT_ID, cell, 'CNC ' + id);
    }

    for (let u = 0; u < SEED_USERS.length; u++) {
      const user = SEED_USERS[u];
      const salt = newSalt();
      insertUser.run(user.username, PLANT_ID, user.username, user.display_name, user.role,
        hashPin(user.pin, salt), salt);
    }

    TAXONOMY_V3.forEach(function (reason, rIndex) {
      insertReason.run(PLANT_ID, TAXONOMY_VERSION, reason.code, reason.label,
        reason.supervisor_only ? 1 : 0,
        reason.requires_comment ? 1 : 0,
        reason.comment_min_length || 10,
        reason.requires_part_number ? 1 : 0,
        rIndex);
      reason.subreasons.forEach(function (sub, sIndex) {
        insertSubreason.run(PLANT_ID, TAXONOMY_VERSION, reason.code, sub.code, sub.label,
          sub.supervisor_only ? 1 : 0,
          sub.requires_comment ? 1 : 0,
          sub.comment_min_length || 10,
          sub.requires_part_number ? 1 : 0,
          sIndex);
      });
    });

    SEED_STOPS.forEach(function (stop) {
      const startMs = Date.parse(stop.start);
      const endMs = stop.end === null ? null : Date.parse(stop.end);
      insertStop.run(stop.id, PLANT_ID, stop.machine_id, startMs, endMs, now, now);
      if (endMs === null) {
        // Open stop: one placeholder segment for its starting shift; reports clip at read time.
        const sh = shiftForInstant(startMs);
        insertSegment.run(PLANT_ID, stop.id, sh.shift_date, sh.shift_code, startMs, null, null);
      } else {
        const segments = clipStopToShifts(startMs, endMs, null);
        segments.forEach(function (seg) {
          insertSegment.run(PLANT_ID, stop.id, seg.shift_date, seg.shift_code,
            seg.start_at, seg.end_at, (seg.end_at - seg.start_at) / 60000);
        });
      }
    });
  });

  run();
  return {
    plant: PLANT_ID,
    users: SEED_USERS.length,
    cells: 6,
    machines: 24,
    tablets: 6,
    stops: SEED_STOPS.length,
    taxonomy_reasons: TAXONOMY_V3.length,
    taxonomy_subreasons: TAXONOMY_V3.reduce(function (n, r) { return n + r.subreasons.length; }, 0)
  };
}

module.exports = { seedDatabase, PLANT_ID, SEED_USERS, SEED_STOPS, TAXONOMY_VERSION, TAXONOMY_V3 };
