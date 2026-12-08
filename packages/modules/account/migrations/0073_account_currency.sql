-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

-- contract: none a new nullable column, which the release before neither reads nor writes.
ALTER TABLE accounts ADD COLUMN currency text CHECK (currency ~ '^[A-Z]{3}$');
GRANT UPDATE (currency) ON accounts TO mados_app;
