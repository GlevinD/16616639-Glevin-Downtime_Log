'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeSeededDb, testUuid, USERS } = require('./helpers');
const { loadTaxonomy, validateTagFields, validateTagEventEnvelope } = require('../src/validate');

const db = makeSeededDb();
const ravi = USERS.ravi;
const anitha = USERS.anitha;

function expectStatus(fn, status, pattern) {
  let error = null;
  try { fn(); } catch (e) { error = e; }
  assert.ok(error, 'expected an error');
  assert.equal(error.status, status, 'unexpected status for message: ' + error.message);
  if (pattern) assert.match(error.message, pattern);
  return error;
}

function tag(overrides) {
  return Object.assign({ reason_code: 'machine_breakdown', subreason_code: 'mechanical_fault' }, overrides);
}

test('taxonomy v3 loads 9 reasons and 28 sub-reasons; unknown version is null', function () {
  const tax = loadTaxonomy(db, 'P1', 3);
  assert.equal(tax.reasons.length, 9);
  const subCount = tax.reasons.reduce(function (n, r) { return n + r.subreasons.length; }, 0);
  assert.equal(subCount, 28);
  assert.equal(loadTaxonomy(db, 'P1', 4), null);
});

test('valid minimal v3 tags pass and are marked needs_mapping=0', function () {
  const samples = [
    ['machine_breakdown', 'mechanical_fault'],
    ['changeover_setup', 'program_loading_first_piece'],
    ['waiting_for_people', 'waiting_for_supervisor_maintenance_programmer'],
    ['breaks', 'shift_handover']
  ];
  samples.forEach(function (pair) {
    const out = validateTagFields(db, 'P1', tag({ reason_code: pair[0], subreason_code: pair[1] }), ravi);
    assert.equal(out.needs_mapping, 0);
    assert.equal(out.taxonomy_version, 3);
    assert.equal(out.comment, '');
    assert.equal(out.part_number, null);
  });
});

test('comment >= 10 rule: Controller/software and Tool broken individually', function () {
  expectStatus(function () {
    validateTagFields(db, 'P1', tag({ subreason_code: 'controller_software', comment: 'short' }), ravi);
  }, 400, /at least 10 characters.*Controller\/software/);
  // whitespace is trimmed before checking
  expectStatus(function () {
    validateTagFields(db, 'P1', tag({ subreason_code: 'controller_software', comment: '   too short   ' }), ravi);
  }, 400, /at least 10 characters/);
  assert.equal(validateTagFields(db, 'P1', tag({ subreason_code: 'controller_software', comment: 'Alarm 401 spindle drive' }), ravi).comment, 'Alarm 401 spindle drive');

  // Mechanical fault does NOT require a comment in v3.
  assert.equal(validateTagFields(db, 'P1', tag({ subreason_code: 'mechanical_fault' }), ravi).needs_mapping, 0);

  expectStatus(function () {
    validateTagFields(db, 'P1', tag({ reason_code: 'tooling', subreason_code: 'tool_broken', comment: 'chipped' }), ravi);
  }, 400, /Tool broken/);
  assert.equal(validateTagFields(db, 'P1', tag({ reason_code: 'tooling', subreason_code: 'tool_broken', comment: 'Insert chipped on edge' }), ravi).reason_code, 'tooling');
  // another tooling sub-reason needs no comment
  assert.equal(validateTagFields(db, 'P1', tag({ reason_code: 'tooling', subreason_code: 'scheduled_tool_change' }), ravi).subreason_code, 'scheduled_tool_change');
});

test('comment >= 10 applies to every sub-reason under Program/drawing and Quality hold/Safety', function () {
  ['drawing_missing_wrong_rev', 'program_error', 'customer_approval'].forEach(function (sub) {
    expectStatus(function () {
      validateTagFields(db, 'P1', tag({ reason_code: 'program_drawing', subreason_code: sub, comment: '123456789' }), ravi);
    }, 400, /at least 10 characters/);
    assert.equal(validateTagFields(db, 'P1', tag({ reason_code: 'program_drawing', subreason_code: sub, comment: '1234567890' }), ravi).subreason_code, sub);
  });
  ['quality_1st_piece_inspector_rework', 'safety_near_miss_injury_inspection'].forEach(function (sub) {
    expectStatus(function () {
      validateTagFields(db, 'P1', tag({ reason_code: 'quality_hold_safety', subreason_code: sub }), ravi);
    }, 400, /at least 10 characters/);
    assert.equal(validateTagFields(db, 'P1', tag({ reason_code: 'quality_hold_safety', subreason_code: sub, comment: 'First piece undersize' }), ravi).subreason_code, sub);
  });
});

