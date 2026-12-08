-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION recovery.snapshots_apply(p_entry jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF p_entry->>'eventType' IS DISTINCT FROM 'snapshots.share-link.revoked' THEN
    RETURN;
  END IF;
  UPDATE public.snapshot_share_links l SET status = 'revoked', row_version = l.row_version + 1
   WHERE l.account_id = (p_entry->>'accountId')::uuid AND l.id = (coalesce(p_entry->'ref', '{}'::jsonb)->>'linkId')::uuid AND l.status <> 'revoked';
END
$$;
REVOKE ALL ON FUNCTION recovery.snapshots_apply(jsonb) FROM PUBLIC;

INSERT INTO recovery.journal_types (event_type, kind, applier, why) VALUES
  ('snapshots.share-link.revoked', 'revocation', 'recovery.snapshots_apply(jsonb)', 'A revoked share link imports nothing again: no restore opens it.');
