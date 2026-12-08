-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $migration$
BEGIN
  EXECUTE replace($sql$
    CREATE OR REPLACE FUNCTION @schema@.activity_line_writable(p_account uuid, p_sub uuid) RETURNS boolean
      LANGUAGE plpgsql STABLE PARALLEL SAFE
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    DECLARE
      t tenancy.tenant := tenancy.current();
    BEGIN
      RETURN coalesce(p_account = t.account_id AND (p_sub = ANY (t.sub_account_ids) OR p_sub IS NULL), false);
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.activity_entry_here(p_account uuid, p_entry uuid) RETURNS boolean
      LANGUAGE sql STABLE
      SECURITY DEFINER
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
        SELECT EXISTS (SELECT 1 FROM activity_log e WHERE e.account_id = p_account AND e.id = p_entry AND e.sub_account_id = tenancy.sub_account_id())
      $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.activity_log_lines_account_level_here() RETURNS trigger
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    DECLARE
      t tenancy.tenant := tenancy.current();
    BEGIN
      IF t.sub_account_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM activity_log e WHERE e.account_id = NEW.account_id AND e.id = NEW.entry_id AND e.sub_account_id = t.sub_account_id
      ) THEN
        RAISE EXCEPTION 'a line of no Sub-account is written in a Sub-account only on an entry written there' USING ERRCODE = 'insufficient_privilege';
      END IF;
      RETURN NULL;
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE replace($sql$
    CREATE OR REPLACE FUNCTION @schema@.outbox_append_events(p_activity_id uuid, p_events jsonb) RETURNS integer
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    DECLARE
      v_tenant tenancy.tenant := tenancy.current();
      v_account uuid := v_tenant.account_id;
      v_sub uuid := v_tenant.sub_account_id;
      v_scope uuid[] := v_tenant.sub_account_ids;
      v_entry_sub uuid;
      v_entry_xmin xid;
      v_top xid8;
      v_ahead bigint;
      v_count integer;
    BEGIN
      IF v_account IS NULL THEN
        RAISE EXCEPTION 'outbox events are appended inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'outbox events come as a JSON array' USING ERRCODE = 'invalid_parameter_value';
      END IF;
      SELECT a.sub_account_id, a.xmin INTO v_entry_sub, v_entry_xmin
        FROM activity_log a WHERE a.account_id = v_account AND a.id = p_activity_id;
      IF NOT FOUND OR NOT (v_entry_sub = ANY (v_scope) OR (v_entry_sub IS NULL AND v_sub IS NULL)) THEN
        RAISE EXCEPTION 'Activity log entry % is not in this transaction''s scope', p_activity_id USING ERRCODE = 'insufficient_privilege';
      END IF;
      v_top := pg_current_xact_id_if_assigned();
      v_ahead := (((v_entry_xmin::text::bigint - xid(v_top)::text::bigint) % 4294967296) + 4294967296) % 4294967296;
      IF v_top IS NULL OR v_ahead >= 2147483648
         OR pg_xact_status((v_top::text::numeric + v_ahead)::text::xid8) IS DISTINCT FROM 'in progress' THEN
        RAISE EXCEPTION 'Activity log entry % was not written in this transaction', p_activity_id USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF EXISTS (
        SELECT 1 FROM jsonb_to_recordset(p_events) AS x(sub_account_id uuid)
        WHERE NOT (x.sub_account_id = ANY (v_scope) OR x.sub_account_id IS NULL)
      ) THEN
        RAISE EXCEPTION 'an outbox event names a Sub-account outside this transaction''s scope' USING ERRCODE = 'insufficient_privilege';
      END IF;
      INSERT INTO outbox_events (event_id, account_id, sub_account_id, kind, record_kind, record_id, record_version,
        tombstone, event_type, schema_version, data, activity_id)
      SELECT x.event_id, v_account, x.sub_account_id, x.kind, x.record_kind, x.record_id, x.record_version,
        coalesce(x.tombstone, false), x.event_type, x.schema_version, x.data, p_activity_id
      FROM jsonb_array_elements(p_events) WITH ORDINALITY AS e(doc, n),
        jsonb_to_record(e.doc) AS x(event_id uuid, sub_account_id uuid, kind text, record_kind text, record_id uuid,
          record_version bigint, tombstone boolean, event_type text, schema_version integer, data jsonb)
      ORDER BY e.n;
      GET DIAGNOSTICS v_count = ROW_COUNT;
      RETURN v_count;
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));
END
$migration$;

REVOKE ALL ON FUNCTION activity_entry_here(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION activity_entry_here(uuid, uuid) TO mados_app;
REVOKE ALL ON FUNCTION activity_log_lines_account_level_here() FROM PUBLIC;

CREATE TRIGGER activity_log_lines_account_level_here AFTER INSERT ON activity_log_lines
  FOR EACH ROW WHEN (NEW.sub_account_id IS NULL) EXECUTE FUNCTION activity_log_lines_account_level_here();

ALTER POLICY app_in_scope ON activity_log_lines
  USING (account_id = tenancy.account_id() AND (
    sub_account_id = ANY (tenancy.sub_account_ids())
    OR (sub_account_id IS NULL AND (tenancy.sub_account_id() IS NULL OR activity_entry_here(account_id, entry_id)))));
