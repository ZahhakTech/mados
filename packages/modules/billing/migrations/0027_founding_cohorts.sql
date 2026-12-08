-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE billing.plans ADD COLUMN founding jsonb NOT NULL DEFAULT '[]'::jsonb;
UPDATE billing.plans p SET founding = jsonb_build_array(jsonb_build_object('throughPlace', o.places, 'priceMicros', p.launch_price_micros))
  FROM billing.launch_offer o
 WHERE o.id = 1 AND o.places > 0 AND p.launch_price_micros IS NOT NULL AND p.launch_price_micros < p.price_micros;

CREATE TABLE billing.founding_offers (
  plan_id text PRIMARY KEY,
  taken int NOT NULL DEFAULT 0 CHECK (taken >= 0)
);
ALTER TABLE billing.founding_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.founding_offers FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.founding_offers TO mados_migrator USING (true) WITH CHECK (true);

CREATE TABLE billing.founding_places (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  plan_id text NOT NULL,
  place int NOT NULL CHECK (place > 0),
  price_micros bigint NOT NULL CHECK (price_micros >= 0),
  taken_at timestamptz NOT NULL,
  paid_at timestamptz,
  left_at timestamptz,
  PRIMARY KEY (account_id, plan_id),
  UNIQUE (plan_id, place)
);
ALTER TABLE billing.founding_places ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.founding_places FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.founding_places TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON billing.founding_places FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL);
GRANT SELECT ON billing.founding_places TO mados_app;
INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('billing.founding_places', NULL, 'Which Accounts took a founding place on which Plan, at what price, and when they left it, so a place is never given twice.');

CREATE TABLE billing.founding_returned (
  plan_id text NOT NULL,
  place int NOT NULL CHECK (place > 0),
  returned_at timestamptz NOT NULL,
  PRIMARY KEY (plan_id, place)
);
ALTER TABLE billing.founding_returned ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.founding_returned FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.founding_returned TO mados_migrator USING (true) WITH CHECK (true);

INSERT INTO billing.founding_places (account_id, plan_id, place, price_micros, taken_at, paid_at)
SELECT l.account_id, a.plan_id, row_number() OVER (PARTITION BY a.plan_id ORDER BY l.place), p.launch_price_micros, l.taken_at,
       (SELECT min(i.paid_at) FROM billing.invoices i
         WHERE i.account_id = l.account_id AND i.plan_id = a.plan_id AND i.status = 'paid' AND i.kind IN ('start', 'renewal', 'proration') AND i.paid_at >= l.taken_at)
  FROM billing.launch_places l
  JOIN billing.accounts a ON a.account_id = l.account_id
  JOIN billing.plans p ON p.id = a.plan_id
 WHERE l.left_at IS NULL AND a.status IN ('trialing', 'active', 'past_due') AND p.launch_price_micros IS NOT NULL;
INSERT INTO billing.founding_offers (plan_id, taken)
SELECT plan_id, count(*) FROM billing.founding_places GROUP BY plan_id;

CREATE FUNCTION billing.founding_price(p_plan_id text, p_place int) RETURNS bigint
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT (c ->> 'priceMicros')::bigint
      FROM billing.plans p, jsonb_array_elements(p.founding) c
     WHERE p.id = p_plan_id AND (c ->> 'throughPlace')::int >= p_place
     ORDER BY (c ->> 'throughPlace')::int
     LIMIT 1
  $$;
REVOKE ALL ON FUNCTION billing.founding_price(text, int) FROM PUBLIC;

CREATE FUNCTION billing.founding_places_of(p_plan_id text) RETURNS int
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT coalesce(max((c ->> 'throughPlace')::int), 0) FROM billing.plans p, jsonb_array_elements(p.founding) c WHERE p.id = p_plan_id
  $$;
REVOKE ALL ON FUNCTION billing.founding_places_of(text) FROM PUBLIC;

CREATE FUNCTION billing.founding_next_place(p_plan_id text) RETURNS int
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT coalesce(
      (SELECT min(r.place) FROM billing.founding_returned r WHERE r.plan_id = p_plan_id AND r.place <= billing.founding_places_of(p_plan_id)),
      (SELECT n FROM (SELECT coalesce((SELECT o.taken FROM billing.founding_offers o WHERE o.plan_id = p_plan_id), 0) + 1 AS n) x
        WHERE n <= billing.founding_places_of(p_plan_id)))
  $$;
REVOKE ALL ON FUNCTION billing.founding_next_place(text) FROM PUBLIC;

CREATE FUNCTION billing.take_founding_place(p_account_id uuid, p_plan_id text) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_places int := billing.founding_places_of(p_plan_id);
  v_place int;
