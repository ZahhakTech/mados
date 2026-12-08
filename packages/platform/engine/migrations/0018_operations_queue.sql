-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE engine.send_issue (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('unknown-outcome', 'failed-send')),
  message_id uuid NOT NULL,
  module text NOT NULL,
  channel text NOT NULL,
  purpose text NOT NULL,
  enrollment_id uuid,
  step_id text,
  provider_ref text,
  provider_status text,
  since timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, kind, message_id)
);
CREATE INDEX send_issue_by_account ON engine.send_issue (account_id, since DESC);
ALTER TABLE engine.send_issue ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.send_issue FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.send_issue TO mados_migrator USING (true) WITH CHECK (true);

ALTER TABLE engine.dispatch ADD COLUMN source jsonb;

CREATE FUNCTION engine.dispatch_step_note(p_message uuid, p_enrollment uuid, p_step_id text) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'workflow' THEN
    RETURN;
  END IF;
  UPDATE engine.dispatch x SET source = jsonb_build_object('enrollmentId', p_enrollment, 'stepId', left(p_step_id, 200))
   WHERE x.sub_account_id = t.sub_account_id AND x.account_id = t.account_id AND x.id = p_message AND x.source IS NULL;
  UPDATE engine.send_issue s SET enrollment_id = p_enrollment, step_id = left(p_step_id, 200)
   WHERE s.sub_account_id = t.sub_account_id AND s.account_id = t.account_id AND s.message_id = p_message AND s.step_id IS NULL;
END
$$;
REVOKE ALL ON FUNCTION engine.dispatch_step_note(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.dispatch_step_note(uuid, uuid, text) TO mados_app;
