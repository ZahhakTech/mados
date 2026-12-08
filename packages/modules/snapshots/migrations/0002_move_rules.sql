-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.snapshot_applied', 'dropped', 'What the old Account''s Snapshots placed; the placed objects stay the Sub-account''s own.'),
  ('public.snapshot_job_results', 'dropped', 'Results of the old Account''s Snapshot jobs.');
