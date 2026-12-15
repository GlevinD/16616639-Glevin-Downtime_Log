'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeSeededDb, testUuid, USERS } = require('./helpers');
const domain = require('../src/domain');

const P1 = 'P1';
const NOW = Date.parse('2026-12-01T10:00:00+05:30');

function makeCtx() {
  const db = makeSeededDb();
  const getTax = domain.makeTaxCache(db, P1);
  let uuidSeq = 1000;
  function addTag(user, stopId, reason, sub, extra, now) {
    // Default tablet = the seeded tablet of the stop's cell (operators are cell-scoped).
    const tabletsByCell = { C1: 'TAB-C1', C2: 'TAB-C2', C3: 'TAB-C3', C4: 'TAB-C4', C5: 'TAB-C5', C6: 'TAB-C6' };
    const cellRow = db.prepare('SELECT m.cell_id FROM stops s JOIN machines m ON m.id = s.machine_id WHERE s.id = ?').get(stopId);
    const defaultTablet = cellRow ? tabletsByCell[cellRow.cell_id] : null;
    const input = Object.assign({ reason_code: reason, subreason_code: sub }, extra || {});
    return domain.createTagEvent(db, {
      plantId: P1,
      user: user,
      envelope: {
        event_uuid: (extra && extra.event_uuid) || testUuid(++uuidSeq),
        stop_id: stopId,
        tablet_id: ('tablet_id' in (extra || {})) ? extra.tablet_id : defaultTablet,
        created_at: null
      },
      input: input,
      now: now || NOW,
      getTax: getTax
    });
  }
  function eventCount(stopId) {
    return db.prepare('SELECT COUNT(*) AS n FROM tag_events WHERE stop_id = ?').get(stopId).n;
  }
  function stateOf(stopId) {
    return domain.getStopTagState(db, P1, stopId, getTax);
  }
  return { db: db, getTax: getTax, addTag: addTag, eventCount: eventCount, stateOf: stateOf };
}

function expectStatus(fn, status, pattern) {
  let error = null;
  try { fn(); } catch (e) { error = e; }
  assert.ok(error, 'expected an error');
  assert.equal(error.status, status, 'unexpected status for message: ' + error.message);
  if (pattern) assert.match(error.message, pattern);
  return error;
}

test('seed stores clipped segments: S-1003 = 20 A + 25 B, S-1007 = 20 C + 20 A; S-1006 open placeholder', function () {
  const { db } = makeCtx();
  const rows = function (stopId) {
    return db.prepare('SELECT shift_date, shift_code, minutes, end_at FROM stop_segments WHERE stop_id = ? ORDER BY start_at').all(stopId);
  };
  assert.deepEqual(rows('S-1003').map(function (r) { return r.shift_date + '/' + r.shift_code + ':' + r.minutes; }), ['2026-11-10/A:20', '2026-11-10/B:25']);
  assert.deepEqual(rows('S-1007').map(function (r) { return r.shift_date + '/' + r.shift_code + ':' + r.minutes; }), ['2026-11-10/C:20', '2026-11-11/A:20']);
  assert.deepEqual(rows('S-1005').map(function (r) { return r.shift_date + '/' + r.shift_code + ':' + r.minutes; }), ['2026-11-10/B:30', '2026-11-10/C:30']);
  const open = rows('S-1006');
  assert.equal(open.length, 1);
  assert.equal(open[0].shift_code, 'C');
  assert.equal(open[0].minutes, null);
  assert.equal(open[0].end_at, null);
});

