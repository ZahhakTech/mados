-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.metric_facts', 'moves', 'The Sub-account''s custom Metrics, dashboards, reports, schedules, exports and facts go with it.'),
  ('public.report_dashboard_prefs', 'moves', 'The Sub-account''s custom Metrics, dashboards, reports, schedules, exports and facts go with it.'),
  ('public.report_dashboards', 'moves', 'The Sub-account''s custom Metrics, dashboards, reports, schedules, exports and facts go with it.'),
  ('public.report_exports', 'moves', 'The Sub-account''s custom Metrics, dashboards, reports, schedules, exports and facts go with it.'),
  ('public.report_metrics', 'moves', 'The Sub-account''s custom Metrics, dashboards, reports, schedules, exports and facts go with it.'),
  ('public.report_schedules', 'moves', 'The Sub-account''s custom Metrics, dashboards, reports, schedules, exports and facts go with it.'),
  ('public.reports', 'moves', 'The Sub-account''s custom Metrics, dashboards, reports, schedules, exports and facts go with it.');
