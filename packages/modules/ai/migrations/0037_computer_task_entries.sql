-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE
ALTER TABLE ai_computer_tasks
  ADD COLUMN entry_owed boolean NOT NULL DEFAULT false,
  ADD COLUMN entry_tenant jsonb,
  ADD COLUMN entry_retry_at timestamptz,
  ADD COLUMN operation_id text;
CREATE INDEX ai_computer_tasks_entry_owed ON ai_computer_tasks (started_at) WHERE entry_owed;
CREATE UNIQUE INDEX ai_computer_tasks_operation ON ai_computer_tasks (account_id, operation_id) WHERE operation_id IS NOT NULL;

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('computer-use.tasks.log', 'A computer-use task started with wait whose start''s Activity log entry neither its call nor the runtime could write: logged once, under the id the task fixes.',
   '{computer-use.tasks.start}', '{}');
