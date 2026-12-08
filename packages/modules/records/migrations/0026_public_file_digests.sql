-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.records_public_file_digest(p_account uuid, p_sub_account uuid, p_file uuid)
  RETURNS bytea LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT sha256(uuid_send(p_account) || uuid_send(p_sub_account) || uuid_send(p_file))
$$;
CREATE INDEX owned_files_public_digest ON public.owned_files
  (public.records_public_file_digest(account_id, sub_account_id, id)) WHERE deleted_at IS NULL;
