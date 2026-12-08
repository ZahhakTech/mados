-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION recovery.reapply_account(p_account uuid) RETURNS jsonb
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  r record;
  v_applied jsonb := '{}'::jsonb;
  v_unapplied jsonb := '{}'::jsonb;
BEGIN
  FOR r IN
    SELECT j.seq, j.id, j.at, j.account_id, j.sub_account_id, j.kind, j.event_type, j.ref, t.applier
      FROM recovery.journal j LEFT JOIN recovery.journal_types t ON t.event_type = j.event_type
     WHERE j.account_id = p_account
     ORDER BY j.seq
  LOOP
    IF r.applier IS NULL THEN
      v_unapplied := v_unapplied || jsonb_build_object(r.event_type, coalesce((v_unapplied->>r.event_type)::int, 0) + 1);
      CONTINUE;
    END IF;
    EXECUTE format('SELECT %s($1)', r.applier::oid::regproc::text)
      USING jsonb_build_object('v', 1, 'seq', r.seq, 'id', r.id, 'at', r.at, 'accountId', r.account_id, 'subAccountId', r.sub_account_id,
                               'kind', r.kind, 'eventType', r.event_type, 'ref', r.ref);
    v_applied := v_applied || jsonb_build_object(r.event_type, coalesce((v_applied->>r.event_type)::int, 0) + 1);
  END LOOP;
  RETURN jsonb_build_object('applied', v_applied, 'unapplied', v_unapplied);
END
$$;
REVOKE ALL ON FUNCTION recovery.reapply_account(uuid) FROM PUBLIC;
