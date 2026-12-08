-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_form_checkouts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  form_id uuid NOT NULL,
  checkout_id uuid NOT NULL,
  contact_id uuid,
  answers jsonb NOT NULL CHECK (jsonb_typeof(answers) = 'object'),
  page_url text,
  source jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(source) = 'object'),
  result jsonb,
  idempotency_key text,
  device_hash text,
  client_hash text,
  total jsonb NOT NULL CHECK (jsonb_typeof(total) = 'object'),
  tax jsonb NOT NULL CHECK (jsonb_typeof(tax) = 'object'),
  paid_at timestamptz,
  order_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, form_id) REFERENCES sites_forms (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX sites_form_checkouts_by_checkout ON sites_form_checkouts (sub_account_id, checkout_id);
CREATE UNIQUE INDEX sites_form_checkouts_once ON sites_form_checkouts (sub_account_id, form_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

ALTER TABLE sites_form_checkouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites_form_checkouts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sites_form_checkouts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sites_form_checkouts TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON sites_form_checkouts TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_form_checkouts', 'moves', 'Answers its forms took that wait for their payment go with it.');

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.sites_form_checkouts', 'idempotency_key', 'The key a visitor''s page sends so a double press is saved once; it opens nothing.');
