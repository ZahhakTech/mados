-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP FUNCTION outbox_continue_entry(uuid);

DO $migration$
BEGIN
  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.outbox_continue_entry(p_entry uuid, p_calls text[]) RETURNS integer
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    DECLARE
      v_tenant tenancy.tenant := tenancy.current();
      v_reason text;
      v_called text[];
      v_next integer;
    BEGIN
      IF v_tenant.account_id IS NULL THEN
        RAISE EXCEPTION 'an entry is continued inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF p_calls IS NULL OR EXISTS (SELECT 1 FROM unnest(p_calls) c WHERE c IS NULL OR c !~ '^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$') THEN
        RAISE EXCEPTION 'what a job step called is a list of tool names' USING ERRCODE = 'invalid_parameter_value';
      END IF;
      SELECT a.reason INTO v_reason FROM activity_log a
       WHERE a.account_id = v_tenant.account_id AND a.id = p_entry
         AND a.sub_account_id IS NOT DISTINCT FROM v_tenant.sub_account_id
         AND a.principal_kind = v_tenant.principal_kind AND a.principal_id = v_tenant.principal_id
         AND a.on_behalf_of IS NOT DISTINCT FROM v_tenant.on_behalf_of
         AND EXISTS (SELECT 1 FROM activity_log_open o WHERE o.account_id = a.account_id AND o.entry_id = a.id)
         AND NOT EXISTS (SELECT 1 FROM activity_log u WHERE u.account_id = a.account_id AND u.undo_of = a.id)
       FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Activity log entry % is not an open entry of this principal here, or it was undone', p_entry USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF v_reason IS NULL OR v_reason ~ '^Called .+\.$' THEN
        v_called := CASE WHEN v_reason IS NULL THEN ARRAY[]::text[] ELSE string_to_array(substr(v_reason, 8, length(v_reason) - 8), ', ') END;
        SELECT v_called || coalesce(array_agg(c ORDER BY o), ARRAY[]::text[]) INTO v_called
          FROM (SELECT c, min(o) AS o FROM unnest(p_calls) WITH ORDINALITY AS x(c, o) WHERE (c = ANY (v_called)) IS NOT TRUE GROUP BY c) n;
        IF cardinality(v_called) > 0 THEN
          v_reason := 'Called ' || array_to_string(v_called, ', ') || '.';
        END IF;
      END IF;
      UPDATE activity_log a SET reason = v_reason WHERE a.account_id = v_tenant.account_id AND a.id = p_entry;
      SELECT coalesce(max(l.line), 0) INTO v_next FROM activity_log_lines l WHERE l.account_id = v_tenant.account_id AND l.entry_id = p_entry;
      RETURN v_next;
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));
END
$migration$;

REVOKE ALL ON FUNCTION outbox_continue_entry(uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION outbox_continue_entry(uuid, text[]) TO mados_app;
