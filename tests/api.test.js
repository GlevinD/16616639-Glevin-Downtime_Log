'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTestServer, request, login, testUuid } = require('./helpers');
const { signToken, verifyToken } = require('../src/auth');

async function withServer(t) {
  const ctx = await createTestServer();
  t.after(function () { return ctx.close(); });
  return ctx;
}

function tagBody(uuid, stopId, reason, sub, extra) {
  return Object.assign({
    event_uuid: testUuid(uuid),
    stop_id: stopId,
    reason_code: reason,
    subreason_code: sub
  }, extra || {});
}

test('health, static app shell, PWA assets, security headers, dotfiles blocked', async function (t) {
  const ctx = await withServer(t);
  let res = await request(ctx.base, 'GET', '/health');
  assert.equal(res.status, 200);
  assert.equal(res.data.status, 'ok');
  assert.equal(res.data.db, 'ok');

  res = await request(ctx.base, 'GET', '/');
  assert.equal(res.status, 200);
  assert.match(res.data, /The CNC Shop-Floor Downtime Log/);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(res.headers.get('strict-transport-security'), /max-age=/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-powered-by'), null);

  for (const asset of ['/manifest.webmanifest', '/sw.js', '/js/app.js', '/js/idb.js', '/js/taxonomy.js', '/css/app.css', '/icons/icon-192.png']) {
    res = await request(ctx.base, 'GET', asset);
    assert.equal(res.status, 200, asset + ' should be served');
  }
  res = await request(ctx.base, 'GET', '/manifest.webmanifest');
  assert.equal(res.data.short_name, 'CNC Downtime');

  for (const secretPath of ['/.env', '/data/cnc.db', '/certs/key.pem', '/src/config.js', '/no-such-route']) {
    res = await request(ctx.base, 'GET', secretPath);
    assert.equal(res.status, 404, secretPath + ' must not be served');
  }
});

test('PIN login: short-lived token, role middleware, forbidden token cases', async function (t) {
  const ctx = await withServer(t);

  let res = await request(ctx.base, 'POST', '/auth/login', { body: { username: 'ravi', pin: '0000' } });
  assert.equal(res.status, 401);
  assert.equal(res.data.error, 'Invalid username or PIN');
  res = await request(ctx.base, 'POST', '/auth/login', { body: { username: 'ravi' } });
  assert.equal(res.status, 400);
  res = await request(ctx.base, 'POST', '/auth/login', { body: { username: 'x'.repeat(200), pin: '1111' } });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /username is too long/);

  res = await request(ctx.base, 'POST', '/auth/login', { body: { username: 'ravi', pin: '1111' } });
  assert.equal(res.status, 200);
  assert.equal(typeof res.data.token, 'string');
  assert.equal(res.data.token.split('.').length, 2);
  assert.equal(res.data.user.role, 'operator');
  assert.equal(res.data.user.name, 'Ravi');
  assert.equal(res.data.expires_in, 1800);
  assert.equal(res.data.user.pin_hash, undefined);
  assert.equal(res.data.user.pin_salt, undefined);
  const ravi = res.data.token;

  res = await request(ctx.base, 'GET', '/auth/me', { token: ravi });
  assert.equal(res.status, 200);
  assert.equal(res.data.user.id, 'ravi');
  res = await request(ctx.base, 'GET', '/auth/me');
  assert.equal(res.status, 401);
  res = await request(ctx.base, 'GET', '/auth/me', { token: ravi.slice(0, -2) + (ravi.endsWith('aa') ? 'bb' : 'aa') });
  assert.equal(res.status, 401);

  const anitha = await login(ctx.base, 'anitha', '4444');
  const suresh = await login(ctx.base, 'suresh', '5555');

  // Role middleware.
  res = await request(ctx.base, 'GET', '/reports/shift?date=2026-11-10&shift=A', { token: ravi });
  assert.equal(res.status, 403);
  res = await request(ctx.base, 'POST', '/stops/S-1003/resolve', { token: ravi, body: { event_id: 1 } });
  assert.equal(res.status, 403);
  res = await request(ctx.base, 'POST', '/shifts/signoff', { token: ravi, body: { shift_date: '2026-11-10', shift_code: 'A' } });
  assert.equal(res.status, 403);
  res = await request(ctx.base, 'POST', '/tags', { token: suresh, body: tagBody(1, 'S-1001', 'breaks', 'tea_meal_break') });
  assert.equal(res.status, 403);
  res = await request(ctx.base, 'POST', '/shifts/signoff', { token: suresh, body: { shift_date: '2026-11-10', shift_code: 'A' } });
  assert.equal(res.status, 403);
  res = await request(ctx.base, 'GET', '/audit/verify', { token: suresh });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  res = await request(ctx.base, 'GET', '/audit/verify', { token: anitha });
  assert.equal(res.status, 200);
  res = await request(ctx.base, 'GET', '/stops', { token: suresh });
  assert.equal(res.status, 200);
  res = await request(ctx.base, 'GET', '/stops', { token: ravi });
  assert.equal(res.status, 403);

  // Token expiry and wrong-secret signatures are rejected.
  const secretCfg = { authSecret: process.env.AUTH_SECRET, tokenTtlSeconds: 1800 };
  const expired = signToken({ id: 'ravi', username: 'ravi', display_name: 'Ravi', role: 'operator', plant_id: 'P1' },
    { authSecret: process.env.AUTH_SECRET, tokenTtlSeconds: -10 });
  assert.throws(function () { verifyToken(expired, secretCfg); }, /expired/);
  const good = signToken({ id: 'ravi', username: 'ravi', display_name: 'Ravi', role: 'operator', plant_id: 'P1' }, secretCfg);
  assert.throws(function () { verifyToken(good, { authSecret: 'some-other-secret-0123456789' }); }, /expired|Invalid/);

  // Tablet context is scoped to the tablet's cell (TAB-C2 = C2 = M05-M08 -> S-1003, S-1004).
  res = await request(ctx.base, 'GET', '/tablets/TAB-C2/stops', { token: ravi });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.stops.map(function (s) { return s.id; }), ['S-1003', 'S-1004']);
  assert.deepEqual(res.data.machines.map(function (m) { return m.id; }), ['M05', 'M06', 'M07', 'M08']);
  res = await request(ctx.base, 'GET', '/tablets/TAB-C5/stops', { token: ravi });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.stops, []);
  res = await request(ctx.base, 'GET', '/tablets/TAB-NOPE/stops', { token: ravi });
  assert.equal(res.status, 404);
});

