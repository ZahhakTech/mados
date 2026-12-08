-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE payments.refund_looks (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  refund_id uuid NOT NULL,
  first_seen timestamptz NOT NULL,
  next_at timestamptz NOT NULL,
  raised_at timestamptz,
  looks integer NOT NULL DEFAULT 0 CHECK (looks >= 0),
  pending_then interval,
  pending_before interval,
  PRIMARY KEY (sub_account_id, account_id, refund_id)
);
CREATE INDEX refund_looks_due ON payments.refund_looks (next_at);
ALTER TABLE payments.refund_looks ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.refund_looks FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON payments.refund_looks TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_read ON payments.refund_looks FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT ON payments.refund_looks TO mados_app;

CREATE INDEX refunds_pending ON payments.refunds (created_at)
  WHERE status = 'pending' AND provider_key IS NOT NULL AND deleted_at IS NULL;

CREATE FUNCTION payments.raise_refund_looks_due(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v integer;
BEGIN
  DELETE FROM payments.refund_looks l
   WHERE NOT EXISTS (SELECT 1 FROM payments.refunds r
                      WHERE r.sub_account_id = l.sub_account_id AND r.account_id = l.account_id AND r.id = l.refund_id
                        AND r.status = 'pending' AND r.deleted_at IS NULL);
  UPDATE payments.refund_looks l SET next_at = 'infinity'
   WHERE l.first_seen < now() - interval '15 days' AND l.next_at < 'infinity';
  INSERT INTO payments.refund_looks (sub_account_id, account_id, refund_id, first_seen, next_at)
  SELECT r.sub_account_id, r.account_id, r.id, now(), now() + interval '2 minutes'
    FROM payments.refunds r
   WHERE r.status = 'pending' AND r.provider_key IS NOT NULL AND r.deleted_at IS NULL AND r.payment_account_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM payments.refund_looks l
                      WHERE l.sub_account_id = r.sub_account_id AND l.account_id = r.account_id AND l.refund_id = r.id)
   ORDER BY r.created_at LIMIT p_limit
  ON CONFLICT (sub_account_id, account_id, refund_id) DO NOTHING;
  WITH due AS (
    UPDATE payments.refund_looks l
       SET next_at = now() + payments.charge_look_gap(now() - l.first_seen), raised_at = now(), looks = l.looks + 1,
           pending_before = l.pending_then, pending_then = now() - l.first_seen
     WHERE (l.sub_account_id, l.account_id, l.refund_id) IN (
             SELECT d.sub_account_id, d.account_id, d.refund_id FROM payments.refund_looks d WHERE d.next_at <= now() ORDER BY d.next_at LIMIT p_limit)
    RETURNING l.sub_account_id, l.account_id
  )
  INSERT INTO engine.scheduled_event AS s (sub_account_id, account_id, key, type, data, run_at, tool)
  SELECT d.sub_account_id, d.account_id, 'payments.refunds-look', 'payments.refunds-look', '{}'::jsonb, now(), 'payments.refunds.look'
    FROM (SELECT DISTINCT sub_account_id, account_id FROM due) d
    JOIN public.sub_accounts sa ON sa.id = d.sub_account_id AND sa.account_id = d.account_id AND sa.purged_at IS NULL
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
REVOKE ALL ON FUNCTION payments.raise_refund_looks_due(integer) FROM PUBLIC;

INSERT INTO engine.platform_tools (tool, key, why, raises, charges) VALUES
  ('payments.refunds.look', 'payments.refunds-look', 'Looks again at refunds kept pending whose provider never said how they ended: settles them on its word, asks one it never received again under the same key within its key window, and tells staff of one past it.', 'payments.raise_refund_looks_due', true);
