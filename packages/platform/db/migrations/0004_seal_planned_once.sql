-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION tenancy.seal(p_settings text[]) RETURNS text
  LANGUAGE plpgsql STABLE PARALLEL SAFE
  AS $$
DECLARE
  v_key bytea;
BEGIN
  SELECT k.key INTO v_key FROM tenancy.seal_key k;
  RETURN encode(sha256(v_key || sha256(v_key || convert_to(
    array_to_json(p_settings || extract(epoch FROM transaction_timestamp())::text)::text, 'UTF8'))), 'hex');
END
$$;
