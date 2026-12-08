-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION recovery.marketing_apply(p_entry jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := (p_entry->>'accountId')::uuid;
  v_sub uuid := (p_entry->>'subAccountId')::uuid;
  v_ref jsonb := coalesce(p_entry->'ref', '{}'::jsonb);
BEGIN
  IF p_entry->>'eventType' IS DISTINCT FROM 'marketing.social-invite.revoked' THEN
    RETURN;
  END IF;
  UPDATE public.social_account_invites i SET status = 'revoked', version = i.version + 1
   WHERE i.account_id = v_account AND i.sub_account_id = v_sub AND i.id = (v_ref->>'inviteId')::uuid AND i.status <> 'revoked';
END
$$;
REVOKE ALL ON FUNCTION recovery.marketing_apply(jsonb) FROM PUBLIC;

INSERT INTO recovery.journal_types (event_type, kind, applier, why) VALUES
  ('marketing.social-invite.revoked', 'revocation', 'recovery.marketing_apply(jsonb)', 'A revoked invite to connect social accounts stays revoked: its link never connects accounts again after a restore.');
