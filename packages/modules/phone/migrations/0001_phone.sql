-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE SCHEMA phone;
GRANT USAGE ON SCHEMA phone TO mados_app;

CREATE TABLE phone.objects (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  id uuid NOT NULL,
  sub_account_id uuid,
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z-]{1,40}$'),
  key text CHECK (key IS NULL OR key <> ''),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
CREATE INDEX objects_by_place ON phone.objects (account_id, sub_account_id, kind, created_at);
CREATE UNIQUE INDEX objects_live_key ON phone.objects (account_id, sub_account_id, kind, key) NULLS NOT DISTINCT
  WHERE deleted_at IS NULL AND key IS NOT NULL AND kind <> 'number';
CREATE INDEX objects_numbers ON phone.objects (account_id, sub_account_id, key) WHERE kind = 'number' AND deleted_at IS NULL;
CREATE INDEX objects_by_carrier_ref ON phone.objects (account_id, sub_account_id, (data ->> 'carrierRef')) WHERE kind = 'call';

ALTER TABLE phone.objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE phone.objects FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON phone.objects TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON phone.objects TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR sub_account_id IS NULL))
  WITH CHECK (account_id = tenancy.account_id()
              AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)));
GRANT SELECT, INSERT, UPDATE ON phone.objects TO mados_app;

CREATE TABLE phone.verification_attempts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  verification_id uuid NOT NULL,
  ref text NOT NULL,
  wrong integer NOT NULL DEFAULT 0 CHECK (wrong >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, verification_id, ref),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
ALTER TABLE phone.verification_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE phone.verification_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON phone.verification_attempts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON phone.verification_attempts TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON phone.verification_attempts TO mados_app;

CREATE FUNCTION phone.acting_user() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$
    SELECT CASE
      WHEN tenancy.principal_kind() = 'user' AND tenancy.on_behalf_of() IS NULL THEN tenancy.principal_id()::uuid
      WHEN tenancy.principal_kind() IN ('connected-assistant', 'in-app-assistant', 'routine') THEN tenancy.on_behalf_of()::uuid
      ELSE NULL
    END
  $$;

CREATE FUNCTION phone.reaches(p_sub_account_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$
    SELECT EXISTS (
      SELECT 1 FROM public.users u JOIN public.sub_accounts s ON s.account_id = u.account_id AND s.id = p_sub_account_id
      WHERE u.account_id = tenancy.account_id() AND u.id = phone.acting_user() AND u.deactivated_at IS NULL
        AND (u.reach = 'all' OR (u.reach = 'chosen' AND EXISTS (
          SELECT 1 FROM public.user_reach r WHERE r.account_id = u.account_id AND r.sub_account_id = p_sub_account_id AND r.user_id = u.id))))
  $$;

CREATE FUNCTION phone.reach_number(p_id uuid)
  RETURNS TABLE (sub_account_id uuid, version bigint, key text, data jsonb, deleted_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$
    SELECT o.sub_account_id, o.version, o.key, o.data, o.deleted_at FROM phone.objects o
    WHERE o.account_id = tenancy.account_id() AND o.id = p_id AND o.kind = 'number' AND o.sub_account_id IS NOT NULL
      AND phone.reaches(o.sub_account_id)
  $$;

CREATE FUNCTION phone.move_number(p_id uuid, p_to uuid, p_data jsonb) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$
  DECLARE
    found_sub uuid;
    next_version bigint;
  BEGIN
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

CREATE FUNCTION phone.carrier_group(p_sub_account_id uuid) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$
    SELECT o.data ->> 'carrierGroup' FROM phone.objects o
    WHERE o.account_id = tenancy.account_id() AND o.sub_account_id = p_sub_account_id AND o.kind = 'brand' AND o.deleted_at IS NULL
      AND phone.reaches(p_sub_account_id)
    ORDER BY o.created_at LIMIT 1
  $$;

REVOKE ALL ON FUNCTION phone.acting_user(), phone.reaches(uuid), phone.reach_number(uuid), phone.move_number(uuid, uuid, jsonb), phone.carrier_group(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION phone.acting_user(), phone.reaches(uuid), phone.reach_number(uuid), phone.move_number(uuid, uuid, jsonb), phone.carrier_group(uuid) TO mados_app;
