'use strict';

// Server-side validation for tag input against the versioned taxonomy, plus small structural checks.
const { httpError } = require('./errors');
const { TAXONOMY_VERSION } = require('./taxonomy-data');

const MAX_CODE_LENGTH = 80;
const MAX_COMMENT_LENGTH = 500;
const MAX_PART_NUMBER_LENGTH = 32;
const PART_NUMBER_RE = /^PN-\d{5}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Loads one taxonomy version for a plant from the DB; returns null when the version is unknown.
function loadTaxonomy(db, plantId, version) {
  const reasonRows = db.prepare(
    'SELECT code, label, supervisor_only, requires_comment, comment_min_length, requires_part_number, sort_order ' +
    'FROM taxonomy_reasons WHERE plant_id = ? AND version = ? ORDER BY sort_order, code'
  ).all(plantId, version);
  if (reasonRows.length === 0) return null;
  const subRows = db.prepare(
    'SELECT reason_code, code, label, supervisor_only, requires_comment, comment_min_length, requires_part_number, sort_order ' +
    'FROM taxonomy_subreasons WHERE plant_id = ? AND version = ? ORDER BY reason_code, sort_order, code'
  ).all(plantId, version);

  const reasons = [];
  const byCode = {};
  reasonRows.forEach(function (r) {
    const reason = {
      code: r.code,
      label: r.label,
      supervisor_only: !!r.supervisor_only,
      requires_comment: !!r.requires_comment,
      comment_min_length: r.comment_min_length || 10,
      requires_part_number: !!r.requires_part_number,
      sort_order: r.sort_order,
      subreasons: []
    };
    reasons.push(reason);
    byCode[r.code] = reason;
  });
  subRows.forEach(function (s) {
    const parent = byCode[s.reason_code];
    if (!parent) return;
    parent.subreasons.push({
      code: s.code,
      label: s.label,
      supervisor_only: !!s.supervisor_only,
      requires_comment: !!s.requires_comment,
      comment_min_length: s.comment_min_length || 10,
      requires_part_number: !!s.requires_part_number,
      sort_order: s.sort_order
    });
  });
  return { version: version, reasons: reasons };
}

function cleanText(value, field, maxLength) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw httpError(400, field + ' must be a string');
  const trimmed = value.trim();
  if (trimmed.length > maxLength) throw httpError(400, field + ' must be at most ' + maxLength + ' characters');
  return trimmed;
}

function cleanCode(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw httpError(400, field + ' is required');
  const trimmed = value.trim();
  if (trimmed.length > MAX_CODE_LENGTH) throw httpError(400, field + ' must be at most ' + MAX_CODE_LENGTH + ' characters');
  return trimmed;
}

