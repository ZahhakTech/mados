-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE payments.account_sales (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  id uuid NOT NULL,
  sub_account_id uuid,
  seller_account_id uuid NOT NULL REFERENCES public.accounts (id),
  amount bigint NOT NULL CHECK (amount >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  description text NOT NULL,
  reference text NOT NULL,
  payment_account_id uuid NOT NULL,
  provider_payment_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('paid', 'pending')),
  created_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (account_id, id),
  UNIQUE (account_id, reference),
  CHECK (sub_account_id IS NULL),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
ALTER TABLE payments.account_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.account_sales FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON payments.account_sales TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON payments.account_sales TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL);
GRANT SELECT, INSERT, UPDATE ON payments.account_sales TO mados_app;

CREATE FUNCTION payments.account_sale_target(p_seller uuid)
  RETURNS jsonb
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_kind text := tenancy.principal_kind();
  v_out jsonb;
BEGIN
  IF tenancy.account_id() IS NULL OR v_kind IN ('provider', 'visitor', 'system') THEN
    RAISE EXCEPTION 'an Account sale is paid inside a tenant transaction, by a person or an agent' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT jsonb_build_object('paymentAccountId', a.id, 'provider', a.provider, 'providerAccountId', a.provider_account_id)
    INTO v_out
    FROM payments.accounts a
    WHERE a.account_id = p_seller AND a.sub_account_id IS NULL AND a.deleted_at IS NULL AND a.status = 'ready'
    ORDER BY a.is_default DESC, a.created_at DESC, a.id DESC
    LIMIT 1;
  RETURN v_out;
END
$$;
REVOKE ALL ON FUNCTION payments.account_sale_target(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.account_sale_target(uuid) TO mados_app;
