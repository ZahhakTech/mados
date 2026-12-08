-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE affiliate_programs (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  product_ids uuid[] NOT NULL DEFAULT '{}',
  offer_ids uuid[] NOT NULL DEFAULT '{}',
  commission jsonb NOT NULL CHECK (jsonb_typeof(commission) = 'object'),
  duration jsonb NOT NULL CHECK (jsonb_typeof(duration) = 'object'),
  referral_window_days integer NOT NULL CHECK (referral_window_days BETWEEN 1 AND 365),
  landing_url text CHECK (landing_url IS NULL OR char_length(landing_url) BETWEEN 1 AND 2048),
  waiting_days integer NOT NULL CHECK (waiting_days BETWEEN 0 AND 365),
  levels jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(levels) = 'array'),
  rate_steps jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(rate_steps) = 'array'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id)
);
CREATE INDEX affiliate_programs_list ON affiliate_programs (sub_account_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;

CREATE TABLE affiliates (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  program_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  ref_token text NOT NULL UNIQUE CHECK (ref_token ~ '^[A-Za-z0-9_-]{22,64}$'),
  coupon text CHECK (coupon IS NULL OR char_length(coupon) BETWEEN 1 AND 64),
  parent_affiliate_id uuid,
  status text NOT NULL CHECK (status IN ('active', 'paused', 'removed')),
  payout_email text CHECK (payout_email IS NULL OR char_length(payout_email) BETWEEN 3 AND 320),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, program_id) REFERENCES affiliate_programs (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, parent_affiliate_id) REFERENCES affiliates (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX affiliates_one_per_program ON affiliates (sub_account_id, program_id, contact_id) WHERE status <> 'removed' AND deleted_at IS NULL;
CREATE UNIQUE INDEX affiliates_coupon ON affiliates (sub_account_id, lower(coupon)) WHERE coupon IS NOT NULL AND status <> 'removed' AND deleted_at IS NULL;
CREATE INDEX affiliates_contact ON affiliates (sub_account_id, contact_id);
CREATE INDEX affiliates_program ON affiliates (sub_account_id, program_id, created_at DESC);

CREATE TABLE affiliate_referrals (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  affiliate_id uuid NOT NULL,
  contact_id uuid,
  email_hash text CHECK (email_hash IS NULL OR email_hash ~ '^[0-9a-f]{64}$'),
  source text NOT NULL CHECK (source IN ('link', 'coupon', 'manual')),
  at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, id),
  CHECK (contact_id IS NOT NULL OR email_hash IS NOT NULL),
  FOREIGN KEY (sub_account_id, account_id, affiliate_id) REFERENCES affiliates (sub_account_id, account_id, id)
);
CREATE INDEX affiliate_referrals_contact ON affiliate_referrals (sub_account_id, contact_id, at DESC) WHERE contact_id IS NOT NULL;
CREATE INDEX affiliate_referrals_email ON affiliate_referrals (sub_account_id, email_hash, at DESC) WHERE email_hash IS NOT NULL;

CREATE TABLE affiliate_clicks (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  affiliate_id uuid NOT NULL,
  via text NOT NULL CHECK (via IN ('ref', 'join')),
  scanner boolean NOT NULL,
  at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, affiliate_id) REFERENCES affiliates (sub_account_id, account_id, id)
);
CREATE INDEX affiliate_clicks_affiliate ON affiliate_clicks (sub_account_id, affiliate_id, at DESC);
CREATE INDEX affiliate_referrals_affiliate ON affiliate_referrals (sub_account_id, affiliate_id, at DESC);

CREATE TABLE affiliate_payouts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  affiliate_id uuid NOT NULL,
  amount_micros bigint NOT NULL CHECK (amount_micros > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  method text NOT NULL CHECK (method IN ('provider', 'outside')),
  status text NOT NULL CHECK (status IN ('pending', 'paid', 'failed')),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 1000),
  payment_account_id uuid,
  provider_payout_id text,
  note text CHECK (note IS NULL OR char_length(note) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, affiliate_id) REFERENCES affiliates (sub_account_id, account_id, id)
);
CREATE INDEX affiliate_payouts_affiliate ON affiliate_payouts (sub_account_id, affiliate_id, created_at DESC);

CREATE TABLE affiliate_commissions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  affiliate_id uuid NOT NULL,
  program_id uuid NOT NULL,
  level integer NOT NULL CHECK (level BETWEEN 1 AND 10),
  customer_contact_id uuid,
  payment_id uuid,
  sale_key text NOT NULL CHECK (char_length(sale_key) BETWEEN 1 AND 300),
  sale_micros bigint NOT NULL CHECK (sale_micros >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  rate jsonb NOT NULL CHECK (jsonb_typeof(rate) = 'object'),
  commission_micros bigint NOT NULL CHECK (commission_micros >= 0),
  status text NOT NULL CHECK (status IN ('earned', 'paid', 'reversed')),
  earned_at timestamptz NOT NULL,
  payable_at timestamptz NOT NULL,
  reversed_at timestamptz,
  reversed_micros bigint NOT NULL DEFAULT 0 CHECK (reversed_micros >= 0 AND reversed_micros <= commission_micros),
  payout_id uuid,
  description text CHECK (description IS NULL OR char_length(description) <= 500),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, sale_key, level),
  FOREIGN KEY (sub_account_id, account_id, affiliate_id) REFERENCES affiliates (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, payout_id) REFERENCES affiliate_payouts (sub_account_id, account_id, id)
);
CREATE INDEX affiliate_commissions_affiliate ON affiliate_commissions (sub_account_id, affiliate_id, earned_at DESC);
CREATE INDEX affiliate_commissions_payment ON affiliate_commissions (sub_account_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX affiliate_commissions_payout ON affiliate_commissions (sub_account_id, payout_id) WHERE payout_id IS NOT NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['affiliate_programs', 'affiliates', 'affiliate_referrals', 'affiliate_clicks', 'affiliate_payouts', 'affiliate_commissions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format('CREATE POLICY app_in_scope ON %I TO mados_app USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids())) WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO mados_app', t);
  END LOOP;
END $$;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.affiliate_programs', 'moves', 'The affiliate programs of the Sub-accounts that move.'),
  ('public.affiliates', 'moves', 'The affiliates enrolled in the programs that move.'),
  ('public.affiliate_referrals', 'moves', 'The customers the affiliates that move referred.'),
  ('public.affiliate_clicks', 'moves', 'The openings of the referral links of the affiliates that move.'),
  ('public.affiliate_payouts', 'moves', 'What was paid to the affiliates that move.'),
  ('public.affiliate_commissions', 'moves', 'What the affiliates that move earned and are owed.');
