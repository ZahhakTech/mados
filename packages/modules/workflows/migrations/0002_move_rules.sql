-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.workflows', 'moves', 'The Sub-account''s own workflows go with it.'),
  ('public.workflow_versions', 'moves', 'The versions of the workflows that move.'),
  ('public.workflow_folders', 'moves', 'The Sub-account''s own folders.'),
  ('public.workflow_enrollments', 'moves', 'Enrollments in the Sub-account''s workflows.'),
  ('public.workflow_test_runs', 'moves', 'Test runs of the Sub-account''s workflows.'),
  ('public.workflow_send_windows', 'moves', 'The Sub-account''s own send windows and caps.'),
  ('public.workflow_app_steps', 'moves', 'The Sub-account''s own App steps.'),
  ('public.workflow_approval_requests', 'moves', 'Approval steps waiting on the Sub-account''s own staff.'),
  ('public.workflow_credentials', 'moves', 'The Sub-account''s own webhook credentials; their sealed secrets move with them.');
