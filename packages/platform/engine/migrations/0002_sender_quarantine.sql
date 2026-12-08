-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE engine.pending
  ADD COLUMN claim_quarantine_s double precision,
  ADD COLUMN send_quarantine_s double precision;

CREATE OR REPLACE FUNCTION engine.mark_sending(p_sub uuid, p_account uuid, p_enrollment uuid, p_fence bigint, p_version uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
BEGIN
  UPDATE engine.pending SET send_state = 1, send_started_at = now(), send_quarantine_s = claim_quarantine_s
   WHERE sub_account_id = p_sub AND account_id = p_account AND enrollment_id = p_enrollment
     AND fence = p_fence AND state = 1 AND (p_version IS NULL OR workflow_version_id = p_version);
  RETURN FOUND;
END
$$;
