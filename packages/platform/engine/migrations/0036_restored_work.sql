-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE engine.restored_work (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('send', 'step', 'due', 'job')),
  row jsonb NOT NULL CHECK (jsonb_typeof(row) = 'object'),
  what text NOT NULL CHECK (btrim(what) <> '' AND length(what) <= 300),
  charges boolean NOT NULL DEFAULT false,
  restored_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
ALTER TABLE engine.restored_work ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.restored_work FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.restored_work TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_read ON engine.restored_work FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[]));
GRANT SELECT ON engine.restored_work TO mados_app;

CREATE FUNCTION engine.restored_insert(p_table regclass, p_row jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_cols text;
BEGIN
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO v_cols
    FROM pg_attribute a
   WHERE a.attrelid = p_table AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' AND p_row ? a.attname;
  IF v_cols IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format('INSERT INTO %s (%s) OVERRIDING SYSTEM VALUE SELECT %s FROM jsonb_populate_record(NULL::%s, $1) ON CONFLICT DO NOTHING', p_table, v_cols, v_cols, p_table)
    USING p_row;
END
$$;
REVOKE ALL ON FUNCTION engine.restored_insert(regclass, jsonb) FROM PUBLIC;

CREATE FUNCTION engine.restored_work_resume(p_ids uuid[]) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  w engine.restored_work%ROWTYPE;
  v_n integer := 0;
BEGIN
  IF t.account_id IS NULL OR NOT permissions.caller_may_tool('restored-work.resume') THEN
    RAISE EXCEPTION 'restored work is resumed by someone who may resume it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  FOR w IN
    SELECT * FROM engine.restored_work r
     WHERE r.account_id = t.account_id AND r.sub_account_id = ANY (t.sub_account_ids) AND (p_ids IS NULL OR r.id = ANY (p_ids))
     FOR UPDATE
  LOOP
    CASE w.kind
      WHEN 'send' THEN
        PERFORM engine.restored_insert('engine.dispatch', w.row
          || jsonb_build_object('state', 0, 'run_at', now(), 'fence', 0, 'lease_until', '-infinity', 'lease_owner', NULL, 'attempts', 0,
                                'send_state', 0, 'send_started_at', NULL, 'claim_quarantine_s', NULL, 'send_quarantine_s', NULL,
                                'last_error', NULL, 'outcome', NULL, 'reservation_id', NULL));
      WHEN 'step' THEN
        PERFORM engine.restored_insert('engine.pending', w.row
          || jsonb_build_object('state', 0, 'run_at', now(), 'vt', NULL, 'fence', 0, 'lease_until', '-infinity', 'lease_owner', NULL,
                                'attempts', 0, 'send_state', 0, 'send_started_at', NULL, 'last_error', NULL));
      WHEN 'due' THEN
        PERFORM engine.restored_insert('engine.scheduled_event', w.row
          || jsonb_build_object('run_at', greatest(now(), (w.row->>'run_at')::timestamptz), 'event_id', NULL, 'attempts', 0));
      WHEN 'job' THEN
        PERFORM engine.restored_insert('engine.jobs', (w.row->'job') || jsonb_build_object('status', 'running', 'claimed_until', NULL, 'updated_at', now()));
        PERFORM engine.restored_insert('engine.job_items', i) FROM jsonb_array_elements(w.row->'items') i;
    END CASE;
    DELETE FROM engine.restored_work r WHERE r.sub_account_id = w.sub_account_id AND r.account_id = w.account_id AND r.id = w.id;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END
$$;
REVOKE ALL ON FUNCTION engine.restored_work_resume(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.restored_work_resume(uuid[]) TO mados_app;

CREATE FUNCTION engine.restored_work_drop(p_ids uuid[]) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_n integer;
BEGIN
  IF t.account_id IS NULL OR NOT permissions.caller_may_tool('restored-work.drop') THEN
    RAISE EXCEPTION 'restored work is dropped by someone who may drop it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  DELETE FROM engine.restored_work r
   WHERE r.account_id = t.account_id AND r.sub_account_id = ANY (t.sub_account_ids) AND (p_ids IS NULL OR r.id = ANY (p_ids));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END
$$;
REVOKE ALL ON FUNCTION engine.restored_work_drop(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.restored_work_drop(uuid[]) TO mados_app;
