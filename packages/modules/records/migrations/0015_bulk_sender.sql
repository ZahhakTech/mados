-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE bulk_jobs ADD COLUMN sender_tool text CHECK (sender_tool IS NULL OR btrim(sender_tool) <> '');