test('Waiting for material requires part number matching PN-12345 on every sub-reason', function () {
  const subs = ['raw_material_unavailable', 'fixtures_gauges', 'quality_clearance', 'wrong_location'];
  subs.forEach(function (sub) {
    expectStatus(function () {
      validateTagFields(db, 'P1', tag({ reason_code: 'waiting_for_material', subreason_code: sub }), ravi);
    }, 400, /part_number is required/);
    expectStatus(function () {
      validateTagFields(db, 'P1', tag({ reason_code: 'waiting_for_material', subreason_code: sub, part_number: 'PN-1234' }), ravi);
    }, 400, /PN-12345/);
    expectStatus(function () {
      validateTagFields(db, 'P1', tag({ reason_code: 'waiting_for_material', subreason_code: sub, part_number: 'AB-12345' }), ravi);
    }, 400, /PN-12345/);
    const out = validateTagFields(db, 'P1', tag({ reason_code: 'waiting_for_material', subreason_code: sub, part_number: 'PN-12345' }), ravi);
    assert.equal(out.part_number, 'PN-12345');
  });
  // Bad format rejected even when the reason does not require a part number.
  expectStatus(function () {
    validateTagFields(db, 'P1', tag({ part_number: 'NOPE' }), ravi);
  }, 400, /PN-12345/);
});

test('supervisor-only reason (Planned maint/No prod) is 403 for operators and allowed for supervisors', function () {
  const input = tag({ reason_code: 'planned_maint_no_prod', subreason_code: 'pm_calibration_cleaning' });
  expectStatus(function () { validateTagFields(db, 'P1', input, ravi); }, 403, /supervisor-only/);
  expectStatus(function () { validateTagFields(db, 'P1', input, USERS.suresh); }, 403, /supervisor-only/);
  const ok = validateTagFields(db, 'P1', input, anitha);
  assert.equal(ok.reason_code, 'planned_maint_no_prod');
  assert.equal(ok.needs_mapping, 0);
});

test('unknown v3 codes are rejected with clear messages', function () {
  expectStatus(function () {
    validateTagFields(db, 'P1', tag({ reason_code: 'nope' }), ravi);
  }, 400, /Unknown reason_code "nope" for taxonomy v3/);
  expectStatus(function () {
    validateTagFields(db, 'P1', tag({ subreason_code: 'nope' }), ravi);
  }, 400, /Unknown subreason_code "nope" for reason "machine_breakdown" in taxonomy v3/);
  // sub-reason exists, but under a different reason
  expectStatus(function () {
    validateTagFields(db, 'P1', tag({ reason_code: 'tooling', subreason_code: 'mechanical_fault' }), ravi);
  }, 400, /Unknown subreason_code "mechanical_fault"/);
});

test('unknown taxonomy version (v4) is accepted and flagged needs_mapping, never rejected for unknown codes', function () {
  const out = validateTagFields(db, 'P1', {
    reason_code: 'future_reason_v4', subreason_code: 'future_sub_v4', taxonomy_version: 4,
    comment: 'x', part_number: null
  }, ravi);
  assert.equal(out.taxonomy_version, 4);
  assert.equal(out.needs_mapping, 1);
  assert.equal(out.reason_code, 'future_reason_v4');
  // structural checks still apply for unknown versions
  expectStatus(function () {
    validateTagFields(db, 'P1', { reason_code: '', subreason_code: 'x', taxonomy_version: 4 }, ravi);
  }, 400, /reason_code is required/);
  expectStatus(function () {
    validateTagFields(db, 'P1', tag({ taxonomy_version: '4' }), ravi);
  }, 400, /taxonomy_version must be a positive integer/);
});

test('event envelope validation: UUID, stop_id, tablet, created_at', function () {
  const good = validateTagEventEnvelope({ event_uuid: testUuid(1), stop_id: 'S-1003', tablet_id: 'TAB-C2' });
  assert.equal(good.event_uuid, testUuid(1));
  assert.equal(good.created_at, null);
  expectStatus(function () { validateTagEventEnvelope({ stop_id: 'S-1003' }); }, 400, /event_uuid is required/);
  expectStatus(function () { validateTagEventEnvelope({ event_uuid: 'not-a-uuid', stop_id: 'S-1003' }); }, 400, /must be a UUID/);
  expectStatus(function () { validateTagEventEnvelope({ event_uuid: testUuid(2) }); }, 400, /stop_id is required/);
  expectStatus(function () {
    validateTagEventEnvelope({ event_uuid: testUuid(3), stop_id: 'S-1003', created_at: 'yesterday' });
  }, 400, /created_at must be epoch milliseconds/);
  expectStatus(function () {
    validateTagEventEnvelope({ event_uuid: testUuid(4), stop_id: 'S-1003', created_at: Date.now() + 3600000 });
  }, 400, /cannot be in the future/);
});
