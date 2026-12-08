-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE INDEX opportunity_imports_by_entry ON opportunity_imports (account_id, entry_id) WHERE entry_id IS NOT NULL;
