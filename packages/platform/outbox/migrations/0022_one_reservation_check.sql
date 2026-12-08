-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $migration$
BEGIN
  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.outbox_reserved_refusal(p_principal_kind text, p_types text[]) RETURNS text
      LANGUAGE sql STABLE
      SET search_path = pg_catalog, pg_temp
      AS $body$
        SELECT r.event_type
          FROM @schema@.outbox_reserved_events r
         WHERE p_principal_kind IS DISTINCT FROM 'system'
           AND r.event_type = ANY (p_types)
           AND (p_principal_kind = ANY (r.principals)) IS NOT TRUE
         ORDER BY r.event_type
         LIMIT 1
      $body$
  $sql$, '@schema@', quote_ident(current_schema()));
  EXECUTE replace($sql$
    REVOKE ALL ON FUNCTION @schema@.outbox_reserved_refusal(text, text[]) FROM PUBLIC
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
      v_reserved text;
    BEGIN
      IF v_account IS NULL THEN
        RAISE EXCEPTION 'outbox events are appended inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'outbox events come as a JSON array' USING ERRCODE = 'invalid_parameter_value';
      END IF;
      SELECT a.sub_account_id, a.xmin INTO v_entry_sub, v_entry_xmin
        FROM activity_log a WHERE a.account_id = v_account AND a.id = p_activity_id;
      IF NOT FOUND OR (v_entry_sub = ANY (v_scope) OR (v_entry_sub IS NULL AND v_sub IS NULL)) IS NOT TRUE THEN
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
        WHERE (x.sub_account_id = ANY (v_scope) OR (x.sub_account_id IS NULL AND v_sub IS NULL)) IS NOT TRUE
      ) THEN
        RAISE EXCEPTION 'an outbox event names a Sub-account outside this transaction''s scope' USING ERRCODE = 'insufficient_privilege';
      END IF;
      v_reserved := @schema@.outbox_reserved_refusal(v_tenant.principal_kind,
        ARRAY(SELECT x.event_type FROM jsonb_to_recordset(p_events) AS x(event_type text)));
      IF v_reserved IS NOT NULL THEN
        RAISE EXCEPTION 'a % event is appended only by the principal that owns it, not by this transaction', v_reserved USING ERRCODE = 'insufficient_privilege';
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
