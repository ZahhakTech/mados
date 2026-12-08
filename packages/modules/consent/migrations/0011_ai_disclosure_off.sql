-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE consent_settings SET settings = jsonb_set(settings, '{aiDisclosure,value}', '""'::jsonb)
 WHERE settings -> 'aiDisclosure' ->> 'value' = 'You are speaking with an AI assistant calling for {business}.';
