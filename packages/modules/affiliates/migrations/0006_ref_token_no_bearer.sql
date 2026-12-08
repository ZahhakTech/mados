-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE secrets.plain_columns SET bearer = false WHERE relation = 'public.affiliates' AND column_name = 'ref_token';
