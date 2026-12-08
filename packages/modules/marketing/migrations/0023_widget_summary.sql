-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE review_widgets
  ADD COLUMN ai_summary boolean NOT NULL DEFAULT false,
  ADD COLUMN summary text CHECK (summary IS NULL OR length(summary) <= 2000),
  ADD COLUMN summary_at timestamptz;
