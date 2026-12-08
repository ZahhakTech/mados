-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE membership_members ADD COLUMN sessions_ended_at timestamptz;

DROP FUNCTION memberships_member_subject(text, text);
CREATE FUNCTION memberships_member_subject(p_host text, p_subject text)
  RETURNS TABLE (account_id uuid, brand_id uuid, sub_account_id uuid, contact_id uuid, permission_version bigint, sessions_ended_at timestamptz)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT h.account_id, h.brand_id, m.sub_account_id, m.contact_id, m.permission_version, m.sessions_ended_at
      FROM identity.hosts h
      JOIN public.sub_accounts s ON s.account_id = h.account_id AND s.brand_id = h.brand_id AND s.deleted_at IS NULL
      JOIN public.membership_members m ON m.account_id = s.account_id AND m.sub_account_id = s.id
     WHERE h.host = p_host AND h.kind = 'portal' AND h.removed_at IS NULL
       AND p_subject IS NOT NULL AND p_subject <> '' AND m.subject = p_subject
       AND m.status IN ('invited', 'active')
  $$;
REVOKE ALL ON FUNCTION memberships_member_subject(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memberships_member_subject(text, text) TO mados_app;
