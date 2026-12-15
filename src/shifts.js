'use strict';

// IST is a fixed +05:30 offset (no daylight saving). Instants are UTC epoch milliseconds.
// Shifts: A 06:00-14:00, B 14:00-22:00, C 22:00-06:00 (next day). shift_date is the date the shift starts.
const { httpError } = require('./errors');

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const IST_OFFSET_MS = 5.5 * HOUR_MS;
const SHIFT_CODES = ['A', 'B', 'C'];
// [start hour, end hour] relative to IST midnight; C ends at 30 = 06:00 next day.
const SHIFT_HOURS = { A: [6, 14], B: [14, 22], C: [22, 30] };

function parseDateParts(dateStr) {
  if (typeof dateStr !== 'string') throw httpError(400, 'date must be YYYY-MM-DD');
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) throw httpError(400, 'date must be YYYY-MM-DD (got "' + dateStr + '")');
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const d = parseInt(m[3], 10);
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    throw httpError(400, 'date is not a real calendar date: ' + dateStr);
  }
  return { y: y, m: mo, d: d };
}

function assertShiftCode(shiftCode) {
  if (SHIFT_CODES.indexOf(shiftCode) === -1) {
    throw httpError(400, 'shift must be one of A, B, C (got "' + shiftCode + '")');
  }
}

// Epoch ms for 00:00 IST on the given date.
function istMidnightMs(dateStr) {
  const p = parseDateParts(dateStr);
  return Date.UTC(p.y, p.m - 1, p.d) - IST_OFFSET_MS;
}

// { shift_date, shift_code, start, end } in epoch ms for a shift identified by its start date.
function shiftWindow(shiftDate, shiftCode) {
  const midnight = istMidnightMs(shiftDate);
  assertShiftCode(shiftCode);
  const hours = SHIFT_HOURS[shiftCode];
  return {
    shift_date: shiftDate,
    shift_code: shiftCode,
    start: midnight + hours[0] * HOUR_MS,
    end: midnight + hours[1] * HOUR_MS
  };
}

// Which shift contains this instant? Returns { shift_date, shift_code }.
function shiftForInstant(ms) {
  if (!isFinite(ms)) throw new Error('shiftForInstant needs a finite epoch ms');
  const local = new Date(ms + IST_OFFSET_MS);
  const hour = local.getUTCHours();
  const dateStr = local.toISOString().slice(0, 10);
  if (hour >= 6 && hour < 14) return { shift_date: dateStr, shift_code: 'A' };
  if (hour >= 14 && hour < 22) return { shift_date: dateStr, shift_code: 'B' };
  if (hour >= 22) return { shift_date: dateStr, shift_code: 'C' };
  // 00:00-05:59 IST belongs to the previous calendar day's C shift.
  const prev = new Date(local.getTime() - DAY_MS).toISOString().slice(0, 10);
  return { shift_date: prev, shift_code: 'C' };
}

// IST calendar date (YYYY-MM-DD) for display/filtering.
function istDateString(ms) {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

// Human-readable IST timestamp, e.g. "2026-11-10 13:40 IST".
function formatIst(ms) {
  if (ms === null || ms === undefined) return null;
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ') + ' IST';
}

// Clip a range [startMs, endMs) to one shift window. Returns null when there is no overlap.
function clipRangeToShift(startMs, endMs, shiftDate, shiftCode) {
  const win = shiftWindow(shiftDate, shiftCode);
  const s = Math.max(startMs, win.start);
  const e = Math.min(endMs, win.end);
  if (e <= s) return null;
  return { start_at: s, end_at: e, minutes: (e - s) / MINUTE_MS };
}

// Clip a stop to all intersecting shifts, in order. For an open stop pass endMs = null and now.
function clipStopToShifts(startMs, endMs, now) {
  if (!isFinite(startMs)) throw new Error('clipStopToShifts needs a finite start');
  const effectiveEnd = (endMs === null || endMs === undefined) ? now : endMs;
  if (!isFinite(effectiveEnd)) throw new Error('clipStopToShifts needs a finite end (or now for an open stop)');
  const segments = [];
  let cursor = startMs;
  let guard = 0;
  while (cursor < effectiveEnd) {
    const sh = shiftForInstant(cursor);
    const win = shiftWindow(sh.shift_date, sh.shift_code);
    const segEnd = Math.min(effectiveEnd, win.end);
    if (segEnd <= cursor) throw new Error('clipStopToShifts made no progress');
    segments.push({
      shift_date: sh.shift_date,
      shift_code: sh.shift_code,
      start_at: cursor,
      end_at: segEnd,
      minutes: (segEnd - cursor) / MINUTE_MS
    });
    cursor = segEnd;
    guard++;
    if (guard > 100000) throw new Error('clipStopToShifts exceeded segment limit');
  }
  return segments;
}

module.exports = {
  MINUTE_MS,
  HOUR_MS,
  DAY_MS,
  IST_OFFSET_MS,
  SHIFT_CODES,
  SHIFT_HOURS,
  parseDateParts,
  assertShiftCode,
  istMidnightMs,
  shiftWindow,
  shiftForInstant,
  istDateString,
  formatIst,
  clipRangeToShift,
  clipStopToShifts
};
