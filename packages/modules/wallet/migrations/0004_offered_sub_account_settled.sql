-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION wallet.offered_sub_account_settled(p_sub_account_id uuid) RETURNS boolean
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT CASE
      WHEN tenancy.account_id() IS NULL THEN NULL
      WHEN NOT (p_sub_account_id = ANY (tenancy.sub_account_ids())) AND NOT EXISTS (
        SELECT 1 FROM tenancy.sub_account_moves m WHERE m.sub_account_id = p_sub_account_id AND m.to_account_id = tenancy.account_id()
      ) THEN NULL
      ELSE NOT EXISTS (
        SELECT 1 FROM wallet.balance_row b
        WHERE b.sub_account_id = p_sub_account_id AND b.kind = 'sub_wallet' AND (b.available <> 0 OR b.reserved <> 0)
      )
    END
  $$;
REVOKE ALL ON FUNCTION wallet.offered_sub_account_settled(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wallet.offered_sub_account_settled(uuid) TO mados_app;
