-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ai_agent_work DROP CONSTRAINT ai_agent_work_kind_check;
ALTER TABLE ai_agent_work ADD CONSTRAINT ai_agent_work_kind_check CHECK (kind IN ('reply', 'follow-up', 'rest', 'outbound'));
ALTER TABLE ai_agent_work ADD COLUMN agent_id uuid;
ALTER TABLE ai_agent_work ADD COLUMN channel_account_id uuid;
ALTER TABLE ai_agent_work ADD COLUMN purpose text;
ALTER TABLE ai_agent_work ADD CONSTRAINT ai_agent_work_outbound CHECK (kind <> 'outbound' OR (agent_id IS NOT NULL AND channel_account_id IS NOT NULL AND contact_id IS NOT NULL));
