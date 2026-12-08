-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE billing.activity DROP CONSTRAINT activity_sub_account_id_account_id_fkey;

CREATE INDEX accounts_ended ON billing.accounts (account_id) WHERE status = 'ended';

CREATE SEQUENCE billing.invoice_prefix;
GRANT USAGE ON SEQUENCE billing.invoice_prefix TO mados_app;
ALTER TABLE billing.accounts ADD COLUMN invoice_prefix text
  DEFAULT lpad(upper(to_hex(nextval('billing.invoice_prefix'))), 6, '0');
UPDATE billing.accounts SET invoice_prefix = DEFAULT WHERE invoice_prefix IS NULL;
ALTER TABLE billing.accounts ALTER COLUMN invoice_prefix SET NOT NULL;
ALTER TABLE billing.accounts ADD CONSTRAINT accounts_invoice_prefix UNIQUE (invoice_prefix);
