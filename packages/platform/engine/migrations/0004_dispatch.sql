-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE engine.dispatch (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  module text NOT NULL CHECK (module ~ '^[a-z][a-z0-9-]*$'),
  channel text NOT NULL CHECK (btrim(channel) <> ''),
  purpose text NOT NULL CHECK (btrim(purpose) <> ''),
  reservation_id uuid,
  state smallint NOT NULL DEFAULT 0 CHECK (state IN (0, 1)),
  run_at timestamptz NOT NULL DEFAULT now(),
  fence bigint NOT NULL DEFAULT 0,
  lease_until timestamptz NOT NULL DEFAULT '-infinity',
  lease_owner text,
  attempts integer NOT NULL DEFAULT 0,
  send_state smallint NOT NULL DEFAULT 0 CHECK (send_state IN (0, 1)),
  send_started_at timestamptz,
  claim_quarantine_s double precision,
  send_quarantine_s double precision,
  last_error jsonb,
  outcome jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
CREATE INDEX dispatch_due ON engine.dispatch (run_at) WHERE state = 0;

ALTER TABLE engine.dispatch ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.dispatch FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.dispatch TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_read ON engine.dispatch FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT ON engine.dispatch TO mados_app;

CREATE FUNCTION engine.dispatch_enqueue(p_id uuid, p_module text, p_channel text, p_purpose text, p_after double precision, p_reservation uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_sub uuid := tenancy.sub_account_id();
  v_account uuid := tenancy.account_id();
BEGIN
  IF v_account IS NULL OR v_sub IS NULL THEN
    RAISE EXCEPTION 'a send is queued in a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO engine.dispatch (sub_account_id, account_id, id, module, channel, purpose, run_at, reservation_id)
  VALUES (v_sub, v_account, p_id, p_module, p_channel, p_purpose, now() + make_interval(secs => greatest(coalesce(p_after, 0), 0)), p_reservation)
  ON CONFLICT DO NOTHING;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION engine.dispatch_enqueue(uuid, text, text, text, double precision, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.dispatch_enqueue(uuid, text, text, text, double precision, uuid) TO mados_app;

CREATE FUNCTION engine.dispatch_done(p_id uuid, p_fence bigint, p_unknown boolean)
  RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
BEGIN
  IF tenancy.principal_kind() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'only the dispatcher settles a send' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_unknown THEN
    UPDATE engine.dispatch SET state = 1, fence = fence + 1, lease_until = '-infinity', lease_owner = NULL
     WHERE account_id = tenancy.account_id() AND sub_account_id = tenancy.sub_account_id() AND id = p_id AND fence = p_fence AND state = 0;
  ELSE
    DELETE FROM engine.dispatch
     WHERE account_id = tenancy.account_id() AND sub_account_id = tenancy.sub_account_id() AND id = p_id AND fence = p_fence AND state = 0;
  END IF;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION engine.dispatch_done(uuid, bigint, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.dispatch_done(uuid, bigint, boolean) TO mados_app;
