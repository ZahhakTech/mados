-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP POLICY app_in_scope ON conversation_private_activity;
REVOKE INSERT, UPDATE ON conversation_private_activity FROM mados_app;
CREATE POLICY app_own ON conversation_private_activity FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids())
    AND user_id = (SELECT CASE
      WHEN t.principal_kind = 'user' AND t.on_behalf_of IS NULL THEN t.principal_id::uuid
      WHEN t.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN t.on_behalf_of::uuid
    END FROM tenancy.current() t));

CREATE FUNCTION public.conversation_private_activity_note(p_message_id uuid) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  found_private boolean;
BEGIN
  IF t.principal_kind IS DISTINCT FROM 'provider' OR t.sub_account_id IS NULL THEN
    RAISE EXCEPTION 'only the mailbox sync notes private mail' USING ERRCODE = '42501';
  END IF;
  SELECT b.visibility = 'private' INTO found_private
  FROM public.messages m
  JOIN public.email_mailboxes b ON b.sub_account_id = m.sub_account_id AND b.account_id = m.account_id AND b.id = m.mailbox_id
  WHERE m.sub_account_id = t.sub_account_id AND m.account_id = t.account_id AND m.id = p_message_id
    AND m.author_kind IS NULL AND m.deleted_at IS NULL;
  IF found_private IS NOT TRUE THEN
    RETURN false;
  END IF;
  INSERT INTO public.conversation_private_activity (sub_account_id, account_id, conversation_id, user_id, at)
  SELECT m.sub_account_id, m.account_id, m.conversation_id, b.owner_id, m.at
  FROM public.messages m
  JOIN public.email_mailboxes b ON b.sub_account_id = m.sub_account_id AND b.account_id = m.account_id AND b.id = m.mailbox_id
  WHERE m.sub_account_id = t.sub_account_id AND m.account_id = t.account_id AND m.id = p_message_id
  ON CONFLICT (sub_account_id, account_id, conversation_id, user_id)
    DO UPDATE SET at = greatest(public.conversation_private_activity.at, EXCLUDED.at);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION public.conversation_private_activity_note(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.conversation_private_activity_note(uuid) TO mados_app;