test('tag validation via API: clear errors, tablet cell scope, unknown v4 accepted with needs_mapping', async function (t) {
  const ctx = await withServer(t);
  const ravi = await login(ctx.base, 'ravi', '1111');
  const anitha = await login(ctx.base, 'anitha', '4444');

  let res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(1, 'S-1001', 'nope', 'x', { tablet_id: 'TAB-C1' }) });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /Unknown reason_code "nope" for taxonomy v3/);

  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(2, 'S-1001', 'machine_breakdown', 'controller_software', { comment: 'short', tablet_id: 'TAB-C1' }) });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /Comment of at least 10 characters is required for "Controller\/software"/);

  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(3, 'S-1001', 'tooling', 'tool_broken', { comment: 'chipped', tablet_id: 'TAB-C1' }) });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /Tool broken/);

  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(4, 'S-1001', 'waiting_for_material', 'raw_material_unavailable', { tablet_id: 'TAB-C1' }) });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /part_number is required/);

  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(5, 'S-1001', 'waiting_for_material', 'raw_material_unavailable', { part_number: 'PN-123', tablet_id: 'TAB-C1' }) });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /PN-12345/);

  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(6, 'S-1001', 'planned_maint_no_prod', 'pm_calibration_cleaning', { tablet_id: 'TAB-C1' }) });
  assert.equal(res.status, 403);
  assert.match(res.data.error, /supervisor-only/);

  // Operator tags must come from a tablet (prevents bypassing the cell scope via the API).
  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(12, 'S-1001', 'machine_breakdown', 'mechanical_fault') });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /tablet_id is required for operator tags/);

  // Tablet cell scope: Ravi on TAB-C1 cannot tag S-1003 (cell C2).
  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(7, 'S-1003', 'machine_breakdown', 'electrical_fault', { tablet_id: 'TAB-C1' }) });
  assert.equal(res.status, 403);
  assert.match(res.data.error, /Tablet TAB-C1 is scoped to cell C1; stop S-1003 belongs to cell C2/);

  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(8, 'S-1003', 'machine_breakdown', 'electrical_fault', { tablet_id: 'TAB-NOPE' }) });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /Unknown tablet_id/);

  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(9, 'S-9999', 'machine_breakdown', 'electrical_fault', { tablet_id: 'TAB-C2' }) });
  assert.equal(res.status, 404);
  assert.match(res.data.error, /Stop S-9999 not found/);

  // Unknown taxonomy v4: accepted, flagged needs_mapping, raw codes shown as labels.
  const v4 = tagBody(10, 'S-1004', 'future_reason_v4', 'future_sub_v4', { tablet_id: 'TAB-C2', taxonomy_version: 4 });
  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: v4 });
  assert.equal(res.status, 201);
  assert.equal(res.data.status, 'accepted');
  assert.equal(res.data.event.needs_mapping, true);
  assert.equal(res.data.event.taxonomy_version, 4);
  assert.equal(res.data.event.reason_code, 'future_reason_v4');
  assert.equal(res.data.event.reason_label, 'future_reason_v4');
  assert.equal(res.data.stop.state, 'uncontested');
  assert.equal(res.data.stop.tag.needs_mapping, true);

  // Re-sending the same UUID is an idempotent duplicate (even with a different payload).
  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(10, 'S-1004', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C2' }) });
  assert.equal(res.status, 200);
  assert.equal(res.data.duplicate, true);
  assert.equal(res.data.event.reason_code, 'future_reason_v4');
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM tag_events').get().n, 1);

  // Supervisor-only reason is allowed for Anitha (supervisor) without a tablet.
  res = await request(ctx.base, 'POST', '/tags', { token: anitha, body: tagBody(11, 'S-1001', 'planned_maint_no_prod', 'pm_calibration_cleaning') });
  assert.equal(res.status, 201);
  assert.equal(res.data.event.user_id, 'anitha');
});

