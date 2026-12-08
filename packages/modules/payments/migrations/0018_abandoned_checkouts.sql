-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION payments.abandon_after() RETURNS interval
  LANGUAGE sql IMMUTABLE
  AS $$ SELECT interval '1 hour' $$;
GRANT EXECUTE ON FUNCTION payments.abandon_after() TO mados_app;

CREATE INDEX checkouts_open_by_age ON payments.checkouts (created_at)
  WHERE status = 'open' AND deleted_at IS NULL AND (email IS NOT NULL OR phone IS NOT NULL);

CREATE FUNCTION payments.raise_abandoned_due(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v integer;
BEGIN
  INSERT INTO engine.scheduled_event AS s (sub_account_id, account_id, key, type, data, run_at, tool)
  SELECT d.sub_account_id, d.account_id, 'payments.checkouts-abandon', 'payments.checkouts-abandon', '{}'::jsonb, now(), 'payments.checkouts.abandon'
    FROM (SELECT DISTINCT c.sub_account_id, c.account_id
            FROM (SELECT sub_account_id, account_id FROM payments.checkouts
                   WHERE status = 'open' AND deleted_at IS NULL AND (email IS NOT NULL OR phone IS NOT NULL)
                     AND created_at < now() - payments.abandon_after()
                   ORDER BY created_at LIMIT p_limit) c) d
    JOIN public.sub_accounts sa ON sa.id = d.sub_account_id AND sa.account_id = d.account_id AND sa.deleted_at IS NULL
    JOIN public.accounts a ON a.id = d.account_id AND a.closed_at IS NULL
  ON CONFLICT (sub_account_id, account_id, key) DO UPDATE
    SET type = excluded.type, record_kind = NULL, record_id = NULL, data = excluded.data, tool = excluded.tool, run_at = excluded.run_at,
        event_id = CASE WHEN s.tool IS NOT DISTINCT FROM excluded.tool AND s.type = excluded.type THEN s.event_id END,
        attempts = CASE WHEN s.tool IS NOT DISTINCT FROM excluded.tool AND s.type = excluded.type THEN s.attempts ELSE 0 END
    WHERE s.tool IS DISTINCT FROM excluded.tool OR s.type IS DISTINCT FROM excluded.type OR (s.event_id IS NULL AND s.run_at > excluded.run_at);
  GET DIAGNOSTICS v = ROW_COUNT;
  RETURN v;
END
$$;
REVOKE ALL ON FUNCTION payments.raise_abandoned_due(integer) FROM PUBLIC;

INSERT INTO engine.platform_tools (tool, key, why, raises) VALUES
  ('payments.checkouts.abandon', 'payments.checkouts-abandon', 'Marks checkouts left unpaid past their quiet period abandoned, once each, by the database''s clock.', 'payments.raise_abandoned_due');
