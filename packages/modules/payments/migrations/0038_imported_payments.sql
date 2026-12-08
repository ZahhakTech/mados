-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.payments ADD COLUMN import_key text CHECK (import_key IS NULL OR imported);
CREATE UNIQUE INDEX payments_by_import_key ON payments.payments (sub_account_id, account_id, import_key) WHERE import_key IS NOT NULL AND deleted_at IS NULL;
