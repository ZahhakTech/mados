-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE billing.invoices DROP CONSTRAINT invoices_kind_check;
ALTER TABLE billing.invoices ADD CONSTRAINT invoices_kind_check CHECK (kind IN ('renewal', 'start', 'proration', 'last', 'resale'));

CREATE FUNCTION billing.issue_resale(p_account_id uuid, p_provider text, p_event_id text, p_sub_account_id uuid, p_description text, p_amount bigint, p_currency text, p_months int)
  RETURNS SETOF billing.invoices
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  SET timezone = 'UTC'
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  r billing.accounts;
  v_at timestamptz := billing.now();
BEGIN
  IF t.principal_kind IS DISTINCT FROM 'provider' THEN
    RAISE EXCEPTION 'a resale charge comes only from the payment provider''s signed event' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM billing.require_own(p_account_id);
  IF p_amount <= 0 OR p_months NOT IN (1, 12) OR btrim(p_event_id) = '' OR NOT EXISTS (SELECT 1 FROM public.sub_accounts s WHERE s.id = p_sub_account_id AND s.account_id = p_account_id) THEN
    RAISE EXCEPTION 'a resale charge is a positive price for one of the Account''s Sub-accounts' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO r FROM billing.accounts WHERE account_id = p_account_id FOR UPDATE;
  IF r.account_id IS NULL THEN
    RAISE EXCEPTION 'the Account has no billing row' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
    INSERT INTO billing.invoices (account_id, id, number, kind, period_key, status, period_start, period_end, issued_at, lines, currency, subtotal_micros, tax_micros, total_micros, billed_to)
    SELECT p_account_id, gen_random_uuid(), billing.next_invoice_number(p_account_id), 'resale', 'resale:' || p_provider || ':' || p_event_id, 'open',
           v_at, v_at + make_interval(months => p_months), v_at,
           jsonb_build_array(jsonb_build_object('kind', 'extra', 'description', p_description,
             'amount', jsonb_build_object('amountMicros', p_amount, 'currency', p_currency), 'subAccountId', p_sub_account_id, 'usage', NULL)),
           p_currency, 0, billing.share(p_amount, billing.tax_bps(p_account_id, r.details), 10000, p_currency), 0, r.details
    WHERE NOT EXISTS (SELECT 1 FROM billing.invoices WHERE account_id = p_account_id AND period_key = 'resale:' || p_provider || ':' || p_event_id)
    RETURNING *;
END
$$;
REVOKE ALL ON FUNCTION billing.issue_resale(uuid, text, text, uuid, text, bigint, text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.issue_resale(uuid, text, text, uuid, text, bigint, text, int) TO mados_app;
