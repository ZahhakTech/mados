-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE bulk_jobs
  ADD COLUMN paused_at timestamptz,
  ADD COLUMN send_window jsonb;

ALTER TABLE bulk_job_items
  ADD COLUMN zone text,
  ADD COLUMN not_before timestamptz;
