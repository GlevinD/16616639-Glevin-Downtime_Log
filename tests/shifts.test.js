'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  clipStopToShifts, clipRangeToShift, shiftForInstant, shiftWindow, formatIst, MINUTE_MS
} = require('../src/shifts');

const t = function (iso) { return Date.parse(iso); };

test('shift windows are 8 hours and keyed by start date in IST', function () {
  const a = shiftWindow('2026-11-10', 'A');
  assert.equal(formatIst(a.start), '2026-11-10 06:00 IST');
  assert.equal(formatIst(a.end), '2026-11-10 14:00 IST');
  const b = shiftWindow('2026-11-10', 'B');
  assert.equal(formatIst(b.start), '2026-11-10 14:00 IST');
  assert.equal(formatIst(b.end), '2026-11-10 22:00 IST');
  const c = shiftWindow('2026-11-10', 'C');
  assert.equal(formatIst(c.start), '2026-11-10 22:00 IST');
  assert.equal(formatIst(c.end), '2026-11-11 06:00 IST');
  assert.equal(a.end - a.start, 8 * 60 * MINUTE_MS);
  assert.equal(c.end - c.start, 8 * 60 * MINUTE_MS);
});

test('shiftForInstant maps boundary instants to the right shift and date', function () {
  assert.deepEqual(shiftForInstant(t('2026-11-10T06:00:00+05:30')), { shift_date: '2026-11-10', shift_code: 'A' });
  assert.deepEqual(shiftForInstant(t('2026-11-10T13:59:59+05:30')), { shift_date: '2026-11-10', shift_code: 'A' });
  assert.deepEqual(shiftForInstant(t('2026-11-10T14:00:00+05:30')), { shift_date: '2026-11-10', shift_code: 'B' });
  assert.deepEqual(shiftForInstant(t('2026-11-10T21:59:59+05:30')), { shift_date: '2026-11-10', shift_code: 'B' });
  assert.deepEqual(shiftForInstant(t('2026-11-10T22:00:00+05:30')), { shift_date: '2026-11-10', shift_code: 'C' });
  // 05:40 on 2026-11-11 is still shift C of 2026-11-10.
  assert.deepEqual(shiftForInstant(t('2026-11-11T05:40:00+05:30')), { shift_date: '2026-11-10', shift_code: 'C' });
  assert.deepEqual(shiftForInstant(t('2026-11-11T06:00:00+05:30')), { shift_date: '2026-11-11', shift_code: 'A' });
});

test('S-1003 clips to 20 min in A and 25 min in B (same shift date 2026-11-10)', function () {
  const start = t('2026-11-10T13:40:00+05:30');
  const end = t('2026-11-10T14:25:00+05:30');
  const segs = clipStopToShifts(start, end, null);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].shift_date, '2026-11-10');
  assert.equal(segs[0].shift_code, 'A');
  assert.equal(segs[0].minutes, 20);
  assert.equal(formatIst(segs[0].start_at), '2026-11-10 13:40 IST');
  assert.equal(formatIst(segs[0].end_at), '2026-11-10 14:00 IST');
  assert.equal(segs[1].shift_date, '2026-11-10');
  assert.equal(segs[1].shift_code, 'B');
  assert.equal(segs[1].minutes, 25);
  assert.equal(formatIst(segs[1].start_at), '2026-11-10 14:00 IST');
  assert.equal(formatIst(segs[1].end_at), '2026-11-10 14:25 IST');
});

test('S-1007 clips to 20 min in C (2026-11-10) and 20 min in A (2026-11-11)', function () {
  const start = t('2026-11-11T05:40:00+05:30');
  const end = t('2026-11-11T06:20:00+05:30');
  const segs = clipStopToShifts(start, end, null);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].shift_date, '2026-11-10');
  assert.equal(segs[0].shift_code, 'C');
  assert.equal(segs[0].minutes, 20);
  assert.equal(segs[1].shift_date, '2026-11-11');
  assert.equal(segs[1].shift_code, 'A');
  assert.equal(segs[1].minutes, 20);
});

test('S-1005 (21:30-22:30) clips to 30 min in B and 30 min in C', function () {
  const segs = clipStopToShifts(t('2026-11-10T21:30:00+05:30'), t('2026-11-10T22:30:00+05:30'), null);
  assert.deepEqual(segs.map(function (s) { return s.shift_code + ':' + s.minutes; }), ['B:30', 'C:30']);
});

test('open stop counts up to now, or up to shift end when now is past the shift', function () {
  const start = t('2026-11-10T22:50:00+05:30');

  // now = 23:10 IST, still inside shift C of 2026-11-10 -> 20 min in C only.
  const early = clipStopToShifts(start, null, t('2026-11-10T23:10:00+05:30'));
  assert.equal(early.length, 1);
  assert.equal(early[0].shift_code, 'C');
  assert.equal(early[0].minutes, 20);

  // now = 06:30 IST next day -> C capped at shift end (430 min) + A 30 min so far.
  const late = clipStopToShifts(start, null, t('2026-11-11T06:30:00+05:30'));
  assert.deepEqual(late.map(function (s) { return s.shift_date + '/' + s.shift_code + ':' + s.minutes; }),
    ['2026-11-10/C:430', '2026-11-11/A:30']);

  // For a report after the shift has ended, the open stop is capped at the shift end (06:00).
  const nowMuchLater = t('2026-12-15T12:00:00+05:30');
  const seg = clipRangeToShift(start, nowMuchLater, '2026-11-10', 'C');
  assert.equal(seg.minutes, 430);
  assert.equal(formatIst(seg.end_at), '2026-11-11 06:00 IST');
  assert.equal(clipRangeToShift(start, nowMuchLater, '2026-11-09', 'C'), null);
});
