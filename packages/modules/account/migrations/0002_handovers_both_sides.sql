-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT k.conrelid::regclass::text AS tab, k.conname
      FROM pg_constraint k
     WHERE k.contype = 'f' AND k.confrelid = 'public.sub_accounts'::regclass
       AND k.conrelid IN ('public.plan_subscriptions'::regclass, 'public.resale_subscriptions'::regclass)
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.tab, c.conname);
  END LOOP;
END
$$;
INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.plan_subscriptions', 'stays', 'A Client plan subscription is the old Account''s sale; it ends with the move and stays in its books.'),
  ('public.resale_subscriptions', 'stays', 'A resold product is the old Account''s sale; it ends with the move and stays in its books.');

CREATE OR REPLACE FUNCTION public.account_handover_status(p_id uuid, p_from_status text, p_to_status text) RETURNS bigint
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_me uuid := tenancy.account_id();
  v_row public.handovers%ROWTYPE;
  v_version bigint;
BEGIN
  SELECT * INTO v_row FROM public.handovers WHERE account_id = v_me AND id = p_id FOR UPDATE;
  IF NOT FOUND OR v_row.status <> p_from_status THEN
    RETURN NULL;
  END IF;
  IF p_to_status IN ('moving', 'accepted') AND v_row.to_account_id <> v_me THEN
    RAISE EXCEPTION 'only the receiving side accepts' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM 1 FROM public.handovers WHERE id = p_id AND account_id IN (v_row.from_account_id, v_row.to_account_id) ORDER BY account_id FOR UPDATE;
  UPDATE public.handovers SET status = p_to_status, version = version + 1
    WHERE id = p_id AND account_id IN (v_row.from_account_id, v_row.to_account_id);
  IF p_to_status = 'accepted' THEN
    UPDATE public.plan_subscriptions SET status = 'ended', cancel_at = coalesce(cancel_at, now()), version = version + 1
      WHERE account_id = v_row.from_account_id AND sub_account_id = v_row.client_id AND status <> 'ended';
    UPDATE public.resale_subscriptions SET status = 'ended', cancel_at = coalesce(cancel_at, now()), version = version + 1
      WHERE account_id = v_row.from_account_id AND sub_account_id = v_row.client_id AND status <> 'ended';
  END IF;
  SELECT version INTO v_version FROM public.handovers WHERE account_id = v_me AND id = p_id;
  RETURN v_version;
END
$$;
