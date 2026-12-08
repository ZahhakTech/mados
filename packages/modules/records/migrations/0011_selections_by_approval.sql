-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DELETE FROM bulk_selections;
DROP INDEX bulk_selections_asked;
ALTER TABLE bulk_selections ADD COLUMN approval_id uuid NOT NULL;
CREATE UNIQUE INDEX bulk_selections_by_approval ON bulk_selections (sub_account_id, account_id, approval_id);
