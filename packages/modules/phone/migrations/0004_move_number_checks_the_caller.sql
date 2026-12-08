-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION phone.move_number(p_id uuid, p_to uuid, p_data jsonb) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$
  DECLARE
    found_sub uuid;
    next_version bigint;
  BEGIN
    IF NOT permissions.caller_may('phone', 'manage-settings') THEN
      RAISE EXCEPTION 'only a User whose Role may manage phone settings moves a number' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT o.sub_account_id INTO found_sub FROM phone.objects o
    WHERE o.account_id = tenancy.account_id() AND o.id = p_id AND o.kind = 'number' AND o.sub_account_id IS NOT NULL
    FOR UPDATE;
    IF found_sub IS NULL OR NOT phone.reaches(found_sub) OR NOT phone.reaches(p_to) THEN
      RETURN NULL;
    END IF;
    UPDATE phone.objects SET sub_account_id = p_to, data = p_data, version = version + 1
    WHERE account_id = tenancy.account_id() AND id = p_id
    RETURNING version INTO next_version;
    RETURN next_version;
  END
  $$;
