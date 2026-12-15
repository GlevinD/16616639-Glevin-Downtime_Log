/* Generated from src/taxonomy-data.js by scripts/export-taxonomy.js. Offline copy for the tablet UI. */
window.CNC_TAXONOMY_V3 = {
  "version": 3,
  "reasons": [
    {
      "code": "machine_breakdown",
      "label": "Machine breakdown",
      "supervisor_only": false,
      "requires_comment": false,
      "comment_min_length": 10,
      "requires_part_number": false,
      "subreasons": [
        {
          "code": "mechanical_fault",
          "label": "Mechanical fault",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "electrical_fault",
          "label": "Electrical fault",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "hydraulic_coolant",
          "label": "Hydraulic/coolant",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "spindle_axis",
          "label": "Spindle/axis",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "controller_software",
          "label": "Controller/software",
          "supervisor_only": false,
          "requires_comment": true,
          "comment_min_length": 10,
          "requires_part_number": false
        }
      ]
    },
    {
      "code": "tooling",
      "label": "Tooling",
      "supervisor_only": false,
      "requires_comment": false,
      "comment_min_length": 10,
      "requires_part_number": false,
      "subreasons": [
        {
          "code": "scheduled_tool_change",
          "label": "Scheduled tool change",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "tool_broken",
          "label": "Tool broken",
          "supervisor_only": false,
          "requires_comment": true,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "tool_offset_adj",
          "label": "Tool offset adj",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "waiting_for_tool_room",
          "label": "Waiting for tool room",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        }
      ]
    },
    {
      "code": "changeover_setup",
      "label": "Changeover/setup",
      "supervisor_only": false,
      "requires_comment": false,
      "comment_min_length": 10,
      "requires_part_number": false,
      "subreasons": [
        {
          "code": "new_job_setup",
          "label": "New job setup",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "fixture_change",
          "label": "Fixture change",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "program_loading_first_piece",
          "label": "Program loading & first-piece",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        }
      ]
    },
    {
      "code": "waiting_for_material",
      "label": "Waiting for material",
      "supervisor_only": false,
      "requires_comment": false,
      "comment_min_length": 10,
      "requires_part_number": true,
      "subreasons": [
        {
          "code": "raw_material_unavailable",
          "label": "Raw material unavailable",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "fixtures_gauges",
          "label": "Fixtures/gauges",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "quality_clearance",
          "label": "Quality clearance",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "wrong_location",
          "label": "Wrong location",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        }
      ]
    },
    {
      "code": "waiting_for_people",
      "label": "Waiting for people",
      "supervisor_only": false,
      "requires_comment": false,
      "comment_min_length": 10,
      "requires_part_number": false,
      "subreasons": [
        {
          "code": "operator_absent",
          "label": "Operator absent",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "waiting_for_supervisor_maintenance_programmer",
          "label": "Waiting for supervisor/maintenance/programmer",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        }
      ]
    },
    {
      "code": "program_drawing",
      "label": "Program/drawing",
      "supervisor_only": false,
      "requires_comment": true,
      "comment_min_length": 10,
      "requires_part_number": false,
      "subreasons": [
        {
          "code": "drawing_missing_wrong_rev",
          "label": "Drawing missing/wrong rev",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "program_error",
          "label": "Program error",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "customer_approval",
          "label": "Customer approval",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        }
      ]
    },
    {
      "code": "quality_hold_safety",
      "label": "Quality hold/Safety",
      "supervisor_only": false,
      "requires_comment": true,
      "comment_min_length": 10,
      "requires_part_number": false,
      "subreasons": [
        {
          "code": "quality_1st_piece_inspector_rework",
          "label": "Quality: 1st-piece/inspector/rework",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "safety_near_miss_injury_inspection",
          "label": "Safety: Near miss/injury/inspection",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        }
      ]
    },
    {
      "code": "breaks",
      "label": "Breaks",
      "supervisor_only": false,
      "requires_comment": false,
      "comment_min_length": 10,
      "requires_part_number": false,
      "subreasons": [
        {
          "code": "tea_meal_break",
          "label": "Tea/meal break",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "shift_handover",
          "label": "Shift handover",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "safety_briefing",
          "label": "Safety briefing",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        }
      ]
    },
    {
      "code": "planned_maint_no_prod",
      "label": "Planned maint/No prod",
      "supervisor_only": true,
      "requires_comment": false,
      "comment_min_length": 10,
      "requires_part_number": false,
      "subreasons": [
        {
          "code": "pm_calibration_cleaning",
          "label": "PM/Calibration/Cleaning",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        },
        {
          "code": "no_order_holiday_trial_run",
          "label": "No order/Holiday/Trial run",
          "supervisor_only": false,
          "requires_comment": false,
          "comment_min_length": 10,
          "requires_part_number": false
        }
      ]
    }
  ]
};