// Validates and normalizes one tag payload. Returns
// { reason_code, subreason_code, comment, part_number, taxonomy_version, needs_mapping }.
function validateTagFields(db, plantId, input, user) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw httpError(400, 'Tag data must be an object');

  const reasonCode = cleanCode(input.reason_code, 'reason_code');
  const subreasonCode = cleanCode(input.subreason_code, 'subreason_code');

  let version = input.taxonomy_version;
  if (version === undefined || version === null) version = TAXONOMY_VERSION;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version > 1000000) {
    throw httpError(400, 'taxonomy_version must be a positive integer');
  }

  const comment = cleanText(input.comment, 'comment', MAX_COMMENT_LENGTH);
  let partNumber = cleanText(input.part_number, 'part_number', MAX_PART_NUMBER_LENGTH);
  if (partNumber === '') partNumber = null;

  // Format is checked whenever a part number is supplied, regardless of the sub-reason.
  if (partNumber !== null && !PART_NUMBER_RE.test(partNumber)) {
    throw httpError(400, 'part_number must match PN-12345 (PN- followed by 5 digits)');
  }

  const taxonomy = loadTaxonomy(db, plantId, version);

  // Unknown taxonomy version (e.g. v4 from a newer tablet): accept and flag for mapping.
  if (!taxonomy) {
    return {
      reason_code: reasonCode,
      subreason_code: subreasonCode,
      comment: comment,
      part_number: partNumber,
      taxonomy_version: version,
      needs_mapping: 1
    };
  }

  let reason = null;
  for (let i = 0; i < taxonomy.reasons.length; i++) {
    if (taxonomy.reasons[i].code === reasonCode) { reason = taxonomy.reasons[i]; break; }
  }
  if (!reason) {
    throw httpError(400, 'Unknown reason_code "' + reasonCode + '" for taxonomy v' + version);
  }
  let sub = null;
  for (let j = 0; j < reason.subreasons.length; j++) {
    if (reason.subreasons[j].code === subreasonCode) { sub = reason.subreasons[j]; break; }
  }
  if (!sub) {
    throw httpError(400, 'Unknown subreason_code "' + subreasonCode + '" for reason "' + reasonCode + '" in taxonomy v' + version);
  }

  const supervisorOnly = reason.supervisor_only || sub.supervisor_only;
  if (supervisorOnly && (!user || user.role !== 'supervisor')) {
    throw httpError(403, 'Reason "' + reason.label + '" is supervisor-only');
  }

  const requiresComment = reason.requires_comment || sub.requires_comment;
  let minLength = 0;
  if (reason.requires_comment) minLength = Math.max(minLength, reason.comment_min_length || 10);
  if (sub.requires_comment) minLength = Math.max(minLength, sub.comment_min_length || 10);
  if (requiresComment && comment.length < minLength) {
    throw httpError(400, 'Comment of at least ' + minLength + ' characters is required for "' + sub.label + '"');
  }

  const requiresPart = reason.requires_part_number || sub.requires_part_number;
  if (requiresPart && partNumber === null) {
    throw httpError(400, 'part_number is required for "' + reason.label + '" and must match PN-12345 (PN- followed by 5 digits)');
  }

  return {
    reason_code: reason.code,
    subreason_code: sub.code,
    comment: comment,
    part_number: partNumber,
    taxonomy_version: version,
    needs_mapping: 0
  };
}

// Structural validation of an incoming tag event (shared by POST /tags and POST /sync items).
function validateTagEventEnvelope(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw httpError(400, 'Tag event must be an object');
  if (typeof input.event_uuid !== 'string' || !UUID_RE.test(input.event_uuid.trim())) {
    throw httpError(400, 'event_uuid is required and must be a UUID');
  }
  if (typeof input.stop_id !== 'string' || !input.stop_id.trim()) throw httpError(400, 'stop_id is required');
  const stopId = input.stop_id.trim();
  if (stopId.length > 40) throw httpError(400, 'stop_id is too long');

  let tabletId = null;
  if (input.tablet_id !== undefined && input.tablet_id !== null && input.tablet_id !== '') {
    if (typeof input.tablet_id !== 'string') throw httpError(400, 'tablet_id must be a string');
    tabletId = input.tablet_id.trim();
  }

  let createdAt = null;
  if (input.created_at !== undefined && input.created_at !== null) {
    if (typeof input.created_at !== 'number' || !isFinite(input.created_at) || !Number.isInteger(input.created_at) || input.created_at <= 0) {
      throw httpError(400, 'created_at must be epoch milliseconds');
    }
    if (input.created_at > Date.now() + 5 * 60 * 1000) {
      throw httpError(400, 'created_at cannot be in the future');
    }
    createdAt = input.created_at;
  }

  return {
    event_uuid: input.event_uuid.trim().toLowerCase(),
    stop_id: stopId,
    tablet_id: tabletId,
    created_at: createdAt
  };
}

module.exports = {
  UUID_RE,
  PART_NUMBER_RE,
  MAX_COMMENT_LENGTH,
  loadTaxonomy,
  validateTagFields,
  validateTagEventEnvelope
};
