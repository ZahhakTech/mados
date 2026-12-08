-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE SCHEMA secrets;
GRANT USAGE ON SCHEMA secrets TO mados_app;

CREATE FUNCTION secrets.in_scope(p_account_id uuid, p_sub_account_id uuid) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$
    SELECT p_account_id = tenancy.account_id()
       AND (p_sub_account_id = ANY (tenancy.sub_account_ids())
            OR (p_sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
  $$;

CREATE TABLE secrets.data_keys (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  sub_account_id uuid,
  id uuid NOT NULL,
  wraps jsonb NOT NULL CHECK (jsonb_typeof(wraps) = 'object' AND wraps <> '{}'::jsonb),
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz,
  PRIMARY KEY (account_id, id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX data_keys_one_current ON secrets.data_keys (account_id, sub_account_id) NULLS NOT DISTINCT WHERE retired_at IS NULL;

ALTER TABLE secrets.data_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE secrets.data_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON secrets.data_keys TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_read ON secrets.data_keys FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND secrets.in_scope(account_id, sub_account_id));
CREATE POLICY app_add ON secrets.data_keys FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND secrets.in_scope(account_id, sub_account_id));
CREATE POLICY app_retire ON secrets.data_keys FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id() AND secrets.in_scope(account_id, sub_account_id))
  WITH CHECK (account_id = tenancy.account_id() AND secrets.in_scope(account_id, sub_account_id));
CREATE POLICY app_delete ON secrets.data_keys FOR DELETE TO mados_app
  USING (account_id = tenancy.account_id() AND secrets.in_scope(account_id, sub_account_id) AND retired_at IS NOT NULL);
REVOKE ALL ON secrets.data_keys FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON secrets.data_keys TO mados_app;
GRANT UPDATE (retired_at) ON secrets.data_keys TO mados_app;

CREATE TABLE secrets.secrets (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  sub_account_id uuid,
  id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose ~ '^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$' AND length(purpose) <= 64),
  data_key_id uuid NOT NULL,
  sealed bytea NOT NULL CHECK (octet_length(sealed) > 29 AND get_byte(sealed, 0) = 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (account_id, data_key_id) REFERENCES secrets.data_keys (account_id, id),
  FOREIGN KEY (sub_account_id, account_id, data_key_id) REFERENCES secrets.data_keys (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
CREATE INDEX secrets_by_key ON secrets.secrets (account_id, data_key_id);

ALTER TABLE secrets.secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE secrets.secrets FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON secrets.secrets TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_read ON secrets.secrets FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND secrets.in_scope(account_id, sub_account_id));
CREATE POLICY app_add ON secrets.secrets FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND secrets.in_scope(account_id, sub_account_id));
CREATE POLICY app_reseal ON secrets.secrets FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id() AND secrets.in_scope(account_id, sub_account_id))
  WITH CHECK (account_id = tenancy.account_id() AND secrets.in_scope(account_id, sub_account_id));
CREATE POLICY app_delete ON secrets.secrets FOR DELETE TO mados_app
  USING (account_id = tenancy.account_id() AND secrets.in_scope(account_id, sub_account_id));
REVOKE ALL ON secrets.secrets FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON secrets.secrets TO mados_app;
GRANT UPDATE (data_key_id, sealed) ON secrets.secrets TO mados_app;

CREATE TABLE secrets.plain_columns (
  relation text NOT NULL CHECK (relation ~ '^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$'),
  column_name text NOT NULL CHECK (column_name ~ '^[a-z_][a-z0-9_]*$'),
  why text NOT NULL CHECK (btrim(why) <> ''),
  PRIMARY KEY (relation, column_name)
);
ALTER TABLE secrets.plain_columns ENABLE ROW LEVEL SECURITY;
ALTER TABLE secrets.plain_columns FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON secrets.plain_columns TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON secrets.plain_columns FROM PUBLIC;
INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('tenancy.seal_key', 'key', 'The database''s own key for sealing tenant settings; SQL uses it and only the migration role reads it.'),
  ('tenancy.public_tokens', 'token_sha256', 'The SHA-256 of a public page token, never the token.'),
  ('payments.invoices', 'pay_token', 'A public page token: the invoice''s pay page address carries it, and staff share that address.'),
  ('payments.links', 'token', 'A public page token: the payment link''s address carries it, and staff share that address.'),
  ('payments.subscriptions', 'move_token', 'A public page token: the card update page''s address carries it.'),
  ('public.bookings', 'public_token', 'A public page token: a Contact''s self-service booking link carries it.'),
  ('payments.cards', 'provider_token', 'The provider''s id for a saved card, which only our own provider key (never stored here) can charge.'),
  ('public.email_mailboxes', 'credential_ref', 'The mail-sync service''s reference to the credentials it keeps; it holds no credential.');

CREATE TABLE secrets.unsealed (
  relation text NOT NULL CHECK (relation ~ '^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$'),
  column_name text NOT NULL CHECK (column_name ~ '^[a-z_][a-z0-9_]*$'),
  account_id uuid NOT NULL,
  sub_account_id uuid,
  row_id uuid NOT NULL,
  purpose text NOT NULL,
  plaintext text NOT NULL,
  PRIMARY KEY (relation, column_name, account_id, row_id)
);
ALTER TABLE secrets.unsealed ENABLE ROW LEVEL SECURITY;
ALTER TABLE secrets.unsealed FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON secrets.unsealed TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON secrets.unsealed FROM PUBLIC;