test('dispute logic: different reasons from different users keep both tags and make stop DISPUTED until resolved', function () {
  const ctx = makeCtx();
  const { db, getTax, addTag, stateOf, eventCount } = ctx;

  // Ravi tags S-1003 -> uncontested (provisional, counted).
  const first = addTag(USERS.ravi, 'S-1003', 'machine_breakdown', 'electrical_fault');
  assert.equal(first.duplicate, false);
  let st = stateOf('S-1003');
  assert.equal(st.state, 'uncontested');
  assert.equal(st.tag.user_id, 'ravi');
  assert.equal(eventCount('S-1003'), 1);

  // Same event_uuid again (even with a different reason) is an idempotent duplicate.
  const dup = addTag(USERS.ravi, 'S-1003', 'tooling', 'tool_broken', { event_uuid: first.event.event_uuid, comment: 'Insert chipped on edge' });
  assert.equal(dup.duplicate, true);
  assert.equal(eventCount('S-1003'), 1);

  // Meena tags a different reason on the same stop -> DISPUTED, both tags kept.
  addTag(USERS.meena, 'S-1003', 'tooling', 'tool_broken', { comment: 'Insert chipped on edge' });
  st = stateOf('S-1003');
  assert.equal(st.state, 'disputed');
  assert.equal(st.tag, null);
  assert.equal(st.tags.length, 2);
  assert.equal(eventCount('S-1003'), 2);
  assert.deepEqual(st.tags.map(function (t) { return t.user_name + ':' + t.reason_code; }), ['Ravi:machine_breakdown', 'Meena:tooling']);

  // Operator cannot resolve; supervisor resolves by choosing Ravi's event. Both tags stay.
  expectStatus(function () {
    domain.resolveDispute(db, { plantId: P1, stopId: 'S-1003', user: USERS.ravi, eventId: first.event.event_id, note: 'mine', now: NOW, getTax: getTax });
  }, 403, /supervisor/);
  const resolved = domain.resolveDispute(db, {
    plantId: P1, stopId: 'S-1003', user: USERS.anitha, eventId: first.event.event_id, note: 'Breaker tripped', now: NOW, getTax: getTax
  });
  assert.equal(resolved.stop.state, 'confirmed');
  assert.equal(resolved.stop.tag.reason_code, 'machine_breakdown');
  assert.equal(resolved.stop.tag.user_name, 'Ravi');
  assert.equal(resolved.stop.tags.length, 2);
  assert.equal(eventCount('S-1003'), 2);
  assert.equal(resolved.stop.resolution.kind, 'resolve');

  // Resolving an already-resolved stop is a conflict.
  expectStatus(function () {
    domain.resolveDispute(db, { plantId: P1, stopId: 'S-1003', user: USERS.anitha, eventId: first.event.event_id, now: NOW, getTax: getTax });
  }, 409, /not disputed/);

  // A fresh conflicting tag after the resolution reopens the dispute.
  const third = addTag(USERS.karthik, 'S-1003', 'waiting_for_people', 'operator_absent');
  st = stateOf('S-1003');
  assert.equal(st.state, 'disputed');
  assert.equal(eventCount('S-1003'), 3);

  // Supervisor can confirm a brand-new supervisor tag, which resolves the dispute.
  const confirmed = domain.confirmStop(db, {
    plantId: P1, stopId: 'S-1003', user: USERS.anitha,
    body: { reason_code: 'waiting_for_material', subreason_code: 'raw_material_unavailable', part_number: 'PN-12345', note: 'Waiting for bar stock' },
    now: NOW, getTax: getTax
  });
  assert.equal(confirmed.stop.state, 'confirmed');
  assert.equal(confirmed.stop.tag.reason_code, 'waiting_for_material');
  assert.equal(confirmed.stop.tag.user_id, 'anitha');
  assert.equal(confirmed.stop.tag.part_number, 'PN-12345');
  assert.equal(eventCount('S-1003'), 4);
  assert.ok(third.event.event_id < confirmed.stop.tag.event_id);
});

