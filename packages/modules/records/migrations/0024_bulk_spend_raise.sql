-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE bulk_jobs
  ADD COLUMN spend_raise jsonb;

ALTER TABLE bulk_job_items
  ADD COLUMN grant_micros bigint;

CREATE INDEX bulk_jobs_spend_raise ON bulk_jobs (created_at) WHERE spend_raise IS NOT NULL;
