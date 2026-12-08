-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE client_settings (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  time_zone text NOT NULL DEFAULT 'UTC',
  country text CHECK (country ~ '^[A-Z]{2}$'),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  address jsonb CHECK (address IS NULL OR jsonb_typeof(address) = 'object'),
  logo_file_id uuid,
  tags text[] NOT NULL DEFAULT '{}',
  locked text[] NOT NULL DEFAULT '{}',
  features jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(features) = 'object'),
  paused_at timestamptz,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX client_settings_by_account ON client_settings (account_id);

CREATE TABLE account_state (
  account_id uuid NOT NULL PRIMARY KEY REFERENCES accounts (id),
  closed_at timestamptz,
  purge_at timestamptz,
  handovers_locked boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0)
);

CREATE TABLE client_plans (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  brand_id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  price jsonb NOT NULL CHECK (jsonb_typeof(price) = 'object'),
  interval text NOT NULL CHECK (interval IN ('month', 'year')),
  setup_fee jsonb,
  trial_days integer NOT NULL DEFAULT 0 CHECK (trial_days >= 0),
  per_seat boolean NOT NULL DEFAULT false,
  seats integer CHECK (seats IS NULL OR seats > 0),
  contacts_limit integer CHECK (contacts_limit IS NULL OR contacts_limit > 0),
  modules text[] NOT NULL DEFAULT '{}',
  snapshot_id uuid,
  approve_signups boolean NOT NULL DEFAULT false,
  coupons jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(coupons) = 'array'),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id)
);

CREATE TABLE plan_subscriptions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  client_plan_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('awaiting-payment', 'trialing', 'active', 'past-due', 'cancelling', 'ended')),
  price jsonb NOT NULL CHECK (jsonb_typeof(price) = 'object'),
  override_price jsonb,
  seats integer,
  seats_at_renewal integer,
  payment_account_id uuid NOT NULL,
  current_period_end timestamptz,
  cancel_at timestamptz,
  coupon jsonb,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX plan_subscriptions_by_id ON plan_subscriptions (account_id, id);

CREATE TABLE plan_signups (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  client_plan_id uuid NOT NULL,
  business_name text NOT NULL,
  email text NOT NULL,
  coupon_code text,
  checkout_id text NOT NULL,
  paid_at timestamptz,
  approved_at timestamptz,
  sub_account_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id)
);

CREATE TABLE rebilling_settings (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  target_kind text NOT NULL CHECK (target_kind IN ('sub-account', 'client-plan', 'brand')),
  target_id uuid NOT NULL,
  item text NOT NULL CHECK (item IN ('texts', 'calls', 'email', 'ai', 'numbers')),
  rebill boolean NOT NULL,
  markup_bps integer CHECK (markup_bps IS NULL OR markup_bps >= 10000),
  currency text CHECK (currency ~ '^[A-Z]{3}$'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (account_id, id),
  UNIQUE (account_id, target_kind, target_id, item)
);

CREATE TABLE resale_prices (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  product_key text NOT NULL,
  brand_id uuid NOT NULL,
  price jsonb NOT NULL,
  interval text NOT NULL CHECK (interval IN ('month', 'year')),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (account_id, id),
  UNIQUE (account_id, product_key, brand_id)
);

CREATE TABLE resale_subscriptions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  product_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'active', 'past-due', 'cancelling', 'ended')),
  price jsonb NOT NULL,
  next_price jsonb,
  checkout_id text NOT NULL,
  cancel_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE onboarding_checklists (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  brand_id uuid NOT NULL,
  is_on boolean NOT NULL DEFAULT true,
  steps jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (account_id, id),
  UNIQUE (account_id, brand_id)
);

CREATE TABLE checklist_progress (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  user_id uuid,
  step_id uuid,
  done boolean NOT NULL DEFAULT false,
  skipped boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE client_bulk_jobs (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'finished')),
  change jsonb NOT NULL,
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array'),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id)
);