test('Ravi vs Meena dispute on S-1003: both tags kept, disputed minutes excluded, supervisor resolve confirms', async function (t) {
  const ctx = await withServer(t);
  const ravi = await login(ctx.base, 'ravi', '1111');
  const meena = await login(ctx.base, 'meena', '2222');
  const anitha = await login(ctx.base, 'anitha', '4444');
  const suresh = await login(ctx.base, 'suresh', '5555');

  const raviTag = tagBody(101, 'S-1003', 'machine_breakdown', 'electrical_fault', { tablet_id: 'TAB-C2' });
  let res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: raviTag });
  assert.equal(res.status, 201);
  assert.equal(res.data.stop.state, 'uncontested');
  const raviEventId = res.data.event.event_id;

  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: raviTag });
  assert.equal(res.status, 200);
  assert.equal(res.data.duplicate, true);

  res = await request(ctx.base, 'POST', '/tags', {
    token: meena,
    body: tagBody(102, 'S-1003', 'tooling', 'tool_broken', { comment: 'Insert chipped on edge', tablet_id: 'TAB-C2' })
  });
  assert.equal(res.status, 201);
  assert.equal(res.data.stop.state, 'disputed');
  assert.equal(res.data.stop.tag, null);
  assert.equal(res.data.stop.tags.length, 2);
  assert.deepEqual(res.data.stop.tags.map(function (x) { return x.user_name + ':' + x.reason_code; }), ['Ravi:machine_breakdown', 'Meena:tooling']);

  // Shift A 2026-11-10: 80 total minutes, S-1003 contributes 20 disputed minutes. Nothing is counted.
  res = await request(ctx.base, 'GET', '/reports/shift?date=2026-11-10&shift=A', { token: suresh });
  assert.equal(res.status, 200);
  assert.equal(res.data.signed, false);
  assert.equal(res.data.as_signed, null);
  const reportA = res.data.current;
  assert.equal(reportA.summary.total_minutes, 80);
  assert.equal(reportA.summary.disputed_minutes, 20);
  assert.equal(reportA.summary.untagged_minutes, 60);
  assert.equal(reportA.summary.tagged_pct, 0);
  assert.equal(reportA.summary.confirmed_only_pct, 0);
  assert.deepEqual(reportA.top_drivers, []);
  assert.equal(reportA.entries.filter(function (e) { return e.stop_id === 'S-1003'; })[0].minutes, 20);

  // Shift B 2026-11-10: S-1003 contributes 25 disputed minutes (70 total: +15 S-1004 +30 S-1005 untagged).
  res = await request(ctx.base, 'GET', '/reports/shift?date=2026-11-10&shift=B', { token: suresh });
  let reportB = res.data.current;
  assert.equal(reportB.summary.total_minutes, 70);
  assert.equal(reportB.summary.disputed_minutes, 25);
  assert.equal(reportB.summary.untagged_minutes, 45);
  assert.deepEqual(reportB.top_drivers, []);

  // Operator cannot resolve; supervisor resolves with Ravi's tag.
  res = await request(ctx.base, 'POST', '/stops/S-1003/resolve', { token: ravi, body: { event_id: raviEventId } });
  assert.equal(res.status, 403);
  res = await request(ctx.base, 'POST', '/stops/S-1003/resolve', { token: anitha, body: { event_id: raviEventId, note: 'Breaker tripped' } });
  assert.equal(res.status, 200);
  assert.equal(res.data.stop.state, 'confirmed');
  assert.equal(res.data.stop.tag.reason_code, 'machine_breakdown');
  assert.equal(res.data.stop.tags.length, 2);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM tag_events WHERE stop_id = ?').get('S-1003').n, 2);

  res = await request(ctx.base, 'POST', '/stops/S-1003/resolve', { token: anitha, body: { event_id: raviEventId } });
  assert.equal(res.status, 409);
  assert.match(res.data.error, /not disputed/);

  // After resolution S-1003 counts as confirmed: A = 20/80 = 25%, B = 25/70 = 35.7%.
  res = await request(ctx.base, 'GET', '/reports/shift?date=2026-11-10&shift=A', { token: suresh });
  const afterA = res.data.current;
  assert.equal(afterA.summary.confirmed_minutes, 20);
  assert.equal(afterA.summary.disputed_minutes, 0);
  assert.equal(afterA.summary.untagged_minutes, 60);
  assert.equal(afterA.summary.tagged_pct, 25);
  assert.equal(afterA.summary.confirmed_only_pct, 25);
  assert.deepEqual(afterA.top_drivers, [{ reason_code: 'machine_breakdown', reason_label: 'Machine breakdown', minutes: 20, pct_of_total: 25, pct_of_tagged: 100 }]);

  res = await request(ctx.base, 'GET', '/reports/shift?date=2026-11-10&shift=B', { token: suresh });
  reportB = res.data.current;
  assert.equal(reportB.summary.confirmed_minutes, 25);
  assert.equal(reportB.summary.disputed_minutes, 0);
  assert.equal(reportB.summary.untagged_minutes, 45);
  assert.equal(reportB.summary.tagged_pct, 35.7);
  assert.equal(reportB.summary.confirmed_only_pct, 35.7);
  assert.equal(reportB.top_drivers[0].reason_code, 'machine_breakdown');
  assert.equal(reportB.top_drivers[0].minutes, 25);

  // Stop detail still shows both kept tags.
  res = await request(ctx.base, 'GET', '/stops/S-1003', { token: suresh });
  assert.equal(res.data.stop.tags.length, 2);
});

