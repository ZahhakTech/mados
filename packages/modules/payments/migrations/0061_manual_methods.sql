-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.settings ADD COLUMN manual_methods jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(manual_methods) = 'array');
