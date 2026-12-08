-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.products ADD COLUMN import_key text CHECK (import_key IS NULL OR length(import_key) BETWEEN 1 AND 500);
CREATE UNIQUE INDEX products_by_import_key ON payments.products (sub_account_id, account_id, import_key) WHERE import_key IS NOT NULL AND deleted_at IS NULL;
ALTER TABLE payments.prices ADD COLUMN import_key text CHECK (import_key IS NULL OR length(import_key) BETWEEN 1 AND 500);
CREATE INDEX prices_by_import_key ON payments.prices (sub_account_id, account_id, product_id, import_key) WHERE import_key IS NOT NULL;