CREATE TABLE handovers (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  client_id uuid NOT NULL,
  from_account_id uuid NOT NULL,
  to_account_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('offer', 'request')),
  status text NOT NULL CHECK (status IN ('open', 'moving', 'accepted', 'cancelled')),
  preview jsonb NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id),
  CHECK (account_id IN (from_account_id, to_account_id))
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['account_state', 'client_plans', 'plan_signups', 'rebilling_settings', 'resale_prices', 'onboarding_checklists', 'client_bulk_jobs', 'handovers'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_own_account ON %I TO mados_app
         USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id())',
      t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['plan_subscriptions', 'resale_subscriptions', 'checklist_progress'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
  END LOOP;
END
$$;

ALTER TABLE client_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON client_settings TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope_select ON client_settings FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
CREATE POLICY app_in_scope_update ON client_settings FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
CREATE POLICY app_insert ON client_settings FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR tenancy.sub_account_id() IS NULL));

GRANT SELECT, INSERT, UPDATE ON client_settings, account_state, client_plans, plan_subscriptions, plan_signups, rebilling_settings,
  resale_prices, resale_subscriptions, onboarding_checklists, checklist_progress, client_bulk_jobs, handovers TO mados_app;

CREATE FUNCTION public.account_handover_open(p_id uuid, p_sub_account_id uuid, p_to uuid, p_kind text, p_preview jsonb) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_from uuid := tenancy.account_id();
BEGIN
  IF v_from IS NULL THEN
    RAISE EXCEPTION 'no tenant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_to = v_from OR NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_to) THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.sub_accounts WHERE id = p_sub_account_id AND account_id = v_from) THEN
    RAISE EXCEPTION 'Sub-account % is not in this Account', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.handovers (account_id, id, client_id, from_account_id, to_account_id, kind, status, preview)
    VALUES (v_from, p_id, p_sub_account_id, v_from, p_to, p_kind, 'open', p_preview),
           (p_to, p_id, p_sub_account_id, v_from, p_to, p_kind, 'open', p_preview);
  INSERT INTO public.activity_log (account_id, sub_account_id, id, principal_kind, principal_id, action, action_class, reason)
    VALUES (p_to, NULL, gen_random_uuid(), 'system', 'handover', 'handovers.start', 'irreversible',
            CASE WHEN p_kind = 'offer' THEN 'Another Account offered a Sub-account to this Account' ELSE 'A Sub-account asked to move to this Account' END);
  RETURN true;
END
$$;

CREATE FUNCTION public.account_handover_status(p_id uuid, p_from_status text, p_to_status text) RETURNS bigint
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_me uuid := tenancy.account_id();
  v_row public.handovers%ROWTYPE;
  v_version bigint;
BEGIN
  SELECT * INTO v_row FROM public.handovers WHERE account_id = v_me AND id = p_id FOR UPDATE;
  IF NOT FOUND OR v_row.status <> p_from_status THEN
    RETURN NULL;
  END IF;
  IF p_to_status = 'cancelled' AND v_row.from_account_id <> v_me AND v_row.kind = 'offer' THEN
    RAISE EXCEPTION 'only the offering side withdraws an offer' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_to_status IN ('moving', 'accepted') AND v_row.to_account_id <> v_me THEN
    RAISE EXCEPTION 'only the receiving side accepts' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.handovers SET status = p_to_status, version = version + 1
    WHERE id = p_id AND account_id IN (v_row.from_account_id, v_row.to_account_id);
  SELECT version INTO v_version FROM public.handovers WHERE account_id = v_me AND id = p_id;
  RETURN v_version;
END
$$;

REVOKE ALL ON FUNCTION public.account_handover_open(uuid, uuid, uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.account_handover_status(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_handover_open(uuid, uuid, uuid, text, jsonb) TO mados_app;
GRANT EXECUTE ON FUNCTION public.account_handover_status(uuid, text, text) TO mados_app;