BEGIN
  IF v_places = 0 OR EXISTS (SELECT 1 FROM billing.founding_places WHERE account_id = p_account_id AND plan_id = p_plan_id) THEN
    RETURN;
  END IF;
  INSERT INTO billing.founding_offers (plan_id) VALUES (p_plan_id) ON CONFLICT (plan_id) DO NOTHING;
  PERFORM 1 FROM billing.founding_offers WHERE plan_id = p_plan_id FOR UPDATE;
  DELETE FROM billing.founding_returned r
   WHERE r.plan_id = p_plan_id AND r.place = (SELECT min(x.place) FROM billing.founding_returned x WHERE x.plan_id = p_plan_id AND x.place <= v_places)
  RETURNING r.place INTO v_place;
  IF v_place IS NULL THEN
    UPDATE billing.founding_offers SET taken = taken + 1 WHERE plan_id = p_plan_id AND taken < v_places RETURNING taken INTO v_place;
  END IF;
  IF v_place IS NOT NULL THEN
    INSERT INTO billing.founding_places (account_id, plan_id, place, price_micros, taken_at)
    VALUES (p_account_id, p_plan_id, v_place, billing.founding_price(p_plan_id, v_place), billing.now());
  END IF;
END
$$;
REVOKE ALL ON FUNCTION billing.take_founding_place(uuid, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION billing.take_launch_place(p_account_id uuid, p_plan_id text) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT EXISTS (SELECT 1 FROM billing.founding_places WHERE account_id = p_account_id AND plan_id = p_plan_id AND left_at IS NULL) $$;

CREATE OR REPLACE FUNCTION billing.plan_price(p_account_id uuid, p_plan_id text) RETURNS bigint
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT coalesce(least((SELECT f.price_micros FROM billing.founding_places f WHERE f.account_id = p_account_id AND f.plan_id = p.id AND f.left_at IS NULL), p.price_micros), p.price_micros)
      FROM billing.plans p WHERE p.id = p_plan_id
  $$;

CREATE FUNCTION billing.return_unpaid_places(p_account_id uuid, p_keep_plan text) RETURNS void
  LANGUAGE sql VOLATILE
  SET search_path = pg_catalog, pg_temp
  AS $$
    WITH gone AS (
      DELETE FROM billing.founding_places f
       WHERE f.account_id = p_account_id AND f.left_at IS NULL AND f.paid_at IS NULL AND f.plan_id IS DISTINCT FROM p_keep_plan
         AND NOT EXISTS (SELECT 1 FROM billing.start_charge_attempts a WHERE a.account_id = f.account_id AND a.invoice ->> 'plan_id' = f.plan_id)
      RETURNING f.plan_id, f.place)
    INSERT INTO billing.founding_returned (plan_id, place, returned_at)
    SELECT plan_id, place, billing.now() FROM gone ON CONFLICT (plan_id, place) DO NOTHING
  $$;
REVOKE ALL ON FUNCTION billing.return_unpaid_places(uuid, text) FROM PUBLIC;

CREATE FUNCTION billing.settle_founding_places(p_account_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_running text;
BEGIN
  SELECT a.plan_id INTO v_running FROM billing.accounts a
   WHERE a.account_id = p_account_id AND a.status IN ('trialing', 'active', 'past_due') AND NOT billing.plan_is_free(a.plan_id);
  PERFORM billing.return_unpaid_places(p_account_id, v_running);
  IF v_running IS NULL THEN
    UPDATE billing.founding_places SET left_at = billing.now() WHERE account_id = p_account_id AND left_at IS NULL AND paid_at IS NOT NULL;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION billing.settle_founding_places(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION billing.follow_launch_place() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  PERFORM billing.settle_founding_places(NEW.account_id);
  RETURN NULL;
END
$$;

CREATE FUNCTION billing.trial_takes_place() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  PERFORM billing.take_founding_place(NEW.account_id, NEW.plan_id);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION billing.trial_takes_place() FROM PUBLIC;
CREATE TRIGGER accounts_trial_place AFTER UPDATE OF status ON billing.accounts
  FOR EACH ROW WHEN (NEW.status = 'trialing' AND OLD.status IS DISTINCT FROM 'trialing' AND NEW.plan_id IS NOT NULL)
  EXECUTE FUNCTION billing.trial_takes_place();

CREATE FUNCTION billing.founding_paid() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  UPDATE billing.founding_places SET paid_at = billing.now()
   WHERE account_id = NEW.account_id AND plan_id = NEW.plan_id AND left_at IS NULL AND paid_at IS NULL;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION billing.founding_paid() FROM PUBLIC;
CREATE TRIGGER invoices_founding_paid AFTER INSERT OR UPDATE OF status ON billing.invoices
  FOR EACH ROW WHEN (NEW.status = 'paid' AND NEW.kind IN ('start', 'renewal', 'proration') AND NEW.plan_id IS NOT NULL)
  EXECUTE FUNCTION billing.founding_paid();
