-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE identity.connect_tickets (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  ticket_sha256 text NOT NULL CHECK (ticket_sha256 ~ '^[0-9a-f]{64}$'),
  user_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  host text NOT NULL,
  auth_request text NOT NULL CHECK (btrim(auth_request) <> '' AND length(auth_request) <= 200),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, ticket_sha256),
  FOREIGN KEY (account_id, user_id) REFERENCES public.users (account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, brand_id, host) REFERENCES identity.hosts (account_id, brand_id, host) ON DELETE CASCADE
);
CREATE INDEX connect_tickets_expiry ON identity.connect_tickets (expires_at);
ALTER TABLE identity.connect_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.connect_tickets FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON identity.connect_tickets TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON identity.connect_tickets TO mados_app
  USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id());

CREATE FUNCTION identity.connect_ticket_take(p_ticket_sha256 text)
  RETURNS TABLE (user_id uuid, brand_id uuid, auth_request text)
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
    UPDATE identity.connect_tickets c SET used_at = now()
     WHERE c.account_id = t.account_id AND c.ticket_sha256 = p_ticket_sha256 AND c.host = v_host
       AND c.used_at IS NULL AND c.expires_at > now()
       AND EXISTS (SELECT 1 FROM identity.hosts h WHERE h.account_id = c.account_id AND h.brand_id = c.brand_id AND h.host = c.host AND h.removed_at IS NULL)
       AND EXISTS (
         SELECT 1 FROM public.users u
          WHERE u.account_id = c.account_id AND u.id = c.user_id AND u.deactivated_at IS NULL
            AND (u.reach = 'all' OR EXISTS (
              SELECT 1 FROM public.user_reach r JOIN public.sub_accounts s ON s.account_id = r.account_id AND s.id = r.sub_account_id
               WHERE r.account_id = u.account_id AND r.user_id = u.id AND s.brand_id = c.brand_id AND s.deleted_at IS NULL)))
    RETURNING c.user_id, c.brand_id, c.auth_request;
END
$$;
REVOKE ALL ON FUNCTION identity.connect_ticket_take(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.connect_ticket_take(text) TO mados_app;
