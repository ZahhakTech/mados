-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE UNIQUE INDEX membership_members_subject ON membership_members (account_id, subject) WHERE subject IS NOT NULL;

CREATE FUNCTION memberships_member_subject(p_host text, p_subject text)
  RETURNS TABLE (account_id uuid, brand_id uuid, sub_account_id uuid, contact_id uuid, permission_version bigint)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT h.account_id, h.brand_id, m.sub_account_id, m.contact_id, m.permission_version
      FROM identity.hosts h
      JOIN public.sub_accounts s ON s.account_id = h.account_id AND s.brand_id = h.brand_id AND s.deleted_at IS NULL
      JOIN public.membership_members m ON m.account_id = s.account_id AND m.sub_account_id = s.id
     WHERE h.host = p_host AND h.kind = 'portal' AND h.removed_at IS NULL
       AND p_subject IS NOT NULL AND p_subject <> '' AND m.subject = p_subject
       AND m.status IN ('invited', 'active')
  $$;
REVOKE ALL ON FUNCTION memberships_member_subject(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memberships_member_subject(text, text) TO mados_app;

CREATE FUNCTION memberships_entitlement_moved() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  UPDATE public.membership_members SET permission_version = permission_version + 1
   WHERE sub_account_id = NEW.sub_account_id AND account_id = NEW.account_id AND contact_id = NEW.contact_id;
  RETURN NULL;
END
$$;

CREATE TRIGGER membership_entitlements_moved AFTER INSERT OR UPDATE OF ended_at, ends_at, starts_at ON membership_entitlements
  FOR EACH ROW EXECUTE FUNCTION memberships_entitlement_moved();

ALTER TABLE membership_links ALTER COLUMN link_sha256 DROP NOT NULL;
ALTER TABLE membership_links ADD COLUMN sent_at timestamptz;

CREATE TABLE membership_sign_in_attempts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  address_sha256 text NOT NULL CHECK (address_sha256 ~ '^[0-9a-f]{64}$'),
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  last_failed_at timestamptz,
  paused_until timestamptz,
  told_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, address_sha256),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
ALTER TABLE membership_sign_in_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_sign_in_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON membership_sign_in_attempts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON membership_sign_in_attempts TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON membership_sign_in_attempts TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.membership_sign_in_attempts', 'moves', 'Its portal''s sign-in pauses go with the Sub-account.');
