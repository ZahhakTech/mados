-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE resale_prices ADD COLUMN title text CHECK (title IS NULL OR length(title) BETWEEN 1 AND 200);

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('reselling.subscriptions.end', 'A cancelled resold product''s subscription ends at the end of the period it paid for.', '{reselling.cancel}');
