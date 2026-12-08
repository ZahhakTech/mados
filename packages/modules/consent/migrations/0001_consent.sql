-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sending_businesses (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  home_sub_account_id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  set_up boolean NOT NULL DEFAULT false,
  company_number text,
  tax_id text,
  country text CHECK (country ~ '^[A-Z]{2}$'),
  postal_address jsonb CHECK (postal_address IS NULL OR jsonb_typeof(postal_address) = 'object'),
  do_not_call_subscription jsonb CHECK (do_not_call_subscription IS NULL OR jsonb_typeof(do_not_call_subscription) = 'object'),
  affiliate_ids uuid[] NOT NULL DEFAULT '{}',
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id)
);

CREATE TABLE sending_business_uses (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  sending_business_id uuid NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (account_id, sending_business_id) REFERENCES sending_businesses (account_id, id)
);
CREATE INDEX sending_business_uses_by_business ON sending_business_uses (account_id, sending_business_id);

CREATE TABLE consent_entries (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  sending_business_id uuid NOT NULL,
  recorded_in uuid,
  contact_id uuid,
  kind text NOT NULL CHECK (kind IN ('consent', 'purchase', 'inquiry', 'contract', 'business-contact', 'withdrawal', 'do-not-call', 'carrier-block', 'carrier-unblock')),
  destination jsonb CHECK (destination IS NULL OR jsonb_typeof(destination) = 'object'),
  destination_hash text NOT NULL CHECK (destination_hash <> ''),
  channel text,
  purpose text,
  call_type text CHECK (call_type IS NULL OR call_type IN ('live', 'autodialled', 'prerecorded', 'ai')),
  written boolean NOT NULL DEFAULT false,
  awaiting_confirmation boolean NOT NULL DEFAULT false,
  source text NOT NULL CHECK (btrim(source) <> ''),
  wording text,
  wording_version text,
  words text,
  subject text,
  opt_out_offered boolean,
  evidence jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(evidence) = 'object'),
  note text,
  at timestamptz NOT NULL,
  time_zone text NOT NULL,
  expires_at timestamptz,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  recorded_by_kind text NOT NULL,
  recorded_by_id text NOT NULL,
  copy_of uuid,
  erased boolean NOT NULL DEFAULT false,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, sending_business_id) REFERENCES sending_businesses (account_id, id)
);
CREATE INDEX consent_entries_by_destination ON consent_entries (account_id, sending_business_id, destination_hash, at);
CREATE INDEX consent_entries_by_contact ON consent_entries (account_id, contact_id) WHERE contact_id IS NOT NULL;

CREATE TABLE consent_registry_uploads (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  sending_business_id uuid NOT NULL,
  registry text NOT NULL CHECK (registry IN ('us-national', 'us-state', 'uk-tps', 'uk-ctps')),
  region text,
  seller text NOT NULL CHECK (btrim(seller) <> ''),
  subscription_number text NOT NULL CHECK (btrim(subscription_number) <> ''),
  area_codes text[] NOT NULL DEFAULT '{}',
  countries text[] NOT NULL DEFAULT '{}',
  edition_date date NOT NULL,
  fresh_until date NOT NULL,
  numbers_listed integer NOT NULL CHECK (numbers_listed >= 0),
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  uploaded_by_kind text NOT NULL,
  uploaded_by_id text NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, sending_business_id) REFERENCES sending_businesses (account_id, id)
);
CREATE INDEX consent_registry_uploads_by_business ON consent_registry_uploads (account_id, sending_business_id, registry, uploaded_at);

CREATE TABLE consent_registry_numbers (
  account_id uuid NOT NULL,
  upload_id uuid NOT NULL,
  sending_business_id uuid NOT NULL,
  phone text NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{6,14}$'),
  PRIMARY KEY (account_id, upload_id, phone),
  FOREIGN KEY (account_id, upload_id) REFERENCES consent_registry_uploads (account_id, id)
);
CREATE INDEX consent_registry_numbers_by_phone ON consent_registry_numbers (account_id, sending_business_id, phone);

