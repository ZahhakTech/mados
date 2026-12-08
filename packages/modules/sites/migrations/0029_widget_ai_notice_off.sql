-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE sites_chat_widgets SET state = jsonb_set(state, '{aiNotice}', 'null'::jsonb)
 WHERE state ->> 'aiNotice' IN ('You are chatting with an AI assistant. Ask for a person at any time.', 'You are chatting with an AI assistant.');