test('dispute logic: same choice from two users, or same actor with two choices, is not a dispute', function () {
  const ctx = makeCtx();
  const { db, getTax, addTag, stateOf, eventCount } = ctx;

  // Same reason+subreason from Ravi and Meena -> uncontested, latest tag is counted.
  addTag(USERS.ravi, 'S-1001', 'breaks', 'tea_meal_break');
  addTag(USERS.meena, 'S-1001', 'breaks', 'tea_meal_break');
  let st = stateOf('S-1001');
  assert.equal(st.state, 'uncontested');
  assert.equal(st.tag.user_id, 'meena');
  assert.equal(st.tags.length, 2);
  assert.equal(eventCount('S-1001'), 2);

  // Supervisor confirms the uncontested tag.
  const confirmed = domain.confirmStop(db, { plantId: P1, stopId: 'S-1001', user: USERS.anitha, body: {}, now: NOW, getTax: getTax });
  assert.equal(confirmed.stop.state, 'confirmed');
  assert.equal(confirmed.stop.tag.user_id, 'meena');
  expectStatus(function () {
    domain.confirmStop(db, { plantId: P1, stopId: 'S-1001', user: USERS.anitha, body: {}, now: NOW, getTax: getTax });
  }, 409, /already confirmed/);

  // Same actor (Ravi on TAB-C2) changes his mind on S-1004: not a different user/tablet -> uncontested.
  addTag(USERS.ravi, 'S-1004', 'breaks', 'tea_meal_break');
  addTag(USERS.ravi, 'S-1004', 'changeover_setup', 'new_job_setup');
  st = stateOf('S-1004');
  assert.equal(st.state, 'uncontested');
  assert.equal(st.tag.reason_code, 'changeover_setup');

  // Same user on two different tablets in the same cell with different reasons -> different actor -> DISPUTED.
  db.prepare("INSERT INTO tablets (id, plant_id, cell_id, label) VALUES ('TAB-C6B', 'P1', 'C6', 'Tablet C6 backup')").run();
  addTag(USERS.karthik, 'S-1008', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C6' });
  addTag(USERS.karthik, 'S-1008', 'waiting_for_people', 'operator_absent', { tablet_id: 'TAB-C6B' });
  assert.equal(stateOf('S-1008').state, 'disputed');
});

test('split sum rule: parts must be positive whole minutes summing exactly to stop duration', function () {
  const ctx = makeCtx();
  const { db, getTax, stateOf } = ctx;

  expectStatus(function () {
    domain.splitStop(db, { plantId: P1, stopId: 'S-1005', user: USERS.anitha, parts: [{ minutes: 30 }, { minutes: 20 }], now: NOW, getTax: getTax });
  }, 400, /Segment durations \(50 min\) must sum exactly to the stop duration \(60 min\)/);
  expectStatus(function () {
    domain.splitStop(db, { plantId: P1, stopId: 'S-1005', user: USERS.anitha, parts: [{ minutes: 60 }], now: NOW, getTax: getTax });
  }, 400, /at least two/);
  expectStatus(function () {
    domain.splitStop(db, { plantId: P1, stopId: 'S-1005', user: USERS.anitha, parts: [{ minutes: 30.5 }, { minutes: 29.5 }], now: NOW, getTax: getTax });
  }, 400, /positive whole number/);
  expectStatus(function () {
    domain.splitStop(db, { plantId: P1, stopId: 'S-1005', user: USERS.anitha, parts: [{ minutes: 0 }, { minutes: 60 }], now: NOW, getTax: getTax });
  }, 400, /positive whole number/);
  expectStatus(function () {
    domain.splitStop(db, { plantId: P1, stopId: 'S-1006', user: USERS.anitha, parts: [{ minutes: 30 }, { minutes: 30 }], now: NOW, getTax: getTax });
  }, 400, /Open stop S-1006 cannot be split/);
  expectStatus(function () {
    domain.splitStop(db, { plantId: P1, stopId: 'S-1005', user: USERS.ravi, parts: [{ minutes: 30 }, { minutes: 30 }], now: NOW, getTax: getTax });
  }, 403, /supervisor/);

  // Failed attempts left the stop untouched.
  assert.equal(domain.getStopRow(db, P1, 'S-1005').status, 'active');

  // Give the original a tag; splitting keeps the original and its tag, children start untagged.
  ctx.addTag(USERS.ravi, 'S-1005', 'machine_breakdown', 'hydraulic_coolant');
  const result = domain.splitStop(db, { plantId: P1, stopId: 'S-1005', user: USERS.anitha, parts: [{ minutes: 30 }, { minutes: 30 }], now: NOW, getTax: getTax });
  assert.equal(result.original.status, 'split');
  assert.equal(result.original.segments.length, 0);
  assert.deepEqual(result.parts.map(function (p) { return p.id; }), ['S-1005.1', 'S-1005.2']);
  assert.equal(result.parts[0].parent_stop_id, 'S-1005');
  assert.equal(result.parts[0].machine_id, 'M09');
  assert.equal(result.parts[0].minutes, 30);
  assert.equal(result.parts[0].state, 'untagged');
  assert.deepEqual(result.parts[0].segments.map(function (s) { return s.shift_date + '/' + s.shift_code + ':' + s.minutes; }), ['2026-11-10/B:30']);
  assert.deepEqual(result.parts[1].segments.map(function (s) { return s.shift_date + '/' + s.shift_code + ':' + s.minutes; }), ['2026-11-10/C:30']);
  // Non-destructive: original row and its tag event still exist, but it no longer counts in reports.
  assert.equal(domain.getStopRow(db, P1, 'S-1005').status, 'split');
  assert.equal(ctx.eventCount('S-1005'), 1);
  assert.equal(stateOf('S-1005').state, 'uncontested');
  const reportC = domain.getShiftReport(db, P1, '2026-11-10', 'C', NOW).current;
  const ids = reportC.entries.map(function (e) { return e.stop_id; });
  assert.ok(ids.indexOf('S-1005.2') !== -1);
  assert.equal(ids.indexOf('S-1005'), -1);
  assert.equal(reportC.entries.filter(function (e) { return e.stop_id === 'S-1005.2'; })[0].state, 'untagged');
  // Splitting a non-active stop is rejected.
  expectStatus(function () {
    domain.splitStop(db, { plantId: P1, stopId: 'S-1005', user: USERS.anitha, parts: [{ minutes: 10 }, { minutes: 20 }], now: NOW, getTax: getTax });
  }, 409, /already split/);
});

test('merge: adjacent closed stops on the same machine merge non-destructively; invalid merges rejected', function () {
  const ctx = makeCtx();
  const { db, getTax, addTag } = ctx;

  addTag(USERS.ravi, 'S-1008', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C6' });

  // Wrong order is sorted by start time and still succeeds.
  const merged = domain.mergeStops(db, { plantId: P1, user: USERS.anitha, stopIds: ['S-1009', 'S-1008'], now: NOW, getTax: getTax });
  assert.equal(merged.merged.id, 'S-1008+S-1009');
  assert.equal(merged.merged.status, 'active');
  assert.equal(merged.merged.minutes, 41);
  assert.equal(merged.merged.state, 'untagged');
  assert.deepEqual(merged.merged.segments.map(function (s) { return s.shift_code + ':' + s.minutes; }), ['A:41']);
  assert.deepEqual(merged.sources.map(function (s) { return s.id + ':' + s.status; }), ['S-1008:merged', 'S-1009:merged']);
  assert.equal(ctx.eventCount('S-1008'), 1); // original tag kept on the source
  const lineage = db.prepare('SELECT * FROM stop_merges WHERE merged_stop_id = ?').get('S-1008+S-1009');
  assert.equal(lineage.merged_by, 'anitha');
  assert.deepEqual(JSON.parse(lineage.source_stop_ids), ['S-1008', 'S-1009']);
  const reportA = domain.getShiftReport(db, P1, '2026-11-10', 'A', NOW).current;
  const entryIds = reportA.entries.map(function (e) { return e.stop_id; });
  assert.ok(entryIds.indexOf('S-1008+S-1009') !== -1);
  assert.equal(entryIds.indexOf('S-1008'), -1);
  assert.equal(entryIds.indexOf('S-1009'), -1);

  // Sources can no longer be merged or tagged.
  expectStatus(function () {
    domain.mergeStops(db, { plantId: P1, user: USERS.anitha, stopIds: ['S-1008', 'S-1009'], now: NOW, getTax: getTax });
  }, 409, /is merged and cannot be merged/);
  expectStatus(function () {
    addTag(USERS.ravi, 'S-1008', 'breaks', 'tea_meal_break');
  }, 409, /merged and cannot be tagged/);

  // Different machines -> rejected.
  expectStatus(function () {
    domain.mergeStops(db, { plantId: P1, user: USERS.anitha, stopIds: ['S-1003', 'S-1005'], now: NOW, getTax: getTax });
  }, 400, /same machine/);
  // Open stop -> rejected; single stop -> rejected; duplicates -> rejected.
  expectStatus(function () {
    domain.mergeStops(db, { plantId: P1, user: USERS.anitha, stopIds: ['S-1005', 'S-1006'], now: NOW, getTax: getTax });
  }, 400, /Open stop S-1006 cannot be merged/);
  expectStatus(function () {
    domain.mergeStops(db, { plantId: P1, user: USERS.anitha, stopIds: ['S-1003'], now: NOW, getTax: getTax });
  }, 400, /at least two/);
  expectStatus(function () {
    domain.mergeStops(db, { plantId: P1, user: USERS.anitha, stopIds: ['S-1003', 'S-1003'], now: NOW, getTax: getTax });
  }, 400, /Duplicate stop id/);
  // Non-supervisor -> 403.
  expectStatus(function () {
    domain.mergeStops(db, { plantId: P1, user: USERS.ravi, stopIds: ['S-1003', 'S-1004'], now: NOW, getTax: getTax });
  }, 403, /supervisor/);

  // Same machine but with a gap -> rejected with a clear adjacency message.
  const ins = db.prepare(
    "INSERT INTO stops (id, plant_id, machine_id, start_at, end_at, status, parent_stop_id, created_by, created_at, updated_at) VALUES (?, 'P1', 'M09', ?, ?, 'active', NULL, 'test', ?, ?)"
  );
  const g1s = Date.parse('2026-11-10T10:00:00+05:30');
  const g1e = Date.parse('2026-11-10T10:10:00+05:30');
  const g2s = Date.parse('2026-11-10T10:15:00+05:30');
  const g2e = Date.parse('2026-11-10T10:20:00+05:30');
  ins.run('S-2001', g1s, g1e, NOW, NOW);
  ins.run('S-2002', g2s, g2e, NOW, NOW);
  expectStatus(function () {
    domain.mergeStops(db, { plantId: P1, user: USERS.anitha, stopIds: ['S-2001', 'S-2002'], now: NOW, getTax: getTax });
  }, 400, /Stops must be adjacent: S-2001 ends at 2026-11-10 10:10 IST but S-2002 starts at 2026-11-10 10:15 IST/);
  // They are on the same cell as S-1003? no (M09 vs M05); S-1003 and S-1004 are adjacent and mergeable.
  const mergedM05 = domain.mergeStops(db, { plantId: P1, user: USERS.anitha, stopIds: ['S-1003', 'S-1004'], now: NOW, getTax: getTax });
  assert.equal(mergedM05.merged.id, 'S-1003+S-1004');
  assert.equal(mergedM05.merged.minutes, 60); // 13:40-14:25 (45) + 14:25-14:40 (15)
  assert.deepEqual(mergedM05.merged.segments.map(function (s) { return s.shift_code + ':' + s.minutes; }), ['A:20', 'B:40']);
});

test('sign-off hash chain: snapshot hashes, linked chain and verifyAudit ok', function () {
  const ctx = makeCtx();
  const { db, getTax, addTag } = ctx;
  addTag(USERS.ravi, 'S-1001', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C1' });

  const first = domain.signOffShift(db, { plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'A', now: NOW });
  assert.equal(first.signoff.prev_hash, domain.GENESIS_HASH);
  assert.equal(first.signoff.snapshot_hash.length, 64);
  assert.equal(first.signoff.chain_hash.length, 64);
  assert.equal(first.as_signed.summary.tagged_pct, 23.8); // 19/80 uncontested
  assert.equal(first.as_signed.summary.confirmed_only_pct, 0);

  const row = db.prepare('SELECT * FROM shift_signoffs WHERE id = ?').get(first.signoff.id);
  assert.equal(row.snapshot_hash, domain.sha256Hex(row.snapshot_json));
  assert.equal(row.chain_hash, domain.computeChainHash({
    prev_hash: row.prev_hash, snapshot_hash: row.snapshot_hash, plant_id: row.plant_id,
    shift_date: row.shift_date, shift_code: row.shift_code, signed_by: row.signed_by, signed_at: row.signed_at
  }));

  // Signing the same shift again is a conflict.
  expectStatus(function () {
    domain.signOffShift(db, { plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'A', now: NOW + 1000 });
  }, 409, /already signed off/);

  // Second sign-off links to the first chain_hash.
  const second = domain.signOffShift(db, { plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'B', now: NOW + 5000 });
  assert.equal(second.signoff.prev_hash, first.signoff.chain_hash);
  const audit = domain.verifyAudit(db, P1);
  assert.equal(audit.ok, true);
  assert.equal(audit.checked, 2);
  assert.deepEqual(audit.problems, []);
});

test('signed-shift lock blocks tagging, confirming, resolving, splitting and merging for overlapping stops', function () {
  const ctx = makeCtx();
  const { db, getTax, addTag } = ctx;
  domain.signOffShift(db, { plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'A', now: NOW });

  expectStatus(function () { addTag(USERS.ravi, 'S-1001', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C1' }); }, 409, /Shift A 2026-11-10 is already signed off; file an amendment instead/);
  expectStatus(function () { addTag(USERS.ravi, 'S-1003', 'machine_breakdown', 'electrical_fault'); }, 409, /already signed off/);
  expectStatus(function () {
    domain.splitStop(db, { plantId: P1, stopId: 'S-1003', user: USERS.anitha, parts: [{ minutes: 20 }, { minutes: 25 }], now: NOW, getTax: getTax });
  }, 409, /already signed off/);
  expectStatus(function () {
    domain.mergeStops(db, { plantId: P1, user: USERS.anitha, stopIds: ['S-1008', 'S-1009'], now: NOW, getTax: getTax });
  }, 409, /already signed off/);
  // S-1005 is in B/C (not signed) -> still allowed.
  const ok = addTag(USERS.ravi, 'S-1005', 'machine_breakdown', 'hydraulic_coolant');
  assert.equal(ok.duplicate, false);
});

test('amendments: original/new/who/why/when; as-signed stays frozen while current reflects amendments', function () {
  const ctx = makeCtx();
  const { db, getTax, addTag } = ctx;
  addTag(USERS.ravi, 'S-1001', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C1' });

  // Unsigned shift: amendment is rejected with a clear message.
  expectStatus(function () {
    domain.createAmendment(db, {
      plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'A', stopId: 'S-1003',
      newValueInput: { reason_code: 'machine_breakdown', subreason_code: 'electrical_fault' }, why: 'Too early', now: NOW
    });
  }, 409, /is not signed off yet/);

  const signed = domain.signOffShift(db, { plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'A', now: NOW });
  const asSignedTagged = signed.as_signed.summary.tagged_minutes;
  assert.equal(asSignedTagged, 19);

  // Validation: why required; stop must be in the shift; taxonomy rules still apply.
  expectStatus(function () {
    domain.createAmendment(db, {
      plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'A', stopId: 'S-1003',
      newValueInput: { reason_code: 'machine_breakdown', subreason_code: 'electrical_fault' }, why: '   ', now: NOW + 1000
    });
  }, 400, /why is required/);
  expectStatus(function () {
    domain.createAmendment(db, {
      plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'A', stopId: 'S-1005',
      newValueInput: { reason_code: 'machine_breakdown', subreason_code: 'electrical_fault' }, why: 'Wrong shift', now: NOW + 1000
    });
  }, 400, /not part of shift A 2026-11-10/);
  expectStatus(function () {
    domain.createAmendment(db, {
      plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'A', stopId: 'S-1003',
      newValueInput: { reason_code: 'machine_breakdown', subreason_code: 'controller_software', comment: 'short' }, why: 'Rule check', now: NOW + 1000
    });
  }, 400, /at least 10 characters/);

  const amend = domain.createAmendment(db, {
    plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'A', stopId: 'S-1003',
    newValueInput: { reason_code: 'machine_breakdown', subreason_code: 'electrical_fault' },
    why: 'Operator confirmed electrical fault after sign-off', now: NOW + 2000
  });
  assert.equal(amend.amendment.stop_id, 'S-1003');
  assert.deepEqual(amend.amendment.original_value, { state: 'untagged', tag: null });
  assert.equal(amend.amendment.new_value.reason_code, 'machine_breakdown');
  assert.equal(amend.amendment.why, 'Operator confirmed electrical fault after sign-off');
  assert.equal(amend.amendment.amended_by, 'anitha');
  assert.equal(amend.amendment.amended_at, NOW + 2000);

  const report = domain.getShiftReport(db, P1, '2026-11-10', 'A', NOW + 3000);
  assert.equal(report.signed, true);
  assert.equal(report.amendments.length, 1);
  // as-signed is frozen
  assert.equal(report.as_signed.summary.tagged_minutes, 19);
  assert.equal(report.as_signed.summary.tagged_pct, 23.8);
  assert.equal(report.as_signed.entries.filter(function (e) { return e.stop_id === 'S-1003'; })[0].state, 'untagged');
  // current = snapshot + amendment: S-1003 (20) confirmed, S-1001 (19) still uncontested.
  // tagged = 39/80 = 48.8%, confirmed-only = 20/80 = 25%, untagged = 41.
  assert.equal(report.current.summary.confirmed_minutes, 20);
  assert.equal(report.current.summary.uncontested_minutes, 19);
  assert.equal(report.current.summary.untagged_minutes, 41);
  assert.equal(report.current.summary.tagged_minutes, 39);
  assert.equal(report.current.summary.tagged_pct, 48.8);
  assert.equal(report.current.summary.confirmed_only_pct, 25);
  const e = report.current.entries.filter(function (x) { return x.stop_id === 'S-1003'; })[0];
  assert.equal(e.state, 'confirmed');
  assert.equal(e.tag.via, 'amendment');
  assert.equal(e.tag.amendment_id, amend.amendment.id);
  assert.equal(e.tag.user_id, 'anitha');
  // Drivers: machine_breakdown 20 (amendment) then breaks 19 (uncontested).
  assert.deepEqual(report.current.top_drivers.map(function (d) { return d.reason_code + ':' + d.minutes; }), ['machine_breakdown:20', 'breaks:19']);

  // An amendment can also correct an existing counted tag; original_value is the prior current tag.
  const second = domain.createAmendment(db, {
    plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'A', stopId: 'S-1001',
    newValueInput: { reason_code: 'waiting_for_material', subreason_code: 'raw_material_unavailable', part_number: 'PN-54321' },
    why: 'Actually waiting for raw material', now: NOW + 4000
  });
  assert.equal(second.amendment.original_value.state, 'uncontested');
  assert.equal(second.amendment.original_value.tag.reason_code, 'breaks');
  const report2 = domain.getShiftReport(db, P1, '2026-11-10', 'A', NOW + 5000);
  assert.equal(report2.amendments.length, 2);
  assert.equal(report2.as_signed.summary.tagged_minutes, 19);
  assert.equal(report2.current.summary.tagged_minutes, 39); // 20 + 19
  assert.equal(report2.current.summary.confirmed_minutes, 39); // both now confirmed (20 + 19)
  assert.equal(report2.current.summary.uncontested_minutes, 0);
  assert.equal(report2.current.summary.tagged_pct, 48.8);
  assert.equal(report2.current.summary.confirmed_only_pct, 48.8);
  const reportC = domain.getShiftReport(db, P1, '2026-11-10', 'C', NOW + 5000);
  assert.equal(reportC.signed, false);
  assert.equal(reportC.as_signed, null);
  assert.ok(reportC.current.summary.untagged_minutes > 0);
  // Audit chain is unaffected by amendments (they are not part of the sign-off snapshot).
  assert.equal(domain.verifyAudit(db, P1).ok, true);
});

test('trigger blocks UPDATE and DELETE on tag_events, shift_signoffs and amendments', function () {
  const ctx = makeCtx();
  const { db, addTag } = ctx;
  const tag = addTag(USERS.ravi, 'S-1001', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C1' });
  const signed = domain.signOffShift(db, { plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'A', now: NOW });
  const amend = domain.createAmendment(db, {
    plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'A', stopId: 'S-1003',
    newValueInput: { reason_code: 'machine_breakdown', subreason_code: 'electrical_fault' }, why: 'Trigger test', now: NOW + 1000
  });

  const triggerNames = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all().map(function (r) { return r.name; });
  ['trg_tag_events_no_update', 'trg_tag_events_no_delete', 'trg_shift_signoffs_no_update', 'trg_shift_signoffs_no_delete',
    'trg_amendments_no_update', 'trg_amendments_no_delete'].forEach(function (name) {
    assert.ok(triggerNames.indexOf(name) !== -1, 'missing trigger ' + name);
  });

  assert.throws(function () { db.prepare('UPDATE tag_events SET comment = ? WHERE id = ?').run('tampered', tag.event.event_id); }, /tag_events is append-only/);
  assert.throws(function () { db.prepare('DELETE FROM tag_events WHERE id = ?').run(tag.event.event_id); }, /tag_events is append-only/);
  assert.throws(function () { db.prepare('UPDATE shift_signoffs SET snapshot_json = ? WHERE id = ?').run('{}', signed.signoff.id); }, /shift_signoffs is append-only/);
  assert.throws(function () { db.prepare('DELETE FROM shift_signoffs WHERE id = ?').run(signed.signoff.id); }, /shift_signoffs is append-only/);
  assert.throws(function () { db.prepare('UPDATE amendments SET why = ? WHERE id = ?').run('changed', amend.amendment.id); }, /amendments is append-only/);
  assert.throws(function () { db.prepare('DELETE FROM amendments WHERE id = ?').run(amend.amendment.id); }, /amendments is append-only/);

  // Nothing was modified by the blocked statements.
  assert.equal(db.prepare('SELECT comment FROM tag_events WHERE id = ?').get(tag.event.event_id).comment, '');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shift_signoffs').get().n, 1);
  assert.equal(db.prepare('SELECT why FROM amendments WHERE id = ?').get(amend.amendment.id).why, 'Trigger test');
});

test('hash-chain tamper detection: changing a snapshot or chain link makes verifyAudit fail', function () {
  const ctx = makeCtx();
  const { db } = ctx;
  const first = domain.signOffShift(db, { plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'A', now: NOW });
  const second = domain.signOffShift(db, { plantId: P1, user: USERS.anitha, shiftDate: '2026-11-10', shiftCode: 'B', now: NOW + 1000 });
  assert.equal(domain.verifyAudit(db, P1).ok, true);

  // Simulate an attacker who can bypass triggers (e.g. dropped trigger) and edits the frozen snapshot.
  db.exec('DROP TRIGGER trg_shift_signoffs_no_update');
  db.prepare('UPDATE shift_signoffs SET snapshot_json = REPLACE(snapshot_json, ?, ?) WHERE id = ?')
    .run('"total_minutes":80', '"total_minutes":81', first.signoff.id);
  let audit = domain.verifyAudit(db, P1);
  assert.equal(audit.ok, false);
  assert.equal(audit.checked, 2);
  const forFirst = audit.problems.filter(function (p) { return p.signoff_id === first.signoff.id; });
  assert.ok(forFirst.some(function (p) { return p.problem === 'snapshot_hash_mismatch'; }));
  // The untouched second row still verifies against the stored chain_hash of the first.
  assert.equal(audit.problems.filter(function (p) { return p.signoff_id === second.signoff.id; }).length, 0);

  // An attacker who also edits prev_hash on the second row breaks the link and its chain hash.
  db.prepare('UPDATE shift_signoffs SET prev_hash = ? WHERE id = ?').run(domain.GENESIS_HASH, second.signoff.id);
  audit = domain.verifyAudit(db, P1);
  assert.equal(audit.ok, false);
  const forSecond = audit.problems.filter(function (p) { return p.signoff_id === second.signoff.id; }).map(function (p) { return p.problem; });
  assert.ok(forSecond.indexOf('prev_hash_mismatch') !== -1);
  assert.ok(forSecond.indexOf('chain_hash_mismatch') !== -1);
});

test('open stop report: S-1006 counts 430 min in shift C 2026-11-10 when now is past the shift', function () {
  const ctx = makeCtx();
  const { db } = ctx;
  const report = domain.getShiftReport(db, P1, '2026-11-10', 'C', NOW).current;
  const entry = report.entries.filter(function (e) { return e.stop_id === 'S-1006'; })[0];
  assert.ok(entry);
  assert.equal(entry.minutes, 430);
  assert.equal(entry.open_stop, true);
  assert.equal(entry.state, 'untagged');
  assert.equal(entry.start_ist, '2026-11-10 22:50 IST');
  assert.equal(entry.end_ist, '2026-11-11 06:00 IST');
  // Shift C total = S-1005 (30) + S-1006 (430) + S-1007 (20) = 480 min.
  assert.equal(report.summary.total_minutes, 480);
  assert.equal(report.summary.untagged_minutes, 480);
  // Shift A 2026-11-10 = S-1001 19 + S-1003 20 + S-1008 3 + S-1009 38 = 80 min.
  const reportA = domain.getShiftReport(db, P1, '2026-11-10', 'A', NOW).current;
  assert.equal(reportA.summary.total_minutes, 80);
  // Shift B 2026-11-10 = S-1003 25 + S-1004 15 + S-1005 30 = 70 min.
  const reportB = domain.getShiftReport(db, P1, '2026-11-10', 'B', NOW).current;
  assert.equal(reportB.summary.total_minutes, 70);
  // Shift A 2026-11-11 contains the other half of S-1007 (20 min) and the still-open S-1006,
  // which counts up to the shift end (06:00-14:00 = 480 min) because now is past that shift too.
  const reportA11 = domain.getShiftReport(db, P1, '2026-11-11', 'A', NOW).current;
  assert.deepEqual(reportA11.entries.map(function (e) { return e.stop_id + ':' + e.minutes + ':' + e.open_stop; }),
    ['S-1006:480:true', 'S-1007:20:false']);
  assert.equal(reportA11.summary.total_minutes, 500);
});

test('metric: tagged_pct counts confirmed + uncontested; confirmed_only_pct counts confirmed only', function () {
  const ctx = makeCtx();
  const { db, getTax, addTag, stateOf } = ctx;
  // Shift A 2026-11-10 total = 80 min: S-1001 19, S-1003 20, S-1008 3, S-1009 38.
  addTag(USERS.ravi, 'S-1001', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C1' });
  domain.confirmStop(db, { plantId: P1, stopId: 'S-1001', user: USERS.anitha, body: {}, now: NOW, getTax: getTax });

  // S-1008 disputed: Ravi says breaks, Meena says waiting for people.
  addTag(USERS.ravi, 'S-1008', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C6' });
  addTag(USERS.meena, 'S-1008', 'waiting_for_people', 'operator_absent', { tablet_id: 'TAB-C6' });
  assert.equal(stateOf('S-1008').state, 'disputed');

  // S-1003 uncontested (Karthik), S-1009 untagged.
  addTag(USERS.karthik, 'S-1003', 'machine_breakdown', 'electrical_fault');

  let report = domain.getShiftReport(db, P1, '2026-11-10', 'A', NOW).current;
  assert.deepEqual(report.summary, {
    total_minutes: 80,
    confirmed_minutes: 19,
    uncontested_minutes: 20,
    disputed_minutes: 3,
    untagged_minutes: 38,
    tagged_minutes: 39,
    tagged_pct: 48.8,          // (19 + 20) / 80
    confirmed_only_pct: 23.8   // 19 / 80
  });
  // Drivers only include counted tags: machine_breakdown (uncontested) and breaks (confirmed).
  assert.deepEqual(report.top_drivers.map(function (d) { return d.reason_code + ':' + d.minutes; }), ['machine_breakdown:20', 'breaks:19']);
  assert.equal(report.top_drivers[0].pct_of_total, 25);
  assert.equal(report.top_drivers[0].pct_of_tagged, 51.3);

  // Confirming the uncontested tag moves 20 min from uncontested to confirmed.
  domain.confirmStop(db, { plantId: P1, stopId: 'S-1003', user: USERS.anitha, body: {}, now: NOW + 1000, getTax: getTax });
  report = domain.getShiftReport(db, P1, '2026-11-10', 'A', NOW + 2000).current;
  assert.equal(report.summary.confirmed_minutes, 39);
  assert.equal(report.summary.uncontested_minutes, 0);
  assert.equal(report.summary.tagged_pct, 48.8);
  assert.equal(report.summary.confirmed_only_pct, 48.8);
});

test('split and merge with tags: tags stay on the original/source stops; report counts only active stops', function () {
  const ctx = makeCtx();
  const { db, getTax, addTag } = ctx;
  addTag(USERS.ravi, 'S-1003', 'machine_breakdown', 'electrical_fault');
  const reportBefore = domain.getShiftReport(db, P1, '2026-11-10', 'B', NOW).current;
  assert.equal(reportBefore.entries.filter(function (e) { return e.stop_id === 'S-1003'; })[0].minutes, 25);
  assert.equal(reportBefore.summary.uncontested_minutes, 25);

  domain.splitStop(db, { plantId: P1, stopId: 'S-1003', user: USERS.anitha, parts: [{ minutes: 20 }, { minutes: 25 }], now: NOW, getTax: getTax });
  const reportAfter = domain.getShiftReport(db, P1, '2026-11-10', 'B', NOW).current;
  // S-1003.1 is 13:40-14:00 (only shift A); S-1003.2 is 14:00-14:25 (shift B, 25 min) and is untagged.
  assert.equal(reportAfter.entries.filter(function (e) { return e.stop_id === 'S-1003.2'; })[0].state, 'untagged');
  assert.equal(reportAfter.summary.uncontested_minutes, 0);
  assert.equal(reportAfter.summary.untagged_minutes, 70);
  const reportA = domain.getShiftReport(db, P1, '2026-11-10', 'A', NOW).current;
  assert.equal(reportA.entries.filter(function (e) { return e.stop_id === 'S-1003.1'; })[0].minutes, 20);
});
