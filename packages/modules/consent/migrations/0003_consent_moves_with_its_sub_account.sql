-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE sending_businesses ADD COLUMN sub_account_id uuid NOT NULL GENERATED ALWAYS AS (home_sub_account_id) STORED;
ALTER TABLE sending_businesses ADD CONSTRAINT sending_businesses_sub_account_key UNIQUE (sub_account_id, account_id, id);
ALTER TABLE sending_businesses ADD CONSTRAINT sending_businesses_sub_account_fkey
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id);

ALTER TABLE consent_entries ADD COLUMN sub_account_id uuid NOT NULL GENERATED ALWAYS AS (sending_business_id) STORED;
ALTER TABLE consent_entries ADD CONSTRAINT consent_entries_sub_account_key UNIQUE (sub_account_id, account_id, id);

ALTER TABLE consent_confirmations ADD COLUMN sub_account_id uuid NOT NULL GENERATED ALWAYS AS (sending_business_id) STORED;
ALTER TABLE consent_confirmations ADD CONSTRAINT consent_confirmations_sub_account_key UNIQUE (sub_account_id, account_id, entry_id);

ALTER TABLE consent_registry_uploads ADD COLUMN sub_account_id uuid NOT NULL GENERATED ALWAYS AS (sending_business_id) STORED;
ALTER TABLE consent_registry_uploads ADD CONSTRAINT consent_registry_uploads_sub_account_key UNIQUE (sub_account_id, account_id, id);

ALTER TABLE consent_registry_numbers ADD COLUMN sub_account_id uuid NOT NULL GENERATED ALWAYS AS (sending_business_id) STORED;
ALTER TABLE consent_registry_numbers ADD CONSTRAINT consent_registry_numbers_sub_account_key UNIQUE (sub_account_id, account_id, upload_id, phone);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'tenancy.move_rules'::regclass AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%''moves''%') THEN
    INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
      ('public.sending_businesses', 'moves', 'The Sub-account''s own Sending business, with its legal details and affiliates.'),
      ('public.sending_business_uses', 'moves', 'Which Sending business the Sub-account sends under; a share across the Accounts refuses the move until it is undone.'),
      ('public.consent_entries', 'moves', 'The ledger of the Sub-account''s own Sending business: every consent and opt-out goes with it.'),
      ('public.consent_confirmations', 'moves', 'The person''s answers to that Sending business''s double opt-in requests.'),
      ('public.consent_registry_uploads', 'moves', 'Registry data uploaded for that Sending business.'),
      ('public.consent_registry_numbers', 'moves', 'The numbers those registry uploads list.'),
      ('public.consent_settings', 'moves', 'The Sub-account''s consent defaults; the Account''s own row has no Sub-account and stays.');
  END IF;
END
$$;
