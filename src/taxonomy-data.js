'use strict';

// Taxonomy v3 - single source of truth for the seed and the offline tablet copy.
// Rules: requires_comment (min 10 chars unless comment_min_length given) and requires_part_number
// on a reason apply to every sub-reason below it; supervisor_only is likewise inherited.
const TAXONOMY_VERSION = 3;

const TAXONOMY_V3 = [
  {
    code: 'machine_breakdown',
    label: 'Machine breakdown',
    subreasons: [
      { code: 'mechanical_fault', label: 'Mechanical fault' },
      { code: 'electrical_fault', label: 'Electrical fault' },
      { code: 'hydraulic_coolant', label: 'Hydraulic/coolant' },
      { code: 'spindle_axis', label: 'Spindle/axis' },
      { code: 'controller_software', label: 'Controller/software', requires_comment: true, comment_min_length: 10 }
    ]
  },
  {
    code: 'tooling',
    label: 'Tooling',
    subreasons: [
      { code: 'scheduled_tool_change', label: 'Scheduled tool change' },
      { code: 'tool_broken', label: 'Tool broken', requires_comment: true, comment_min_length: 10 },
      { code: 'tool_offset_adj', label: 'Tool offset adj' },
      { code: 'waiting_for_tool_room', label: 'Waiting for tool room' }
    ]
  },
  {
    code: 'changeover_setup',
    label: 'Changeover/setup',
    subreasons: [
      { code: 'new_job_setup', label: 'New job setup' },
      { code: 'fixture_change', label: 'Fixture change' },
      { code: 'program_loading_first_piece', label: 'Program loading & first-piece' }
    ]
  },
  {
    code: 'waiting_for_material',
    label: 'Waiting for material',
    requires_part_number: true,
    subreasons: [
      { code: 'raw_material_unavailable', label: 'Raw material unavailable' },
      { code: 'fixtures_gauges', label: 'Fixtures/gauges' },
      { code: 'quality_clearance', label: 'Quality clearance' },
      { code: 'wrong_location', label: 'Wrong location' }
    ]
  },
  {
    code: 'waiting_for_people',
    label: 'Waiting for people',
    subreasons: [
      { code: 'operator_absent', label: 'Operator absent' },
      { code: 'waiting_for_supervisor_maintenance_programmer', label: 'Waiting for supervisor/maintenance/programmer' }
    ]
  },
  {
    code: 'program_drawing',
    label: 'Program/drawing',
    requires_comment: true,
    comment_min_length: 10,
    subreasons: [
      { code: 'drawing_missing_wrong_rev', label: 'Drawing missing/wrong rev' },
      { code: 'program_error', label: 'Program error' },
      { code: 'customer_approval', label: 'Customer approval' }
    ]
  },
  {
    code: 'quality_hold_safety',
    label: 'Quality hold/Safety',
    requires_comment: true,
    comment_min_length: 10,
    subreasons: [
      { code: 'quality_1st_piece_inspector_rework', label: 'Quality: 1st-piece/inspector/rework' },
      { code: 'safety_near_miss_injury_inspection', label: 'Safety: Near miss/injury/inspection' }
    ]
  },
  {
    code: 'breaks',
    label: 'Breaks',
    subreasons: [
      { code: 'tea_meal_break', label: 'Tea/meal break' },
      { code: 'shift_handover', label: 'Shift handover' },
      { code: 'safety_briefing', label: 'Safety briefing' }
    ]
  },
  {
    code: 'planned_maint_no_prod',
    label: 'Planned maint/No prod',
    supervisor_only: true,
    subreasons: [
      { code: 'pm_calibration_cleaning', label: 'PM/Calibration/Cleaning' },
      { code: 'no_order_holiday_trial_run', label: 'No order/Holiday/Trial run' }
    ]
  }
];

module.exports = { TAXONOMY_VERSION, TAXONOMY_V3 };
