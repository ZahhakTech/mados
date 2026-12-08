-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE payments.charge_looks (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  first_seen timestamptz NOT NULL,
  next_at timestamptz NOT NULL,
  raised_at timestamptz,
  looks integer NOT NULL DEFAULT 0 CHECK (looks >= 0),
  PRIMARY KEY (sub_account_id, account_id, payment_id)
);
CREATE INDEX charge_looks_due ON payments.charge_looks (next_at);
ALTER TABLE payments.charge_looks ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.charge_looks FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON payments.charge_looks TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_read ON payments.charge_looks FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT ON payments.charge_looks TO mados_app;

CREATE INDEX payments_pending ON payments.payments (created_at)
  WHERE status = 'processing' AND provider_key IS NOT NULL AND deleted_at IS NULL;

CREATE FUNCTION payments.charge_look_gap(p_age interval) RETURNS interval
  LANGUAGE sql IMMUTABLE
  AS $$
    SELECT CASE
      WHEN p_age < interval '10 minutes' THEN interval '2 minutes'
      WHEN p_age < interval '1 hour' THEN interval '10 minutes'
      WHEN p_age < interval '6 hours' THEN interval '1 hour'
      WHEN p_age < interval '3 days' THEN interval '3 hours'
      ELSE interval '12 hours'
    END
  $$;
GRANT EXECUTE ON FUNCTION payments.charge_look_gap(interval) TO mados_app;

CREATE FUNCTION payments.raise_charge_looks_due(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v integer;
BEGIN
  DELETE FROM payments.charge_looks l
   WHERE l.first_seen < now() - interval '15 days'
      OR NOT EXISTS (SELECT 1 FROM payments.payments p
                      WHERE p.sub_account_id = l.sub_account_id AND p.account_id = l.account_id AND p.id = l.payment_id
                        AND p.status = 'processing' AND p.deleted_at IS NULL);
  INSERT INTO payments.charge_looks (sub_account_id, account_id, payment_id, first_seen, next_at)
  SELECT p.sub_account_id, p.account_id, p.id, now(), now() + interval '2 minutes'
    FROM payments.payments p
   WHERE p.status = 'processing' AND p.provider_key IS NOT NULL AND p.deleted_at IS NULL AND p.payment_account_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM payments.subscriptions s
                      WHERE p.checkout_id IS NULL AND s.sub_account_id = p.sub_account_id AND s.account_id = p.account_id AND s.id = p.subscription_id AND s.retrying)
   ORDER BY p.created_at LIMIT p_limit
  ON CONFLICT (sub_account_id, account_id, payment_id) DO NOTHING;
  WITH due AS (
    UPDATE payments.charge_looks l
       SET next_at = now() + payments.charge_look_gap(now() - l.first_seen), raised_at = now(), looks = l.looks + 1
     WHERE (l.sub_account_id, l.account_id, l.payment_id) IN (
             SELECT d.sub_account_id, d.account_id, d.payment_id FROM payments.charge_looks d WHERE d.next_at <= now() ORDER BY d.next_at LIMIT p_limit)
    RETURNING l.sub_account_id, l.account_id
  )
  INSERT INTO engine.scheduled_event AS s (sub_account_id, account_id, key, type, data, run_at, tool)
  SELECT d.sub_account_id, d.account_id, 'payments.charges-look', 'payments.charges-look', '{}'::jsonb, now(), 'payments.charges.look'
    FROM (SELECT DISTINCT sub_account_id, account_id FROM due) d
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
REVOKE ALL ON FUNCTION payments.raise_charge_looks_due(integer) FROM PUBLIC;

INSERT INTO engine.platform_tools (tool, key, why, raises) VALUES
  ('payments.charges.look', 'payments.charges-look', 'Looks again at charges kept pending whose provider never said how they ended: settles them on its word, gives up a charge it never received, calls off a bank check never passed.', 'payments.raise_charge_looks_due');
