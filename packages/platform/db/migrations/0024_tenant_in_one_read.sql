-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TYPE tenancy.tenant AS (
  account_id uuid,
  sub_account_id uuid,
  sub_account_ids uuid[],
  principal_kind text,
  principal_id text,
  on_behalf_of text
);

CREATE FUNCTION tenancy.current() RETURNS tenancy.tenant
  LANGUAGE plpgsql STABLE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v text[] := tenancy.verified();
BEGIN
  RETURN ROW(nullif(v[1], '')::uuid, nullif(v[2], '')::uuid, coalesce(nullif(v[3], '')::uuid[], '{}'::uuid[]),
             nullif(v[4], ''), nullif(v[5], ''), nullif(v[6], ''))::tenancy.tenant;
END
$$;