CREATE TABLE consent_settings (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  sub_account_id uuid,
  settings jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (account_id, id),
  UNIQUE NULLS NOT DISTINCT (account_id, sub_account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE FUNCTION consent_draft_business(p_sub_account uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
BEGIN
  IF v_account IS NULL THEN
    RAISE EXCEPTION 'a Sending business is made inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sending_businesses b WHERE b.account_id = v_account AND b.id = p_sub_account) THEN
    RETURN true;
  END IF;
  INSERT INTO public.sending_businesses (account_id, id, home_sub_account_id, name)
    SELECT s.account_id, s.id, s.id, s.name FROM public.sub_accounts s WHERE s.account_id = v_account AND s.id = p_sub_account
    ON CONFLICT DO NOTHING;
  RETURN EXISTS (SELECT 1 FROM public.sending_businesses b WHERE b.account_id = v_account AND b.id = p_sub_account);
END
$$;
REVOKE ALL ON FUNCTION consent_draft_business(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION consent_draft_business(uuid) TO mados_app;

ALTER TABLE sending_businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE sending_businesses FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sending_businesses TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON sending_businesses TO mados_app
  USING (account_id = tenancy.account_id())
  WITH CHECK (account_id = tenancy.account_id());
GRANT SELECT, INSERT, UPDATE ON sending_businesses TO mados_app;

ALTER TABLE sending_business_uses ENABLE ROW LEVEL SECURITY;
ALTER TABLE sending_business_uses FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sending_business_uses TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sending_business_uses TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE, DELETE ON sending_business_uses TO mados_app;

DO $$
DECLARE
  t text;
  reach text := '(sending_business_id = ANY (tenancy.sub_account_ids())
      OR EXISTS (SELECT 1 FROM sending_business_uses u WHERE u.account_id = %1$I.account_id AND u.sending_business_id = %1$I.sending_business_id))';
BEGIN
  FOREACH t IN ARRAY ARRAY['consent_entries', 'consent_registry_uploads', 'consent_registry_numbers'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format('CREATE POLICY app_read ON %1$I FOR SELECT TO mados_app USING (account_id = tenancy.account_id() AND ' || reach || ')', t);
  END LOOP;
END
$$;

CREATE POLICY app_append ON consent_entries FOR INSERT TO mados_app
  WITH CHECK (
    account_id = tenancy.account_id()
    AND (
      sending_business_id = ANY (tenancy.sub_account_ids())
      OR EXISTS (SELECT 1 FROM sending_business_uses u WHERE u.account_id = consent_entries.account_id AND u.sending_business_id = consent_entries.sending_business_id)
      OR (
        kind = 'do-not-call' AND copy_of IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM sending_businesses b
          WHERE b.account_id = consent_entries.account_id AND consent_entries.sending_business_id = ANY (b.affiliate_ids)
            AND (b.id = ANY (tenancy.sub_account_ids())
              OR EXISTS (SELECT 1 FROM sending_business_uses u WHERE u.account_id = b.account_id AND u.sending_business_id = b.id))
        )
      )
    )
  );
GRANT SELECT, INSERT ON consent_entries TO mados_app;

CREATE POLICY app_write ON consent_registry_uploads FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND (sending_business_id = ANY (tenancy.sub_account_ids())
    OR EXISTS (SELECT 1 FROM sending_business_uses u WHERE u.account_id = consent_registry_uploads.account_id AND u.sending_business_id = consent_registry_uploads.sending_business_id)));
CREATE POLICY app_change ON consent_registry_uploads FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id() AND (sending_business_id = ANY (tenancy.sub_account_ids())
    OR EXISTS (SELECT 1 FROM sending_business_uses u WHERE u.account_id = consent_registry_uploads.account_id AND u.sending_business_id = consent_registry_uploads.sending_business_id)))
  WITH CHECK (account_id = tenancy.account_id() AND (sending_business_id = ANY (tenancy.sub_account_ids())
    OR EXISTS (SELECT 1 FROM sending_business_uses u WHERE u.account_id = consent_registry_uploads.account_id AND u.sending_business_id = consent_registry_uploads.sending_business_id)));
GRANT SELECT, INSERT, UPDATE ON consent_registry_uploads TO mados_app;

CREATE POLICY app_write ON consent_registry_numbers FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND (sending_business_id = ANY (tenancy.sub_account_ids())
    OR EXISTS (SELECT 1 FROM sending_business_uses u WHERE u.account_id = consent_registry_numbers.account_id AND u.sending_business_id = consent_registry_numbers.sending_business_id)));
GRANT SELECT, INSERT ON consent_registry_numbers TO mados_app;

ALTER TABLE consent_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE consent_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON consent_settings TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON consent_settings TO mados_app
  USING (
    account_id = tenancy.account_id()
    AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids()))
  )
  WITH CHECK (
    account_id = tenancy.account_id()
    AND CASE WHEN sub_account_id IS NULL THEN tenancy.sub_account_id() IS NULL
             ELSE sub_account_id = ANY (tenancy.sub_account_ids()) END
  );
GRANT SELECT, INSERT, UPDATE ON consent_settings TO mados_app;
