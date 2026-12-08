-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP INDEX phone.objects_live_key;
DROP INDEX phone.objects_numbers;
CREATE UNIQUE INDEX objects_live_key ON phone.objects (account_id, sub_account_id, kind, key) NULLS NOT DISTINCT
  WHERE deleted_at IS NULL AND key IS NOT NULL;
CREATE UNIQUE INDEX objects_number_held ON phone.objects (key)
  WHERE kind = 'number' AND deleted_at IS NULL AND data ->> 'status' = 'active';

ALTER TABLE phone.verification_attempts ADD COLUMN salt text, ADD COLUMN code_hash text;

CREATE FUNCTION phone.carrier_account(p_sub_account_id uuid, p_provider text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$
    SELECT o.data ->> 'account' FROM phone.objects o
    WHERE o.account_id = tenancy.account_id() AND o.sub_account_id = p_sub_account_id AND o.kind = 'carrier-account'
      AND o.key = p_provider AND o.deleted_at IS NULL AND phone.reaches(p_sub_account_id)
  $$;
REVOKE ALL ON FUNCTION phone.carrier_account(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION phone.carrier_account(uuid, text) TO mados_app;
