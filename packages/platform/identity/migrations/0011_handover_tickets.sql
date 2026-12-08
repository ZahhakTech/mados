-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE identity.handover_tickets (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  ticket_sha256 text NOT NULL CHECK (ticket_sha256 ~ '^[0-9a-f]{64}$'),
  user_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  host text NOT NULL CHECK (btrim(host) <> '' AND length(host) <= 253),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, ticket_sha256),
  FOREIGN KEY (account_id, user_id) REFERENCES public.users (account_id, id) ON DELETE CASCADE
);
CREATE INDEX handover_tickets_expiry ON identity.handover_tickets (expires_at);
ALTER TABLE identity.handover_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.handover_tickets FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON identity.handover_tickets TO mados_migrator USING (true) WITH CHECK (true);

CREATE FUNCTION identity.handover_ticket_take(p_ticket_sha256 text)
  RETURNS TABLE (user_id uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_host text;
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'visitor' OR t.sub_account_id IS NOT NULL OR p_ticket_sha256 IS NULL THEN
    RETURN;
  END IF;
  v_host := substring(t.principal_id FROM '^host:(.+):[^:]+$');
  IF v_host IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    UPDATE identity.handover_tickets c SET used_at = now()
     WHERE c.account_id = t.account_id AND c.ticket_sha256 = p_ticket_sha256 AND c.host = v_host
       AND c.used_at IS NULL AND c.expires_at > now()
       AND EXISTS (SELECT 1 FROM identity.hosts h WHERE h.account_id = c.account_id AND h.brand_id = c.brand_id AND h.host = c.host AND h.removed_at IS NULL)
       AND EXISTS (
         SELECT 1 FROM public.users u
          WHERE u.account_id = c.account_id AND u.id = c.user_id AND u.deactivated_at IS NULL
            AND (u.reach = 'all' OR EXISTS (
              SELECT 1 FROM public.user_reach r JOIN public.sub_accounts s ON s.account_id = r.account_id AND s.id = r.sub_account_id
               WHERE r.account_id = u.account_id AND r.user_id = u.id AND s.brand_id = c.brand_id AND s.deleted_at IS NULL)))
    RETURNING c.user_id;
END
$$;
REVOKE ALL ON FUNCTION identity.handover_ticket_take(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.handover_ticket_take(text) TO mados_app;

CREATE FUNCTION identity.handover_ticket_give(p_ticket_sha256 text, p_user uuid, p_brand uuid, p_host text)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR NOT permissions.caller_may_tool('users.owner.invite') OR NOT EXISTS (
       SELECT 1 FROM public.users u
        WHERE u.account_id = t.account_id AND u.id = p_user AND u.deactivated_at IS NULL
          AND u.created_at = now())
     OR NOT EXISTS (SELECT 1 FROM public.brands b WHERE b.account_id = t.account_id AND b.id = p_brand) THEN
    RAISE EXCEPTION 'a handover ticket is only for a User this transaction made' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO identity.handover_tickets (account_id, ticket_sha256, user_id, brand_id, host, expires_at)
  VALUES (t.account_id, p_ticket_sha256, p_user, p_brand, lower(p_host), now() + interval '10 minutes');
END
$$;
REVOKE ALL ON FUNCTION identity.handover_ticket_give(text, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.handover_ticket_give(text, uuid, uuid, text) TO mados_app;
