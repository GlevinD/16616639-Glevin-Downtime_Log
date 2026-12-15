'use strict';

// Regenerates public/js/taxonomy.js (the offline copy of taxonomy v3) from src/taxonomy-data.js.
const fs = require('fs');
const path = require('path');
const { TAXONOMY_VERSION, TAXONOMY_V3 } = require('../src/taxonomy-data');

function normaliseReason(r) {
  return {
    code: r.code,
    label: r.label,
    supervisor_only: !!r.supervisor_only,
    requires_comment: !!r.requires_comment,
    comment_min_length: r.comment_min_length || 10,
    requires_part_number: !!r.requires_part_number,
    subreasons: r.subreasons.map(function (s) {
      return {
        code: s.code,
        label: s.label,
        supervisor_only: !!s.supervisor_only,
        requires_comment: !!s.requires_comment,
        comment_min_length: s.comment_min_length || 10,
        requires_part_number: !!s.requires_part_number
      };
    })
  };
}

const payload = { version: TAXONOMY_VERSION, reasons: TAXONOMY_V3.map(normaliseReason) };
const out = '/* Generated from src/taxonomy-data.js by scripts/export-taxonomy.js. Offline copy for the tablet UI. */\n' +
  'window.CNC_TAXONOMY_V3 = ' + JSON.stringify(payload, null, 2) + ';\n';
const target = path.resolve(__dirname, '..', 'public', 'js', 'taxonomy.js');
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, out, 'utf8');
console.log('Wrote ' + target);