test('POST /sync batch: idempotent per UUID, per-item accepted/duplicate/rejected, no double insert', async function (t) {
  const ctx = await withServer(t);
  const ravi = await login(ctx.base, 'ravi', '1111');
  const e1 = tagBody(201, 'S-1001', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C1', user_id: 'meena' }); // user_id in payload is ignored
  const e2 = tagBody(202, 'S-1004', 'waiting_for_material', 'raw_material_unavailable', { part_number: 'PN-12345', tablet_id: 'TAB-C2' });
  const e3 = tagBody(203, 'S-1001', 'tooling', 'tool_broken', { comment: 'bad', tablet_id: 'TAB-C1' });
  const e4 = tagBody(201, 'S-1001', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C1' }); // duplicate UUID of e1

  let res = await request(ctx.base, 'POST', '/sync', { token: ravi, body: { events: [e1, e2, e3, e4] } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.summary, { total: 4, accepted: 2, duplicate: 1, rejected: 1 });
  assert.deepEqual(res.data.results.map(function (r) { return r.status; }), ['accepted', 'accepted', 'rejected', 'duplicate']);
  assert.match(res.data.results[2].error, /Tool broken/);
  assert.equal(res.data.results[2].http_status, 400);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM tag_events').get().n, 2);

  // Server attributes tags to the authenticated user, not to a user_id inside the payload.
  res = await request(ctx.base, 'GET', '/stops/S-1001', { token: ravi });
  assert.equal(res.data.stop.state, 'uncontested');
  assert.equal(res.data.stop.tag.user_id, 'ravi');
  assert.equal(res.data.stop.tags.length, 1);
  res = await request(ctx.base, 'GET', '/stops/S-1004', { token: ravi });
  assert.equal(res.data.stop.tag.part_number, 'PN-12345');

  // Replaying the whole batch inserts nothing new.
  res = await request(ctx.base, 'POST', '/sync', { token: ravi, body: { events: [e1, e2, e3, e4] } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.summary, { total: 4, accepted: 0, duplicate: 3, rejected: 1 });
  assert.deepEqual(res.data.results.map(function (r) { return r.status; }), ['duplicate', 'duplicate', 'rejected', 'duplicate']);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM tag_events').get().n, 2);

  // Batch envelope validation and empty batch.
  res = await request(ctx.base, 'POST', '/sync', { token: ravi, body: {} });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /events must be an array/);
  res = await request(ctx.base, 'POST', '/sync', { token: ravi, body: { events: [] } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.summary, { total: 0, accepted: 0, duplicate: 0, rejected: 0 });
});

test('metric: uncontested counts in headline tagged_pct; confirmed_only_pct rises only after confirm', async function (t) {
  const ctx = await withServer(t);
  const ravi = await login(ctx.base, 'ravi', '1111');
  const anitha = await login(ctx.base, 'anitha', '4444');
  const suresh = await login(ctx.base, 'suresh', '5555');

  await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(301, 'S-1001', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C1' }) });
  let res = await request(ctx.base, 'GET', '/reports/shift?date=2026-11-10&shift=A', { token: suresh });
  let s = res.data.current.summary;
  assert.equal(s.uncontested_minutes, 19);
  assert.equal(s.confirmed_minutes, 0);
  assert.equal(s.tagged_pct, 23.8);
  assert.equal(s.confirmed_only_pct, 0);
  assert.deepEqual(res.data.current.top_drivers.map(function (d) { return d.reason_code + ':' + d.minutes; }), ['breaks:19']);

  res = await request(ctx.base, 'POST', '/stops/S-1001/confirm', { token: ravi, body: {} });
  assert.equal(res.status, 403);
  res = await request(ctx.base, 'POST', '/stops/S-1001/confirm', { token: anitha, body: {} });
  assert.equal(res.status, 200);
  assert.equal(res.data.stop.state, 'confirmed');
  res = await request(ctx.base, 'POST', '/stops/S-1001/confirm', { token: anitha, body: {} });
  assert.equal(res.status, 409);
  assert.match(res.data.error, /already confirmed/);

  res = await request(ctx.base, 'GET', '/reports/shift?date=2026-11-10&shift=A', { token: suresh });
  s = res.data.current.summary;
  assert.equal(s.confirmed_minutes, 19);
  assert.equal(s.uncontested_minutes, 0);
  assert.equal(s.tagged_pct, 23.8);
  assert.equal(s.confirmed_only_pct, 23.8);

  // Confirm an untagged stop without data -> 400; supervisor can confirm with a new supervisor tag.
  res = await request(ctx.base, 'POST', '/stops/S-1003/confirm', { token: anitha, body: {} });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /has no tag to confirm/);
  res = await request(ctx.base, 'POST', '/stops/S-1003/confirm', { token: anitha, body: { event_id: 987654 } });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /does not belong to stop S-1003/);
  res = await request(ctx.base, 'POST', '/stops/S-1003/confirm', {
    token: anitha,
    body: { reason_code: 'planned_maint_no_prod', subreason_code: 'pm_calibration_cleaning', note: 'Planned PM' }
  });
  assert.equal(res.status, 200);
  assert.equal(res.data.stop.state, 'confirmed');
  assert.equal(res.data.stop.tag.user_id, 'anitha');
  assert.equal(res.data.stop.tag.reason_code, 'planned_maint_no_prod');
  // Invalid supervisor new tag is rejected by the taxonomy rules.
  res = await request(ctx.base, 'POST', '/stops/S-1004/confirm', {
    token: anitha, body: { reason_code: 'machine_breakdown', subreason_code: 'controller_software', comment: 'short' }
  });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /at least 10 characters/);
});

test('split and merge API: supervisor-only, sum rule, adjacency, non-destructive lineage', async function (t) {
  const ctx = await withServer(t);
  const ravi = await login(ctx.base, 'ravi', '1111');
  const anitha = await login(ctx.base, 'anitha', '4444');
  const suresh = await login(ctx.base, 'suresh', '5555');

  // Operator forbidden.
  let res = await request(ctx.base, 'POST', '/stops/S-1005/split', { token: ravi, body: { parts: [{ minutes: 30 }, { minutes: 30 }] } });
  assert.equal(res.status, 403);
  res = await request(ctx.base, 'POST', '/stops/merge', { token: ravi, body: { stop_ids: ['S-1008', 'S-1009'] } });
  assert.equal(res.status, 403);

  // Split sum rule.
  res = await request(ctx.base, 'POST', '/stops/S-1005/split', { token: anitha, body: { parts: [{ minutes: 30 }, { minutes: 20 }] } });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /Segment durations \(50 min\) must sum exactly to the stop duration \(60 min\)/);
  res = await request(ctx.base, 'POST', '/stops/S-1005/split', { token: anitha, body: { parts: [{ minutes: 60 }] } });
  assert.equal(res.status, 400);

  // Valid split of S-1005 (21:30-22:30, 60 min) into 30 + 30.
  res = await request(ctx.base, 'POST', '/stops/S-1005/split', { token: anitha, body: { parts: [{ minutes: 30 }, { minutes: 30 }] } });
  assert.equal(res.status, 201);
  assert.equal(res.data.original.status, 'split');
  assert.deepEqual(res.data.parts.map(function (p) { return p.id + ':' + p.machine_id + ':' + p.parent_stop_id; }), ['S-1005.1:M09:S-1005', 'S-1005.2:M09:S-1005']);
  assert.deepEqual(res.data.parts[0].segments.map(function (s) { return s.shift_code + ':' + s.minutes; }), ['B:30']);
  assert.deepEqual(res.data.parts[1].segments.map(function (s) { return s.shift_code + ':' + s.minutes; }), ['C:30']);

  // Original is kept (non-destructive) but no longer counted; children are counted.
  res = await request(ctx.base, 'GET', '/stops/S-1005', { token: suresh });
  assert.equal(res.status, 200);
  assert.equal(res.data.stop.status, 'split');
  res = await request(ctx.base, 'GET', '/reports/shift?date=2026-11-10&shift=C', { token: suresh });
  let ids = res.data.current.entries.map(function (e) { return e.stop_id; });
  assert.ok(ids.indexOf('S-1005.2') !== -1);
  assert.equal(ids.indexOf('S-1005'), -1);
  res = await request(ctx.base, 'GET', '/reports/shift?date=2026-11-10&shift=B', { token: suresh });
  ids = res.data.current.entries.map(function (e) { return e.stop_id; });
  assert.ok(ids.indexOf('S-1005.1') !== -1);
  assert.equal(ids.indexOf('S-1005'), -1);

  // Merge S-1008 + S-1009 (adjacent, M21, 3 + 38 = 41 min), given out of order via /stops/merge.
  res = await request(ctx.base, 'POST', '/stops/merge', { token: anitha, body: { stop_ids: ['S-1009', 'S-1008'] } });
  assert.equal(res.status, 201);
  assert.equal(res.data.merged.id, 'S-1008+S-1009');
  assert.equal(res.data.merged.minutes, 41);
  assert.equal(res.data.merged.status, 'active');
  assert.deepEqual(res.data.sources.map(function (s) { return s.id + ':' + s.status; }), ['S-1008:merged', 'S-1009:merged']);
  res = await request(ctx.base, 'GET', '/stops/S-1008', { token: suresh });
  assert.equal(res.status, 200);
  assert.equal(res.data.stop.status, 'merged');
  res = await request(ctx.base, 'GET', '/reports/shift?date=2026-11-10&shift=A', { token: suresh });
  ids = res.data.current.entries.map(function (e) { return e.stop_id; });
  assert.ok(ids.indexOf('S-1008+S-1009') !== -1);
  assert.equal(ids.indexOf('S-1008'), -1);
  assert.equal(ids.indexOf('S-1009'), -1);
  // Sources can't be merged again.
  res = await request(ctx.base, 'POST', '/stops/merge', { token: anitha, body: { stop_ids: ['S-1008', 'S-1009'] } });
  assert.equal(res.status, 409);
  assert.match(res.data.error, /is merged and cannot be merged/);

  // Alternate route /stops/:id/merge with body { other_stop_id } merges S-1003 + S-1004 (M05, 60 min).
  res = await request(ctx.base, 'POST', '/stops/S-1003/merge', { token: anitha, body: { other_stop_id: 'S-1004' } });
  assert.equal(res.status, 201);
  assert.equal(res.data.merged.id, 'S-1003+S-1004');
  assert.equal(res.data.merged.minutes, 60);
  assert.deepEqual(res.data.merged.segments.map(function (s) { return s.shift_code + ':' + s.minutes; }), ['A:20', 'B:40']);

  // Same machine but a gap in time -> 400 adjacency error.
  const ins = ctx.db.prepare(
    "INSERT INTO stops (id, plant_id, machine_id, start_at, end_at, status, parent_stop_id, created_by, created_at, updated_at) VALUES (?, 'P1', 'M09', ?, ?, 'active', NULL, 'test', ?, ?)"
  );
  ins.run('S-2001', Date.parse('2026-11-10T10:00:00+05:30'), Date.parse('2026-11-10T10:10:00+05:30'), Date.now(), Date.now());
  ins.run('S-2002', Date.parse('2026-11-10T10:15:00+05:30'), Date.parse('2026-11-10T10:20:00+05:30'), Date.now(), Date.now());
  res = await request(ctx.base, 'POST', '/stops/merge', { token: anitha, body: { stop_ids: ['S-2001', 'S-2002'] } });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /Stops must be adjacent/);

  // Different machines -> 400 (S-2001 is on M09, S-1008+S-1009 is on M21).
  res = await request(ctx.base, 'POST', '/stops/merge', { token: anitha, body: { stop_ids: ['S-2001', 'S-1008+S-1009'] } });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /same machine/);

  // Invalid bodies.
  res = await request(ctx.base, 'POST', '/stops/merge', { token: anitha, body: { stop_ids: ['S-2001'] } });
  assert.equal(res.status, 400);
  res = await request(ctx.base, 'POST', '/stops/S-1006/split', { token: anitha, body: { parts: [{ minutes: 30 }, { minutes: 30 }] } });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /Open stop S-1006 cannot be split/);
});

