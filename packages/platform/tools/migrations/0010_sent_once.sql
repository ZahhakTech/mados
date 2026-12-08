-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE tool_sent_once (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  tool text NOT NULL CHECK (tool <> ''),
  object_kind text NOT NULL CHECK (object_kind <> ''),
  object_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose <> ''),
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, tool, object_kind, object_id, purpose),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

ALTER TABLE tool_sent_once ENABLE ROW LEVEL SECURITY;
ALTER TABLE tool_sent_once FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tool_sent_once TO mados_migrator USING (true) WITH CHECK (true);

CREATE FUNCTION public.tool_sent_once_claim(p_tool text, p_object_kind text, p_object_id uuid, p_purpose text) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.principal_kind IS DISTINCT FROM 'system' OR t.sub_account_id IS NULL THEN
    RAISE EXCEPTION 'only the platform''s own job, in a Sub-account, records what it sent' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.tool_sent_once (sub_account_id, account_id, tool, object_kind, object_id, purpose)
  VALUES (t.sub_account_id, t.account_id, p_tool, p_object_kind, p_object_id, p_purpose)
  ON CONFLICT DO NOTHING;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION public.tool_sent_once_claim(text, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tool_sent_once_claim(text, text, uuid, text) TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.tool_sent_once', 'moves', 'What the platform sent about the Sub-account''s objects goes with them, so a moved booking is not confirmed again.');
