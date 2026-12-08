-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE rebilling_currency (
  account_id uuid PRIMARY KEY REFERENCES accounts (id),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$')
);
ALTER TABLE rebilling_currency ENABLE ROW LEVEL SECURITY;
ALTER TABLE rebilling_currency FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON rebilling_currency TO mados_migrator USING (true) WITH CHECK (true);
SELECT tenancy.account_rows_policies('public.rebilling_currency'::regclass, 'account_id = tenancy.account_id()', false);
GRANT SELECT, INSERT ON rebilling_currency TO mados_app;

CREATE FUNCTION public.rebilling_currency_of(p_account_id uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT currency FROM rebilling_currency WHERE account_id = p_account_id
$$;
REVOKE ALL ON FUNCTION public.rebilling_currency_of(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rebilling_currency_of(uuid) TO mados_app, mados_migrator;

CREATE FUNCTION public.rebilling_currency_choose(p_account_id uuid, p_currency text) RETURNS text
LANGUAGE sql VOLATILE SET search_path = public, pg_temp AS $$
  INSERT INTO rebilling_currency (account_id, currency) VALUES (p_account_id, p_currency) ON CONFLICT (account_id) DO NOTHING;
  SELECT currency FROM rebilling_currency WHERE account_id = p_account_id;
$$;
REVOKE ALL ON FUNCTION public.rebilling_currency_choose(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rebilling_currency_choose(uuid, text) TO mados_migrator;

DO $$
BEGIN
  IF to_regclass('wallet.ledger_account') IS NOT NULL THEN
    INSERT INTO rebilling_currency (account_id, currency)
    SELECT a.id, substr(l.ledger, length(a.id::text) + 2)
      FROM wallet.ledger_account l JOIN accounts a ON l.code = 'stripe:' || a.id::text
     WHERE substr(l.ledger, length(a.id::text) + 2) ~ '^[A-Z]{3}$'
    ON CONFLICT (account_id) DO NOTHING;
  END IF;
END
$$;
