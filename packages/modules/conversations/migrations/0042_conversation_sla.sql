-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE sla_policies
  ADD COLUMN conversation_due_soon_minutes integer CHECK (conversation_due_soon_minutes > 0),
  ADD COLUMN conversation_channel_minutes jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(conversation_channel_minutes) = 'object'),
  ADD COLUMN count_automation boolean NOT NULL DEFAULT false,
  ADD COLUMN count_ai boolean NOT NULL DEFAULT true;
