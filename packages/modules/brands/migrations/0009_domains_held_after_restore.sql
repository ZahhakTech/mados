-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE brand_domains ADD COLUMN held_since timestamptz, ADD COLUMN rechecked_at timestamptz;
CREATE INDEX brand_domains_held ON brand_domains (rechecked_at NULLS FIRST) WHERE held_since IS NOT NULL;

CREATE FUNCTION recovery.brands_hold(p_window_end timestamptz) RETURNS jsonb
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_domains bigint;
BEGIN
  UPDATE public.brand_domains SET status = 'pending', held_since = now(), rechecked_at = NULL, version = version + 1
   WHERE status = 'verified' AND removed_at IS NULL AND created_at < p_window_end;
  GET DIAGNOSTICS v_domains = ROW_COUNT;
  RETURN jsonb_build_object('domains', v_domains);
END
$$;
REVOKE ALL ON FUNCTION recovery.brands_hold(timestamptz) FROM PUBLIC;

INSERT INTO recovery.hold_types (holder, why) VALUES
  ('recovery.brands_hold(timestamptz)', 'A Brand''s domain a lost removal would let serve again waits until its ownership record proves it again (brands.domains.recheck).');

CREATE FUNCTION public.brands_raise_domain_rechecks(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v integer;
BEGIN
  INSERT INTO engine.scheduled_event AS s (sub_account_id, account_id, key, type, data, run_at, tool)
  SELECT NULL, d.account_id, 'brands.domains-recheck', 'brands.domains-recheck', '{}'::jsonb, now(), 'brands.domains.recheck'
    FROM (SELECT DISTINCT h.account_id
            FROM (SELECT account_id FROM public.brand_domains
                   WHERE held_since IS NOT NULL AND status = 'pending' AND removed_at IS NULL AND (rechecked_at IS NULL OR rechecked_at < now() - interval '10 minutes')
                   ORDER BY rechecked_at NULLS FIRST LIMIT p_limit) h) d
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
REVOKE ALL ON FUNCTION public.brands_raise_domain_rechecks(integer) FROM PUBLIC;

INSERT INTO engine.platform_tools (tool, key, why, raises) VALUES
  ('brands.domains.recheck', 'brands.domains-recheck', 'Checks again the Brand domains a restore held, every ten minutes, until their ownership records prove them.', 'public.brands_raise_domain_rechecks');
