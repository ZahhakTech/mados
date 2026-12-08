-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE payments.card_links (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  payment_account_id uuid NOT NULL,
  provider_setup_id text NOT NULL,
  token text NOT NULL,
  agreement_text text NOT NULL CHECK (btrim(agreement_text) <> ''),
  agreed_at timestamptz,
  card_id uuid,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, token),
  UNIQUE (sub_account_id, account_id, payment_account_id, provider_setup_id)
);

ALTER TABLE payments.card_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.card_links FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON payments.card_links TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON payments.card_links TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON payments.card_links TO mados_app;

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('payments.card_links', 'token', 'A public page token: the card page''s address carries it, and it is sent to the Contact.');
