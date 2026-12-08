-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE social_grants (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  network text NOT NULL CHECK (network ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  subject text NOT NULL CHECK (btrim(subject) <> ''),
  refs text[] NOT NULL DEFAULT '{}',
  holders integer NOT NULL DEFAULT 0 CHECK (holders >= 0),
  secret_id uuid,
  expires_at timestamptz,
  refresh_expires_at timestamptz,
  app text NOT NULL CHECK (app ~ '^[0-9a-f]{16}$'),
  status text NOT NULL CHECK (status IN ('live', 'revoked')),
  status_reason text,
  lease_owner uuid,
  lease_until timestamptz,
  refreshed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id),
  CHECK (status <> 'live' OR secret_id IS NOT NULL)
);
CREATE UNIQUE INDEX social_grants_id ON social_grants (id);
CREATE INDEX social_grants_subject ON social_grants (sub_account_id, account_id, network, subject) WHERE status = 'live';

CREATE TABLE social_stages (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  network text NOT NULL CHECK (network ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  account_ref text NOT NULL CHECK (btrim(account_ref) <> ''),
  state jsonb NOT NULL DEFAULT '{}',
  sent_as text,
  post_id text,
  status text NOT NULL CHECK (status IN ('committing', 'processing', 'published', 'failed')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  CHECK (status = 'committing' OR sent_as IS NOT NULL)
);
CREATE UNIQUE INDEX social_stages_id ON social_stages (id);
CREATE INDEX social_stages_open ON social_stages (sub_account_id, account_id, network, account_ref) WHERE status = 'processing';

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['social_grants', 'social_stages'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON social_grants, social_stages TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.social_grants', 'moves', 'A sign-in serves the Sub-account''s social accounts, which go with it.'),
  ('public.social_stages', 'moves', 'Posts the networks are still finishing for the Sub-account''s accounts.');