test('sign-off, signed-shift lock, amendments (as-signed vs current), audit chain and tamper detection via API', async function (t) {
  const ctx = await withServer(t);
  const ravi = await login(ctx.base, 'ravi', '1111');
  const anitha = await login(ctx.base, 'anitha', '4444');
  const suresh = await login(ctx.base, 'suresh', '5555');

  await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(401, 'S-1001', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C1' }) });

  // Before sign-off: as_signed null, current is live, amendments are rejected.
  let res = await request(ctx.base, 'GET', '/reports/shift?date=2026-11-10&shift=A', { token: suresh });
  assert.equal(res.data.signed, false);
  assert.equal(res.data.as_signed, null);
  assert.equal(res.data.current.summary.uncontested_minutes, 19);
  res = await request(ctx.base, 'POST', '/amendments', {
    token: anitha,
    body: { shift_date: '2026-11-10', shift_code: 'A', stop_id: 'S-1003', new_value: { reason_code: 'machine_breakdown', subreason_code: 'electrical_fault' }, why: 'too early' }
  });
  assert.equal(res.status, 409);
  assert.match(res.data.error, /is not signed off yet/);

  // Sign-off permission + body validation.
  res = await request(ctx.base, 'POST', '/shifts/signoff', { token: ravi, body: { shift_date: '2026-11-10', shift_code: 'A' } });
  assert.equal(res.status, 403);
  res = await request(ctx.base, 'POST', '/shifts/signoff', { token: anitha, body: { shift_code: 'A' } });
  assert.equal(res.status, 400);
  res = await request(ctx.base, 'POST', '/shifts/signoff', { token: anitha, body: { shift_date: '2026-13-40', shift_code: 'A' } });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /not a real calendar date/);
  res = await request(ctx.base, 'POST', '/shifts/signoff', { token: anitha, body: { shift_date: '2026-11-10', shift_code: 'Z' } });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /shift must be one of A, B, C/);

  // Sign off shift A 2026-11-10.
  res = await request(ctx.base, 'POST', '/shifts/signoff', { token: anitha, body: { shift_date: '2026-11-10', shift_code: 'A' } });
  assert.equal(res.status, 201);
  const signoffA = res.data.signoff;
  assert.equal(signoffA.shift_date, '2026-11-10');
  assert.equal(signoffA.shift_code, 'A');
  assert.equal(signoffA.signed_by, 'anitha');
  assert.equal(signoffA.prev_hash, '0'.repeat(64));
  assert.match(signoffA.snapshot_hash, /^[0-9a-f]{64}$/);
  assert.match(signoffA.chain_hash, /^[0-9a-f]{64}$/);
  assert.equal(res.data.as_signed.summary.tagged_pct, 23.8);
  assert.equal(res.data.as_signed.summary.uncontested_minutes, 19);

  // Duplicate sign-off rejected.
  res = await request(ctx.base, 'POST', '/shifts/signoff', { token: anitha, body: { shift_date: '2026-11-10', shift_code: 'A' } });
  assert.equal(res.status, 409);
  assert.match(res.data.error, /already signed off/);

  // Signed shift locks tag/confirm/split/merge for overlapping stops.
  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(402, 'S-1003', 'machine_breakdown', 'electrical_fault', { tablet_id: 'TAB-C2' }) });
  assert.equal(res.status, 409);
  assert.match(res.data.error, /Shift A 2026-11-10 is already signed off; file an amendment instead/);
  res = await request(ctx.base, 'POST', '/stops/S-1001/confirm', { token: anitha, body: {} });
  assert.equal(res.status, 409);
  assert.match(res.data.error, /already signed off/);
  res = await request(ctx.base, 'POST', '/stops/S-1003/split', { token: anitha, body: { parts: [{ minutes: 20 }, { minutes: 25 }] } });
  assert.equal(res.status, 409);
  res = await request(ctx.base, 'POST', '/stops/merge', { token: anitha, body: { stop_ids: ['S-1008', 'S-1009'] } });
  assert.equal(res.status, 409);
  // A stop outside the signed shift can still be tagged.
  res = await request(ctx.base, 'POST', '/tags', { token: ravi, body: tagBody(403, 'S-1005', 'machine_breakdown', 'hydraulic_coolant', { tablet_id: 'TAB-C3' }) });
  assert.equal(res.status, 201);

  // Amendment validation.
  res = await request(ctx.base, 'POST', '/amendments', {
    token: ravi, body: { shift_date: '2026-11-10', shift_code: 'A', stop_id: 'S-1003', new_value: { reason_code: 'machine_breakdown', subreason_code: 'electrical_fault' }, why: 'x' }
  });
  assert.equal(res.status, 403);
  res = await request(ctx.base, 'POST', '/amendments', {
    token: anitha, body: { shift_date: '2026-11-10', shift_code: 'A', stop_id: 'S-1003', new_value: { reason_code: 'machine_breakdown', subreason_code: 'electrical_fault' }, why: '   ' }
  });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /why is required/);
  res = await request(ctx.base, 'POST', '/amendments', {
    token: anitha, body: { shift_date: '2026-11-10', shift_code: 'A', stop_id: 'S-1005', new_value: { reason_code: 'machine_breakdown', subreason_code: 'electrical_fault' }, why: 'wrong shift' }
  });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /not part of shift A 2026-11-10/);
  res = await request(ctx.base, 'POST', '/amendments', {
    token: anitha, body: { shift_date: '2026-11-10', shift_code: 'A', stop_id: 'S-1003', new_value: { reason_code: 'machine_breakdown', subreason_code: 'controller_software', comment: 'short' }, why: 'rule check' }
  });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /at least 10 characters/);

  // Valid amendment: S-1003 was untagged at sign-off; now corrected to electrical fault.
  res = await request(ctx.base, 'POST', '/amendments', {
    token: anitha,
    body: {
      shift_date: '2026-11-10', shift_code: 'A', stop_id: 'S-1003',
      new_value: { reason_code: 'machine_breakdown', subreason_code: 'electrical_fault' },
      why: 'Operator confirmed electrical fault after sign-off'
    }
  });
  assert.equal(res.status, 201);
  const amend = res.data.amendment;
  assert.equal(amend.stop_id, 'S-1003');
  assert.deepEqual(amend.original_value, { state: 'untagged', tag: null });
  assert.equal(amend.new_value.reason_code, 'machine_breakdown');
  assert.equal(amend.new_value.subreason_code, 'electrical_fault');
  assert.equal(amend.why, 'Operator confirmed electrical fault after sign-off');
  assert.equal(amend.amended_by, 'anitha');
  assert.equal(amend.amended_by_name, 'Anitha');
  assert.ok(Number.isInteger(amend.amended_at));

  // Report: as-signed is frozen, current reflects the amendment.
  res = await request(ctx.base, 'GET', '/reports/shift?date=2026-11-10&shift=A', { token: suresh });
  assert.equal(res.status, 200);
  assert.equal(res.data.signed, true);
  assert.equal(res.data.signoff.snapshot_hash, signoffA.snapshot_hash);
  assert.equal(res.data.as_signed.summary.tagged_minutes, 19);
  assert.equal(res.data.as_signed.summary.tagged_pct, 23.8);
  assert.equal(res.data.as_signed.summary.confirmed_only_pct, 0);
  assert.equal(res.data.as_signed.entries.filter(function (e) { return e.stop_id === 'S-1003'; })[0].state, 'untagged');
  // S-1003 (20) becomes confirmed via the amendment; S-1001 (19) stays uncontested.
  assert.equal(res.data.current.summary.confirmed_minutes, 20);
  assert.equal(res.data.current.summary.uncontested_minutes, 19);
  assert.equal(res.data.current.summary.untagged_minutes, 41);
  assert.equal(res.data.current.summary.disputed_minutes, 0);
  assert.equal(res.data.current.summary.tagged_minutes, 39);
  assert.equal(res.data.current.summary.tagged_pct, 48.8);
  assert.equal(res.data.current.summary.confirmed_only_pct, 25); // 20 / 80
  const currentEntry = res.data.current.entries.filter(function (e) { return e.stop_id === 'S-1003'; })[0];
  assert.equal(currentEntry.state, 'confirmed');
  assert.equal(currentEntry.tag.via, 'amendment');
  assert.equal(currentEntry.tag.amendment_id, amend.id);
  assert.equal(res.data.amendments.length, 1);
  assert.equal(res.data.amendments[0].id, amend.id);

  res = await request(ctx.base, 'GET', '/amendments?shift_date=2026-11-10&shift_code=A', { token: suresh });
  assert.equal(res.status, 200);
  assert.equal(res.data.amendments.length, 1);
  res = await request(ctx.base, 'GET', '/amendments', { token: suresh });
  assert.equal(res.status, 200);
  assert.equal(res.data.amendments.length, 1);
  res = await request(ctx.base, 'GET', '/amendments', { token: ravi });
  assert.equal(res.status, 403);

  // Sign off shift B: chain links to A.
  res = await request(ctx.base, 'POST', '/shifts/signoff', { token: anitha, body: { shift_date: '2026-11-10', shift_code: 'B' } });
  assert.equal(res.status, 201);
  const signoffB = res.data.signoff;
  assert.equal(signoffB.prev_hash, signoffA.chain_hash);

  // Audit verify recomputes the chain: clean.
  res = await request(ctx.base, 'GET', '/audit/verify', { token: suresh });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.checked, 2);
  assert.deepEqual(res.data.problems, []);

  // Daily report combines A, B and C for the shift_date (current views; C still live).
  res = await request(ctx.base, 'GET', '/reports/daily?date=2026-11-10', { token: suresh });
  assert.equal(res.status, 200);
  assert.equal(res.data.date, '2026-11-10');
  assert.equal(res.data.shifts.A.signed, true);
  assert.equal(res.data.shifts.B.signed, true);
  assert.equal(res.data.shifts.C.signed, false);
  // A current: 80 total, S-1003 20 confirmed (amendment) + S-1001 19 uncontested = 39 tagged.
  // B signed: 70 total, S-1005 30 uncontested = 30 tagged (S-1003 25 + S-1004 15 untagged).
  // C live: 480 total, S-1005 30 uncontested, S-1006 430 untagged, S-1007 20 untagged = 30 tagged.
  assert.equal(res.data.shifts.A.current.summary.tagged_minutes, 39);
  assert.equal(res.data.shifts.B.current.summary.tagged_minutes, 30);
  assert.equal(res.data.shifts.C.current.summary.tagged_minutes, 30);
  assert.equal(res.data.totals.total_minutes, 630);
  assert.equal(res.data.totals.tagged_minutes, 99);
  assert.equal(res.data.totals.confirmed_minutes, 20);
  assert.equal(res.data.totals.uncontested_minutes, 79);
  assert.equal(res.data.totals.disputed_minutes, 0);
  assert.equal(res.data.totals.untagged_minutes, 531);
  assert.equal(res.data.totals.tagged_pct, 15.7); // 99 / 630 = 15.71%
  assert.equal(res.data.totals.confirmed_only_pct, 3.2); // 20 / 630 = 3.17%

  // Tamper with the frozen snapshot (trigger dropped first to simulate a DB-level attacker).
  ctx.db.exec('DROP TRIGGER trg_shift_signoffs_no_update');
  ctx.db.prepare('UPDATE shift_signoffs SET snapshot_json = ? WHERE id = ?').run('{"tampered":true}', signoffA.id);
  res = await request(ctx.base, 'GET', '/audit/verify', { token: suresh });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, false);
  assert.equal(res.data.checked, 2);
  assert.ok(res.data.problems.some(function (p) { return p.problem === 'snapshot_hash_mismatch' && p.signoff_id === signoffA.id; }));
  // A corrupted signed snapshot is reported as a server error with a logged reason, not a crash.
  res = await request(ctx.base, 'GET', '/reports/shift?date=2026-11-10&shift=A', { token: suresh });
  assert.equal(res.status, 500);
  assert.equal(res.data.error, 'Internal server error');
});

