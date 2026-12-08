-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE snapshot_purchases ADD COLUMN bought_by uuid DEFAULT (
  CASE WHEN (tenancy.current()).principal_kind = 'user' AND (tenancy.current()).on_behalf_of IS NULL
         AND (tenancy.current()).principal_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       THEN (tenancy.current()).principal_id::uuid END);
REVOKE INSERT, UPDATE ON snapshot_purchases FROM mados_app;
GRANT INSERT (account_id, created_at, id, link_token, payment_id, row_version, seller_account_id, snapshot_id, status),
      UPDATE (account_id, created_at, id, link_token, payment_id, row_version, seller_account_id, snapshot_id, status)
  ON snapshot_purchases TO mados_app;

CREATE OR REPLACE FUNCTION public.snapshot_shared_by_token(p_token text)
  RETURNS jsonb
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_kind text := tenancy.principal_kind();
  v_buyer uuid := tenancy.account_id();
  v_out jsonb;
  v_open boolean;
BEGIN
  IF v_buyer IS NULL OR v_kind IN ('provider', 'visitor') THEN
    RAISE EXCEPTION 'a share link is opened inside a tenant transaction, by a person, an agent or the platform''s purchase job' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT jsonb_build_object(
      'linkId', l.id, 'accountId', l.account_id, 'accountName', a.name, 'snapshotName', s.name,
      'version', v.version, 'expiresAt', l.expires_at, 'protected', l.protected OR s.protected, 'price', l.price, 'status', l.status,
      'gone', s.deleted_at IS NOT NULL OR v.deleted_at IS NOT NULL,
      'items', v.items, 'bindings', v.bindings, 'counts', v.counts, 'content', v.content),
      CASE WHEN l.price IS NULL
        THEN v_kind <> 'system' AND l.status = 'active' AND (l.expires_at IS NULL OR l.expires_at > now())
        ELSE EXISTS (
          SELECT 1 FROM payments.account_sales x
           WHERE x.account_id = l.account_id AND x.counterparty_account_id = v_buyer AND x.direction = 'sold'
             AND x.status = 'paid' AND starts_with(x.reference, 'snapshot:' || l.token || ':'))
      END
    INTO v_out, v_open
    FROM public.snapshot_share_links l
    JOIN public.snapshots s ON s.account_id = l.account_id AND s.id = l.snapshot_id
    JOIN public.accounts a ON a.id = l.account_id
    JOIN public.snapshot_versions v ON v.account_id = l.account_id AND v.snapshot_id = l.snapshot_id AND v.version = coalesce(l.version, s.latest_version)
    WHERE l.token = p_token;
  IF v_out IS NOT NULL AND NOT coalesce(v_open, false) THEN
    v_out := v_out || jsonb_build_object('items', NULL, 'bindings', NULL, 'counts', NULL, 'content', NULL);
  END IF;
  RETURN v_out;
END
$$;
