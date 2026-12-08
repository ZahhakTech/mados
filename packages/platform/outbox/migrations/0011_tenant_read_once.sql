-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $migration$
BEGIN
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
        WHERE NOT (x.sub_account_id = ANY (v_scope) OR (x.sub_account_id IS NULL AND v_sub IS NULL))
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

  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.activity_entry_writable(p_account uuid, p_sub uuid, p_kind text, p_id text, p_on_behalf_of text) RETURNS boolean
      LANGUAGE plpgsql STABLE PARALLEL SAFE
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    DECLARE
      t tenancy.tenant := tenancy.current();
    BEGIN
      RETURN coalesce(p_account = t.account_id
        AND (p_sub = ANY (t.sub_account_ids) OR (p_sub IS NULL AND t.sub_account_id IS NULL))
        AND p_kind = t.principal_kind
        AND p_id = t.principal_id
        AND p_on_behalf_of IS NOT DISTINCT FROM t.on_behalf_of, false);
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.activity_line_writable(p_account uuid, p_sub uuid) RETURNS boolean
      LANGUAGE plpgsql STABLE PARALLEL SAFE
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    DECLARE
      t tenancy.tenant := tenancy.current();
    BEGIN
      RETURN coalesce(p_account = t.account_id
        AND (p_sub = ANY (t.sub_account_ids) OR (p_sub IS NULL AND t.sub_account_id IS NULL)), false);
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));
END
$migration$;

ALTER POLICY app_in_scope ON activity_log
  WITH CHECK (account_id = tenancy.account_id()
    AND activity_entry_writable(account_id, sub_account_id, principal_kind, principal_id, on_behalf_of));
ALTER POLICY app_in_scope ON activity_log_lines
  WITH CHECK (account_id = tenancy.account_id() AND activity_line_writable(account_id, sub_account_id));
