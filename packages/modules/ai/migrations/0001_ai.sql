-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE ai_calls (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  feature text NOT NULL CHECK (feature ~ '^[a-z][a-z-]*$'),
  agent_kind text CHECK (agent_kind IN ('live-ai-agent', 'routine')),
  agent_id uuid,
  agent_name text,
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  request_id uuid NOT NULL,
  turn_id text,
  turn_key uuid NOT NULL,
  turn_open boolean NOT NULL DEFAULT false,
  reservation_id uuid,
  kind text NOT NULL CHECK (kind IN ('text', 'image', 'transcribe', 'speech', 'embed')),
  provider text NOT NULL,
  model text NOT NULL,
  region text,
  own_key boolean NOT NULL DEFAULT false,
  cached boolean NOT NULL DEFAULT false,
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  images integer NOT NULL DEFAULT 0 CHECK (images >= 0),
  seconds integer NOT NULL DEFAULT 0 CHECK (seconds >= 0),
  cost_micros bigint,
  cost_currency text,
  account_cost_micros bigint,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (account_id) REFERENCES accounts (id),
  CHECK ((cost_micros IS NULL) = (cost_currency IS NULL))
);
CREATE INDEX ai_calls_by_time ON ai_calls (sub_account_id, at);
CREATE INDEX ai_calls_open_turns ON ai_calls (sub_account_id, turn_id) WHERE turn_open;

CREATE TABLE ai_cache (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  key text NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  reply jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, key),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE ai_own_keys (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  provider text NOT NULL,
  key_secret_id uuid NOT NULL,
  last4 text NOT NULL CHECK (char_length(last4) = 4),
  connected_by text NOT NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  wording_version text NOT NULL,
  status text NOT NULL DEFAULT 'working' CHECK (status IN ('working', 'failing')),
  failure text,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, key_secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_calls', 'ai_cache', 'ai_own_keys'] LOOP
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
GRANT SELECT, INSERT, UPDATE ON ai_calls TO mados_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_cache TO mados_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_own_keys TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.ai_calls', 'stays', 'AI usage was charged at the old Account''s prices: its record stays with that Account, as the Wallet''s ledger does.'),
  ('public.ai_cache', 'dropped', 'Cached answers are only a saving; the new Account starts without them.'),
  ('public.ai_own_keys', 'moves', 'The Sub-account''s own model key is its own, sealed under its data key, which moves with it.');