test('SSE /events: manager receives hello and live tag-created events; auth enforced', async function (t) {
  const ctx = await withServer(t);
  const manager = await login(ctx.base, 'suresh', '5555');
  const operator = await login(ctx.base, 'ravi', '1111');

  let res = await fetch(ctx.base + '/events');
  assert.equal(res.status, 401);
  await res.text();
  res = await fetch(ctx.base + '/events?token=' + encodeURIComponent(operator));
  assert.equal(res.status, 403);
  await res.text();

  const controller = new AbortController();
  const streamRes = await fetch(ctx.base + '/events?token=' + encodeURIComponent(manager), { signal: controller.signal });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get('content-type'), /text\/event-stream/);
  assert.match(streamRes.headers.get('cache-control'), /no-cache/);

  const reader = streamRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  function withTimeout(promise, ms, label) {
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () { reject(new Error('timeout: ' + label + ' | buffer=' + buffer.slice(0, 300))); }, ms);
      promise.then(function (v) { clearTimeout(timer); resolve(v); }, function (e) { clearTimeout(timer); reject(e); });
    });
  }
  async function readUntil(pattern, label) {
    while (!pattern.test(buffer)) {
      const chunk = await withTimeout(reader.read(), 5000, label);
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    assert.match(buffer, pattern, label);
  }

  await readUntil(/event: hello/, 'hello event');
  const postPromise = request(ctx.base, 'POST', '/tags', {
    token: operator, body: tagBody(501, 'S-1001', 'breaks', 'tea_meal_break', { tablet_id: 'TAB-C1' })
  });
  await readUntil(/event: tag-created/, 'tag-created event');
  const post = await postPromise;
  assert.equal(post.status, 201);
  assert.match(buffer, /"stop_id":"S-1001"/);
  assert.match(buffer, new RegExp('"event_uuid":"' + testUuid(501) + '"'));

  controller.abort();
  try { await reader.cancel(); } catch (e) { /* aborted */ }
});

test('login throttling: repeated failures return 429, other users are unaffected', async function (t) {
  const ctx = await withServer(t);
  for (let i = 0; i < 5; i++) {
    const res = await request(ctx.base, 'POST', '/auth/login', { body: { username: 'ravi', pin: '9999' } });
    assert.equal(res.status, 401);
  }
  const blocked = await request(ctx.base, 'POST', '/auth/login', { body: { username: 'ravi', pin: '1111' } });
  assert.equal(blocked.status, 429);
  assert.match(blocked.data.error, /Too many failed login attempts/);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  // Another user from the same IP can still log in.
  const meena = await request(ctx.base, 'POST', '/auth/login', { body: { username: 'meena', pin: '2222' } });
  assert.equal(meena.status, 200);
});
