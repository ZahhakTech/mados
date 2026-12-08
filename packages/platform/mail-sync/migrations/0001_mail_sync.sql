-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE SCHEMA mail_sync;
REVOKE ALL ON SCHEMA mail_sync FROM PUBLIC;

CREATE TABLE mail_sync.sign_ins (
  ref text PRIMARY KEY CHECK (ref ~ '^cred_ms_[a-z0-9]{24,64}$'),
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('gmail', 'outlook')),
  address text NOT NULL CHECK (address = lower(address) AND address <> ''),
  provider_user_id text NOT NULL,
  refresh_token_id uuid,
  status text NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'revoked', 'released')),
  watch_id text,
  watch_until timestamptz,
  client_state_sha256 text CHECK (client_state_sha256 ~ '^[0-9a-f]{64}$'),
  last_cursor text,
  checked_at timestamptz,
  limited_until timestamptz,
  owed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id),
  CONSTRAINT sign_ins_refresh_token FOREIGN KEY (sub_account_id, account_id, refresh_token_id) REFERENCES secrets.secrets (sub_account_id, account_id, id)
);
CREATE INDEX sign_ins_by_address ON mail_sync.sign_ins (provider, address) WHERE status = 'live';
CREATE UNIQUE INDEX sign_ins_by_watch ON mail_sync.sign_ins (watch_id) WHERE watch_id IS NOT NULL;
CREATE INDEX sign_ins_due ON mail_sync.sign_ins (checked_at NULLS FIRST) WHERE status = 'live';

CREATE TABLE mail_sync.sends (
  sign_in text NOT NULL REFERENCES mail_sync.sign_ins (ref) ON DELETE CASCADE,
  ref text NOT NULL CHECK (ref <> ''),
  match text NOT NULL CHECK (match ~ '^(mid|id):.+'),
  provider_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sign_in, ref)
);
CREATE INDEX sends_by_match ON mail_sync.sends (sign_in, match);

ALTER TABLE mail_sync.sign_ins ENABLE ROW LEVEL SECURITY;
ALTER TABLE mail_sync.sign_ins FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON mail_sync.sign_ins TO mados_migrator USING (true) WITH CHECK (true);
ALTER TABLE mail_sync.sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE mail_sync.sends FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON mail_sync.sends TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON mail_sync.sign_ins, mail_sync.sends FROM PUBLIC;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('mail_sync.*', 'moves', 'A mailbox''s sign-in and its sealed refresh token go with the Sub-account, as its mailbox does.');
