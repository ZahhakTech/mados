-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION public.staff_user_remove(p_user uuid, p_removed boolean, OUT removed_at timestamptz, OUT permission_version bigint)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_at timestamptz;
BEGIN
  PERFORM permissions.caller_manages_user(p_user);
  IF t.sub_account_id IS NULL AND (
    EXISTS (
      SELECT 1 FROM public.users u JOIN public.sub_accounts s ON s.account_id = u.account_id
       WHERE u.account_id = t.account_id AND u.id = p_user
         AND (u.reach = 'all' OR EXISTS (
           SELECT 1 FROM public.user_reach r WHERE r.sub_account_id = s.id AND r.account_id = t.account_id AND r.user_id = p_user))
         AND (s.id = ANY (t.sub_account_ids)) IS NOT TRUE)
    OR EXISTS (
      SELECT 1 FROM public.sub_account_user_roles r
       WHERE r.account_id = t.account_id AND r.user_id = p_user AND NOT permissions.caller_covers(r.built_in, r.role_id))
  ) THEN
    RAISE EXCEPTION 'you cannot change someone who works in a Sub-account you do not reach, or whose Role there is wider than yours' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT u.deactivated_at INTO v_at FROM public.users u WHERE u.account_id = t.account_id AND u.id = p_user FOR UPDATE;
  IF NOT coalesce(p_removed, false) AND v_at IS NOT NULL AND v_at < now() - interval '30 days' THEN
    RAISE EXCEPTION 'User % was removed more than 30 days ago and cannot be restored', p_user USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(p_removed, false) AND v_at IS NULL
     AND EXISTS (SELECT 1 FROM public.account_user_roles r WHERE r.account_id = t.account_id AND r.user_id = p_user AND r.built_in = 'owner')
     AND NOT EXISTS (
       SELECT 1 FROM public.account_user_roles r JOIN public.users u ON u.account_id = r.account_id AND u.id = r.user_id
        WHERE r.account_id = t.account_id AND r.built_in = 'owner' AND u.deactivated_at IS NULL AND r.user_id <> p_user) THEN
    RAISE EXCEPTION 'Account % must keep at least one Owner', t.account_id USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.users u
     SET deactivated_at = CASE WHEN coalesce(p_removed, false)
                               THEN CASE WHEN u.deactivated_at = u.moved_away_at THEN now() ELSE coalesce(u.deactivated_at, now()) END END,
         sessions_ended_at = CASE WHEN coalesce(p_removed, false) AND (u.deactivated_at IS NULL OR u.deactivated_at = u.moved_away_at)
                                  THEN greatest(coalesce(u.sessions_ended_at, '-infinity'), now()) ELSE u.sessions_ended_at END,
         moved_away_at = NULL,
         permission_version = u.permission_version + 1
   WHERE u.account_id = t.account_id AND u.id = p_user
  RETURNING u.deactivated_at, u.permission_version INTO removed_at, permission_version;
END
$$;
