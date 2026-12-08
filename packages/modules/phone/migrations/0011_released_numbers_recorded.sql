-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE phone.objects ADD COLUMN released_at timestamptz;

UPDATE phone.objects SET released_at = now()
 WHERE kind = 'number' AND (data ->> 'status' IS DISTINCT FROM 'active' OR deleted_at IS NOT NULL);

CREATE FUNCTION phone.number_service(p_number uuid, p_in_service boolean) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    t tenancy.tenant := tenancy.current();
    v phone.objects;
    v_cap integer;
    v_held integer;
  BEGIN
    IF t.account_id IS NULL OR NOT (permissions.caller_may('phone', 'manage-settings') OR t.principal_kind = 'provider') THEN
      RAISE EXCEPTION 'only a caller whose Role may manage phone settings releases or restores a number' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT * INTO v FROM phone.objects o
     WHERE o.account_id = t.account_id AND o.id = p_number AND o.kind = 'number' AND o.sub_account_id = ANY (t.sub_account_ids)
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'number % is not in reach', p_number USING ERRCODE = 'no_data_found';
    END IF;
    IF p_in_service THEN
      IF v.released_at IS NULL THEN
        RETURN;
      END IF;
      IF v.bought_from_us THEN
        SELECT c.cap, c.held INTO v_cap, v_held FROM phone.number_cap() c;
        IF v_cap IS NOT NULL AND v_held >= v_cap THEN
          RAISE EXCEPTION 'this Account holds % numbers bought from us, its cap while it is new', v_held USING ERRCODE = 'invalid_parameter_value';
        END IF;
      END IF;
      UPDATE phone.objects o SET released_at = NULL WHERE o.account_id = v.account_id AND o.id = v.id;
    ELSE
      IF v.data ->> 'status' = 'active' AND v.deleted_at IS NULL THEN
        RAISE EXCEPTION 'number % is still in service', p_number USING ERRCODE = 'invalid_parameter_value';
      END IF;
      UPDATE phone.objects o SET released_at = coalesce(o.released_at, now()) WHERE o.account_id = v.account_id AND o.id = v.id;
    END IF;
  END
  $$;
REVOKE ALL ON FUNCTION phone.number_service(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION phone.number_service(uuid, boolean) TO mados_app;

CREATE FUNCTION phone.objects_released_stays_out() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NEW.kind = 'number' AND NEW.released_at IS NOT NULL AND NEW.deleted_at IS NULL AND NEW.data ->> 'status' = 'active' THEN
    RAISE EXCEPTION 'a released number is put back in service only by restoring it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION phone.objects_released_stays_out() FROM PUBLIC;
CREATE TRIGGER objects_released_stays_out BEFORE UPDATE ON phone.objects
  FOR EACH ROW EXECUTE FUNCTION phone.objects_released_stays_out();

CREATE OR REPLACE FUNCTION phone.number_cap() RETURNS TABLE (cap integer, held integer, lifts_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    v_account uuid := tenancy.account_id();
    v_made timestamptz;
  BEGIN
    IF NOT permissions.caller_may('phone', 'manage-settings') THEN
      RAISE EXCEPTION 'only a User whose Role may manage phone settings buys a number' USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('phone.number-cap:' || v_account::text, 0));
    SELECT a.created_at INTO v_made FROM public.accounts a WHERE a.id = v_account;
    IF v_made IS NULL OR v_made + interval '30 days' <= pg_catalog.now() THEN
      RETURN;
    END IF;
    RETURN QUERY
      SELECT 10,
             (SELECT pg_catalog.count(*)::integer FROM phone.objects o
               WHERE o.account_id = v_account AND o.kind = 'number' AND o.bought_from_us AND o.released_at IS NULL),
             v_made + interval '30 days';
  END
  $$;
