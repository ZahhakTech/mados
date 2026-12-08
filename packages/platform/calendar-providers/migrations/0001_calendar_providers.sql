-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE SCHEMA calendar_providers;
REVOKE ALL ON SCHEMA calendar_providers FROM PUBLIC;

CREATE TABLE calendar_providers.sign_ins (
  ref text PRIMARY KEY CHECK (ref ~ '^cal_[a-z0-9]{24,64}$'),
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  user_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('google', 'google-meet', 'outlook', 'teams', 'icloud', 'zoom')),
  provider_user_id text NOT NULL CHECK (provider_user_id <> ''),
  token_id uuid,
  status text NOT NULL DEFAULT 'live' CHECK (status IN ('pending', 'live', 'revoked')),
  code_sha256 text CHECK (code_sha256 ~ '^[0-9a-f]{64}$'),
  code_until timestamptz,
  tags jsonb NOT NULL DEFAULT '{}'::jsonb,
  checked_at timestamptz,
  watch_due timestamptz,
  refresh_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id),
  CONSTRAINT sign_ins_user FOREIGN KEY (account_id, user_id) REFERENCES public.users (account_id, id),
  CONSTRAINT sign_ins_token FOREIGN KEY (sub_account_id, account_id, token_id) REFERENCES secrets.secrets (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX sign_ins_one_per_account ON calendar_providers.sign_ins (provider, sub_account_id, user_id, provider_user_id) WHERE status <> 'pending';
CREATE UNIQUE INDEX sign_ins_by_code ON calendar_providers.sign_ins (code_sha256) WHERE code_sha256 IS NOT NULL;
CREATE INDEX sign_ins_checked ON calendar_providers.sign_ins (checked_at NULLS FIRST) WHERE status = 'live';
CREATE INDEX sign_ins_watch_due ON calendar_providers.sign_ins (watch_due) WHERE status = 'live' AND watch_due IS NOT NULL;
CREATE INDEX sign_ins_by_person ON calendar_providers.sign_ins (provider, provider_user_id);

CREATE TABLE calendar_providers.watches (
  sign_in text NOT NULL REFERENCES calendar_providers.sign_ins (ref) ON DELETE CASCADE,
  calendar_id text NOT NULL,
  watch_id text NOT NULL UNIQUE,
  resource_id text,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (sign_in, calendar_id)
);

CREATE FUNCTION calendar_providers.sign_in_gone() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF OLD.token_id IS NOT NULL THEN
    DELETE FROM secrets.secrets WHERE account_id = OLD.account_id AND id = OLD.token_id;
  END IF;
  RETURN OLD;
END
$$;
REVOKE ALL ON FUNCTION calendar_providers.sign_in_gone() FROM PUBLIC;
CREATE TRIGGER sign_ins_token_goes_too AFTER DELETE ON calendar_providers.sign_ins FOR EACH ROW EXECUTE FUNCTION calendar_providers.sign_in_gone();

ALTER TABLE calendar_providers.sign_ins ENABLE ROW LEVEL SECURITY;
ALTER TABLE calendar_providers.sign_ins FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON calendar_providers.sign_ins TO mados_migrator USING (true) WITH CHECK (true);
ALTER TABLE calendar_providers.watches ENABLE ROW LEVEL SECURITY;
ALTER TABLE calendar_providers.watches FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON calendar_providers.watches TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON calendar_providers.sign_ins, calendar_providers.watches FROM PUBLIC;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('calendar_providers.*', 'moves', 'An outside calendar''s sign-in and its sealed credential go with the Sub-account, as its connection does; one naming a User who stays with the old Account is dropped with its credential.');
