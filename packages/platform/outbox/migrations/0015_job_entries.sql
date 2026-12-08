-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE activity_log_open (
  account_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, entry_id),
  FOREIGN KEY (account_id, entry_id) REFERENCES activity_log (account_id, id)
);
ALTER TABLE activity_log_open ENABLE ROW LEVEL SECURITY;
ALTER TABLE activity_log_open FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON activity_log_open TO mados_migrator USING (true) WITH CHECK (true);

DO $migration$
BEGIN
  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.outbox_continue_entry(p_entry uuid) RETURNS integer
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    DECLARE
      v_tenant tenancy.tenant := tenancy.current();
      v_next integer;
    BEGIN
      IF v_tenant.account_id IS NULL THEN
        RAISE EXCEPTION 'an entry is continued inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
      END IF;
      UPDATE activity_log a SET reason = a.reason
       WHERE a.account_id = v_tenant.account_id AND a.id = p_entry
         AND a.sub_account_id IS NOT DISTINCT FROM v_tenant.sub_account_id
         AND a.principal_kind = v_tenant.principal_kind AND a.principal_id = v_tenant.principal_id
         AND a.on_behalf_of IS NOT DISTINCT FROM v_tenant.on_behalf_of
         AND EXISTS (SELECT 1 FROM activity_log_open o WHERE o.account_id = a.account_id AND o.entry_id = a.id)
         AND NOT EXISTS (SELECT 1 FROM activity_log u WHERE u.account_id = a.account_id AND u.undo_of = a.id);
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Activity log entry % is not an open entry of this principal here, or it was undone', p_entry USING ERRCODE = 'insufficient_privilege';
      END IF;
      SELECT coalesce(max(l.line), 0) INTO v_next FROM activity_log_lines l WHERE l.account_id = v_tenant.account_id AND l.entry_id = p_entry;
      RETURN v_next;
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));
END
$migration$;

REVOKE ALL ON FUNCTION outbox_continue_entry(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION outbox_continue_entry(uuid) TO mados_app;
