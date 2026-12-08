-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION recovery.memberships_apply(p_entry jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := (p_entry->>'accountId')::uuid;
  v_sub uuid := (p_entry->>'subAccountId')::uuid;
  v_ref jsonb := coalesce(p_entry->'ref', '{}'::jsonb);
  v_contact uuid := (v_ref->>'contactId')::uuid;
  v_at timestamptz := coalesce((p_entry->>'at')::timestamptz, now());
  v_reason text;
BEGIN
  IF v_sub IS NULL OR v_contact IS NULL THEN
    RETURN;
  END IF;
  CASE p_entry->>'eventType'
    WHEN 'memberships.member.removed' THEN
      v_reason := 'removed';
      UPDATE public.membership_members
         SET status = 'removed', removed_at = coalesce(removed_at, v_at), permission_version = permission_version + 1, version = version + 1, updated_at = greatest(updated_at, v_at)
       WHERE account_id = v_account AND sub_account_id = v_sub AND contact_id = v_contact AND status IN ('invited', 'active');
    WHEN 'memberships.member.deleted-self' THEN
      v_reason := 'deleted';
      UPDATE public.membership_members
         SET status = 'deleted', removed_at = coalesce(removed_at, v_at), subject = NULL, sign_in_email = NULL, profile = '{}'::jsonb,
             permission_version = permission_version + 1, version = version + 1, updated_at = greatest(updated_at, v_at)
       WHERE account_id = v_account AND sub_account_id = v_sub AND contact_id = v_contact AND status <> 'deleted';
      UPDATE public.membership_posts
         SET deleted_at = v_at, version = version + 1, updated_at = greatest(updated_at, v_at)
       WHERE account_id = v_account AND sub_account_id = v_sub AND author_kind = 'member' AND author_id = v_contact AND deleted_at IS NULL;
    ELSE
      RETURN;
  END CASE;
  UPDATE public.membership_entitlements
     SET ended_at = v_at, ended_reason = v_reason, version = version + 1
   WHERE account_id = v_account AND sub_account_id = v_sub AND contact_id = v_contact AND ended_at IS NULL;
END
$$;
REVOKE ALL ON FUNCTION recovery.memberships_apply(jsonb) FROM PUBLIC;

INSERT INTO recovery.journal_types (event_type, kind, applier, why) VALUES
  ('memberships.member.removed', 'revocation', 'recovery.memberships_apply(jsonb)', 'A Member removed from a portal stays removed: no restore lets them sign in to it or opens their entitlements again.'),
  ('memberships.member.deleted-self', 'revocation', 'recovery.memberships_apply(jsonb)', 'A Member who deleted their own portal account stays deleted: no restore brings back their sign-in, profile, posts or entitlements.');
