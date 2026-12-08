-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE conversation_snippets ADD COLUMN subject text CHECK (subject IS NULL OR length(subject) BETWEEN 1 AND 500);
