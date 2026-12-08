-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ai_calls DROP CONSTRAINT ai_calls_kind_check;
ALTER TABLE ai_calls ADD CONSTRAINT ai_calls_kind_check CHECK (kind IN ('text', 'image', 'transcribe', 'speech', 'embed', 'search'));

CREATE TABLE ai_routines (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  task text NOT NULL CHECK (char_length(task) BETWEEN 1 AND 20000),
  schedule jsonb,
  triggers jsonb NOT NULL DEFAULT '[]',
  sponsor_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  paused_reason text,
  paused_for text CHECK (paused_for IN ('person', 'sponsor', 'grant')),
  hook_id text,
  hook_connection_id uuid,
  hook_secret_id uuid,
  next_run_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  trashed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, hook_secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id)
);
CREATE INDEX ai_routines_by_sponsor ON ai_routines (sub_account_id, sponsor_id);
CREATE UNIQUE INDEX ai_routines_by_hook ON ai_routines (sub_account_id, hook_id) WHERE hook_id IS NOT NULL;

CREATE TABLE ai_routine_runs (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  routine_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  status text NOT NULL CHECK (status IN ('running', 'done', 'refused', 'stopped', 'failed', 'waiting')),
  cause jsonb NOT NULL,
  reason text,
  summary text NOT NULL DEFAULT '',
  tool_calls jsonb NOT NULL DEFAULT '[]',
  cost_micros bigint NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, routine_id) REFERENCES ai_routines (sub_account_id, account_id, id)
);
CREATE INDEX ai_routine_runs_by_routine ON ai_routine_runs (sub_account_id, routine_id, started_at);
CREATE INDEX ai_routine_runs_by_grant ON ai_routine_runs (sub_account_id, grant_id);

CREATE TABLE ai_computer_tasks (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  goal text NOT NULL CHECK (char_length(goal) BETWEEN 1 AND 4000),
  status text NOT NULL CHECK (status IN ('running', 'done', 'stopped', 'timed-out', 'failed')),
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  limit_minutes integer NOT NULL CHECK (limit_minutes BETWEEN 1 AND 60),
  report text NOT NULL DEFAULT '',
  requests jsonb NOT NULL DEFAULT '[]',
  started_by jsonb NOT NULL,
  reservation_id uuid,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_routines', 'ai_routine_runs', 'ai_computer_tasks'] LOOP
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
GRANT SELECT, INSERT, UPDATE ON ai_routines TO mados_app;
GRANT SELECT, INSERT, UPDATE ON ai_routine_runs TO mados_app;
GRANT SELECT, INSERT, UPDATE ON ai_computer_tasks TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.ai_routines', 'moves', 'A Routine is the Sub-account''s own work; its Grant and webhook move with it.'),
  ('public.ai_routine_runs', 'moves', 'A Routine''s run history goes with the Routine.'),
  ('public.ai_computer_tasks', 'moves', 'A computer-use task''s record and request log go with the Sub-account.');

CREATE FUNCTION public.ai_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT permissions.caller_may_tool('routines.triggers.set') THEN
    RAISE EXCEPTION 'only a caller who may set a Routine''s triggers adds this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_add(p_id, p_provider, p_ref, p_secret_id, 'ai');
END
$$;
REVOKE ALL ON FUNCTION public.ai_connection_add(uuid, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ai_connection_add(uuid, text, text, uuid) TO mados_app;

CREATE FUNCTION public.ai_connection_change(p_id uuid, p_secret_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT permissions.caller_may_tool('routines.webhook.rotate') THEN
    RAISE EXCEPTION 'only a caller who may rotate a Routine''s webhook secret changes this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_change(p_id, p_secret_id, 'ai');
END
$$;
REVOKE ALL ON FUNCTION public.ai_connection_change(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ai_connection_change(uuid, uuid) TO mados_app;

INSERT INTO engine.due_tools (tool, why) VALUES
  ('routines.due', 'A Routine''s next scheduled run at its time, or a run its own tools queued.');
