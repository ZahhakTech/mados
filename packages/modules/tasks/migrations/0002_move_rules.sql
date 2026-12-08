-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.project_folders', 'moves', 'The Sub-account''s Tasks, Projects, folders, templates, statuses and series go with it.'),
  ('public.project_templates', 'moves', 'The Sub-account''s Tasks, Projects, folders, templates, statuses and series go with it.'),
  ('public.projects', 'moves', 'The Sub-account''s Tasks, Projects, folders, templates, statuses and series go with it.'),
  ('public.task_series', 'moves', 'The Sub-account''s Tasks, Projects, folders, templates, statuses and series go with it.'),
  ('public.task_statuses', 'moves', 'The Sub-account''s Tasks, Projects, folders, templates, statuses and series go with it.'),
  ('public.tasks', 'moves', 'The Sub-account''s Tasks, Projects, folders, templates, statuses and series go with it.');
