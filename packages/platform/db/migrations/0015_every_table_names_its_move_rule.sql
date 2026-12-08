-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE tenancy.move_rules DROP CONSTRAINT move_rules_rule_check;
ALTER TABLE tenancy.move_rules ADD CONSTRAINT move_rules_rule_check CHECK (rule IN ('moves', 'stays', 'dropped'));

CREATE OR REPLACE FUNCTION tenancy.move_rule_of(p_schema text, p_table text) RETURNS text
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT nullif(r.rule, 'moves') FROM tenancy.move_rules r
    WHERE r.relation IN (p_schema || '.' || p_table, p_schema || '.*')
    ORDER BY r.relation = p_schema || '.*' LIMIT 1
  $$;

CREATE FUNCTION tenancy.tables_without_move_rule() RETURNS SETOF text
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT n.nspname || '.' || c.relname
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'drizzle')
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'sub_account_id' AND NOT a.attisdropped)
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'account_id' AND NOT a.attisdropped)
      AND n.nspname || '.' || c.relname NOT IN ('public.activity_log', 'public.activity_log_lines', 'tenancy.sub_account_moves', 'tenancy.moving')
      AND NOT EXISTS (SELECT 1 FROM tenancy.move_rules r WHERE r.relation IN (n.nspname || '.' || c.relname, n.nspname || '.*'))
    ORDER BY 1
  $$;
REVOKE ALL ON FUNCTION tenancy.tables_without_move_rule() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.tables_without_move_rule() TO mados_app;

ALTER FUNCTION tenancy.move_accept(uuid, uuid, text, uuid) RENAME TO move_accept_rows;
REVOKE ALL ON FUNCTION tenancy.move_accept_rows(uuid, uuid, text, uuid) FROM PUBLIC, mados_app;

CREATE FUNCTION tenancy.move_accept(p_sub_account_id uuid, p_brand_id uuid, p_action text, p_entry_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(t, ', ' ORDER BY t) INTO v_missing FROM tenancy.tables_without_move_rule() t;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'A Sub-account cannot move yet: no move rule says what happens to the rows of %', v_missing
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN tenancy.move_accept_rows(p_sub_account_id, p_brand_id, p_action, p_entry_id);
END
$$;
REVOKE ALL ON FUNCTION tenancy.move_accept(uuid, uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.move_accept(uuid, uuid, text, uuid) TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.records', 'moves', 'The Sub-account''s Records go with it.'),
  ('public.custom_fields', 'moves', 'The Sub-account''s own custom fields go with it.'),
  ('public.custom_field_index', 'moves', 'The index of the Records that move.'),
  ('public.user_reach', 'moves', 'Its own staff''s reach goes with them; move_accept takes Account staff out first.'),
  ('tenancy.provider_connections', 'moves', 'The Sub-account''s own provider connections (its Channels, its Payment accounts) go with it.'),
  ('tenancy.public_tokens', 'moves', 'Pages the Sub-account gave out keep working under its new Brand.'),
  ('secrets.data_keys', 'moves', 'A Sub-account''s data key moves with it, so its secrets open without being sealed again.'),
  ('secrets.secrets', 'moves', 'The Sub-account''s sealed secrets go with it.'),
  ('secrets.unsealed', 'moves', 'Values a migration stages for sealing, written back in the same run.');
