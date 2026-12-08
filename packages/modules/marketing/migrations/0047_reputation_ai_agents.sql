-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE reputation_settings
  ADD COLUMN ai_agents jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(ai_agents) = 'array' AND jsonb_array_length(ai_agents) <= 10);
