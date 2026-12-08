-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE channel_accounts SET widget = jsonb_set(widget, '{aiNotice}', 'null'::jsonb)
 WHERE channel = 'live-chat' AND widget ->> 'aiNotice' IN ('You are chatting with an AI assistant. Ask for a person at any time.', 'You are chatting with an AI assistant.');
