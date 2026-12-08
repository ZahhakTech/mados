-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE phone.objects ADD COLUMN bought_from_us boolean NOT NULL DEFAULT false;

UPDATE phone.objects SET bought_from_us = true WHERE kind = 'number' AND data ->> 'source' = 'bought';

CREATE FUNCTION phone.objects_bought_from_us() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  NEW.bought_from_us := NEW.kind = 'number' AND NEW.data ->> 'source' = 'bought';
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION phone.objects_bought_from_us() FROM PUBLIC;
CREATE TRIGGER objects_bought_from_us BEFORE INSERT ON phone.objects
  FOR EACH ROW EXECUTE FUNCTION phone.objects_bought_from_us();

REVOKE INSERT, UPDATE ON phone.objects FROM mados_app;
GRANT INSERT (account_id, id, sub_account_id, kind, key, data, version, created_at, deleted_at),
      UPDATE (account_id, id, sub_account_id, kind, key, data, version, created_at, deleted_at)
  ON phone.objects TO mados_app;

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
               WHERE o.account_id = v_account AND o.kind = 'number' AND o.bought_from_us
                 AND o.deleted_at IS NULL AND o.data ->> 'status' = 'active'),
             v_made + interval '30 days';
  END
  $$;
