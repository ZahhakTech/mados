-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE SCHEMA payments;
GRANT USAGE ON SCHEMA payments TO mados_app;

CREATE TABLE payments.accounts (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  id uuid NOT NULL,
  sub_account_id uuid,
  provider text NOT NULL,
  provider_account_id text NOT NULL,
  label text,
  status text NOT NULL CHECK (status IN ('onboarding', 'ready', 'disconnected')),
  requirements text[] NOT NULL DEFAULT '{}',
  losses_carried_by text CHECK (losses_carried_by IN ('provider', 'platform')),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (account_id, id),
  UNIQUE (account_id, provider, provider_account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
CREATE INDEX accounts_by_place ON payments.accounts (account_id, sub_account_id);

CREATE TABLE payments.events (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  payment_account text NOT NULL,
  event_id text NOT NULL,
  sub_account_id uuid,
  provider text NOT NULL,
  type text NOT NULL,
  applied boolean NOT NULL,
  received_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, payment_account, event_id)
);

CREATE TABLE payments.settings (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  prices_include_tax boolean NOT NULL DEFAULT false,
  automatic_tax boolean NOT NULL DEFAULT false,
  reminder_days int[] NOT NULL DEFAULT '{}',
  late_fee_micros bigint CHECK (late_fee_micros >= 0),
  late_fee_currency text,
  late_fee_after_days int,
  retry_days int[] NOT NULL DEFAULT '{1,3,5}',
  retry_then_cancel boolean NOT NULL DEFAULT true,
  methods jsonb NOT NULL DEFAULT '{"invoices":["card"],"links":["card"],"forms":["card"]}',
  guest_checkout boolean NOT NULL DEFAULT true,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);

CREATE TABLE payments.sequences (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('invoice', 'estimate', 'order')),
  last bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (sub_account_id, account_id, kind),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);

CREATE TABLE payments.products (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  description text,
  options jsonb NOT NULL DEFAULT '[]',
  allow_backorders boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  trashed_at timestamptz,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id)
);

CREATE TABLE payments.prices (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  product_id uuid NOT NULL,
  amount_micros bigint NOT NULL CHECK (amount_micros >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  interval text CHECK (interval IN ('day', 'week', 'month', 'year')),
  every int CHECK (every >= 1),
  active boolean NOT NULL DEFAULT true,
  position int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, product_id) REFERENCES payments.products (sub_account_id, account_id, id)
);
CREATE INDEX prices_by_product ON payments.prices (sub_account_id, product_id);

CREATE TABLE payments.variants (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  product_id uuid NOT NULL,
  options jsonb NOT NULL,
  sku text NOT NULL,
  stock int CHECK (stock >= 0),
  price_micros bigint CHECK (price_micros >= 0),
  currency text,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, product_id) REFERENCES payments.products (sub_account_id, account_id, id)
);
CREATE INDEX variants_by_product ON payments.variants (sub_account_id, product_id);

CREATE TABLE payments.tax_rates (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  label text NOT NULL,
  rate_bps int NOT NULL CHECK (rate_bps BETWEEN 0 AND 10000),
  country text,
  city text,
  region text,
  product_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id)
);

CREATE TABLE payments.coupons (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  code text NOT NULL,
  percent_off_bps int CHECK (percent_off_bps BETWEEN 1 AND 10000),
  amount_off_micros bigint CHECK (amount_off_micros > 0),
  currency text,
  product_ids uuid[] NOT NULL DEFAULT '{}',
  starts_at timestamptz,
  ends_at timestamptz,
  max_redemptions int,
  per_customer int,
  duration text NOT NULL CHECK (duration IN ('once', 'repeating', 'forever')),
  cycles int,
  redemptions int NOT NULL DEFAULT 0 CHECK (redemptions >= 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  CHECK ((percent_off_bps IS NULL) <> (amount_off_micros IS NULL))
);
CREATE UNIQUE INDEX coupons_code ON payments.coupons (sub_account_id, account_id, upper(code)) WHERE deleted_at IS NULL;

CREATE TABLE payments.shipping_rates (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  label text NOT NULL,
  countries text[] NOT NULL DEFAULT '{}',
  kind text NOT NULL CHECK (kind IN ('flat', 'weight', 'total', 'pickup')),
  amount_micros bigint CHECK (amount_micros >= 0),
  free_above_micros bigint CHECK (free_above_micros >= 0),
  currency text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id)
);

CREATE TABLE payments.invoices (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  number text NOT NULL,
  kind text NOT NULL DEFAULT 'invoice' CHECK (kind IN ('invoice', 'payment-link', 'proration', 'schedule', 'estimate')),
  contact_id uuid NOT NULL,
  company_id uuid,
  opportunity_id uuid,
  state text NOT NULL CHECK (state IN ('draft', 'sent', 'void')),
  currency text NOT NULL,
  lines jsonb NOT NULL,
  subtotal_micros bigint NOT NULL,
  tax_micros bigint NOT NULL,
  total_micros bigint NOT NULL CHECK (total_micros >= 0),
  paid_micros bigint NOT NULL DEFAULT 0 CHECK (paid_micros >= 0),
  processing_micros bigint NOT NULL DEFAULT 0 CHECK (processing_micros >= 0),
  refunded_micros bigint NOT NULL DEFAULT 0 CHECK (refunded_micros >= 0),
  issued_on date NOT NULL,
  due_on date NOT NULL,
  allow_partial boolean NOT NULL DEFAULT false,
  methods text[] NOT NULL,
  payment_account_id uuid,
  pay_token text NOT NULL,
  terms text,
  sent_at timestamptz,
  last_sent_at timestamptz,
  voided_at timestamptz,
  estimate_id uuid,
  schedule_id uuid,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (pay_token),
  UNIQUE (sub_account_id, account_id, number),
  CHECK (due_on >= issued_on),
  CHECK (paid_micros <= total_micros)
);
CREATE INDEX invoices_by_contact ON payments.invoices (sub_account_id, contact_id);

CREATE TABLE payments.payments (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  provider_payment_id text,
  payment_account_id uuid,
  amount_micros bigint NOT NULL CHECK (amount_micros > 0),
  currency text NOT NULL,
  refunded_micros bigint NOT NULL DEFAULT 0 CHECK (refunded_micros >= 0),
  method text NOT NULL,
  status text NOT NULL CHECK (status IN ('processing', 'succeeded', 'failed')),
  note text,
  failure text,
  contact_id uuid,
  invoice_id uuid,
  order_id uuid,
  subscription_id uuid,
  checkout_id uuid,
  gift_card_id uuid,
  duplicate boolean NOT NULL DEFAULT false,
  imported boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  CHECK (refunded_micros <= amount_micros)
);
CREATE UNIQUE INDEX payments_by_provider ON payments.payments (account_id, payment_account_id, provider_payment_id) WHERE provider_payment_id IS NOT NULL;
CREATE INDEX payments_by_time ON payments.payments (sub_account_id, created_at DESC);

CREATE TABLE payments.refunds (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  payment_id uuid NOT NULL,
  provider_refund_id text,
  payment_account_id uuid,
  amount_micros bigint NOT NULL CHECK (amount_micros > 0),
  currency text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
  reason text,
  failure text,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, payment_id) REFERENCES payments.payments (sub_account_id, account_id, id)
);
CREATE INDEX refunds_by_payment ON payments.refunds (sub_account_id, payment_id);

CREATE TABLE payments.cards (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  payment_account_id uuid NOT NULL,
  provider_token text NOT NULL,
  brand text NOT NULL,
  last4 text NOT NULL CHECK (last4 ~ '^[0-9]{4}$'),
  exp_month int NOT NULL,
  exp_year int NOT NULL,
  agreement_text text NOT NULL,
  agreement_at timestamptz NOT NULL,
  removed_at timestamptz,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id)
);

CREATE TABLE payments.gift_cards (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  code text NOT NULL,
  initial_micros bigint NOT NULL CHECK (initial_micros > 0),
  balance_micros bigint NOT NULL CHECK (balance_micros >= 0),
  currency text NOT NULL,
  contact_id uuid,
  email text,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, code),
  CHECK (balance_micros <= initial_micros)
);

CREATE TABLE payments.links (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  token text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  items jsonb NOT NULL,
  payment_account_id uuid,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id)
);

CREATE TABLE payments.carts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  items jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id)
);

CREATE TABLE payments.checkouts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'paid', 'failed', 'abandoned', 'recovered')),
  email text,
  phone text,
  contact_id uuid,
  customer jsonb NOT NULL DEFAULT '{}',
  items jsonb NOT NULL,
  coupon_code text,
  link_id uuid,
  cart_id uuid,
  payment_account_id uuid,
  order_id uuid,
  subscription_id uuid,
  payment_id uuid,
  failure text,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id)
);
CREATE INDEX checkouts_by_time ON payments.checkouts (sub_account_id, created_at DESC);

CREATE TABLE payments.orders (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  number text NOT NULL,
  contact_id uuid,
  lines jsonb NOT NULL,
  currency text NOT NULL,
  shipping_micros bigint,
  pickup boolean NOT NULL DEFAULT false,
  tax_micros bigint NOT NULL DEFAULT 0,
  discount_micros bigint NOT NULL DEFAULT 0,
  total_micros bigint NOT NULL,
  coupon_code text,
  tracking jsonb,
  payment_account_id uuid,
  subscription_id uuid,
  checkout_id uuid,
  imported boolean NOT NULL DEFAULT false,
  source text,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, number)
);
CREATE INDEX orders_by_time ON payments.orders (sub_account_id, created_at DESC);

CREATE TABLE payments.subscriptions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  price_id uuid NOT NULL,
  quantity int NOT NULL CHECK (quantity >= 1),
  status text NOT NULL CHECK (status IN ('active', 'paused', 'past-due', 'cancelled', 'moving')),
  payment_account_id uuid NOT NULL,
  payment_method_id uuid,
  current_period_end timestamptz NOT NULL,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  resumes_on date,
  coupon_code text,
  moved_to_id uuid,
  move_token text,
  retrying boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id)
);
CREATE INDEX subscriptions_by_account ON payments.subscriptions (sub_account_id, payment_account_id, status);

CREATE TABLE payments.schedules (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  interval text NOT NULL CHECK (interval IN ('week', 'month', 'year')),
  every int NOT NULL CHECK (every >= 1),
  starts_on date NOT NULL,
  time_zone text NOT NULL,
  count int,
  ends_on date,
  lines jsonb NOT NULL,
  channels text[] NOT NULL,
  payment_method_id uuid,
  issued_invoice_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  CHECK (ends_on IS NULL OR ends_on >= starts_on)
);

CREATE TABLE payments.estimates (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  number text NOT NULL,
  state text NOT NULL CHECK (state IN ('draft', 'sent', 'accepted', 'declined')),
  lines jsonb NOT NULL,
  currency text NOT NULL,
  total_micros bigint NOT NULL,
  expires_on date NOT NULL,
  convert_to_invoice boolean NOT NULL,
  recipients jsonb NOT NULL,
  answered_by uuid,
  decline_reason text,
  invoice_id uuid,
  sent_at timestamptz,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, number)
);

CREATE TABLE payments.exports (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('checkouts', 'orders', 'transactions')),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'finished')),
  count int NOT NULL DEFAULT 0,
  file_id uuid,
  params jsonb NOT NULL,
  csv text,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'settings', 'sequences', 'products', 'prices', 'variants', 'tax_rates', 'coupons', 'shipping_rates', 'invoices', 'payments',
    'refunds', 'cards', 'gift_cards', 'links', 'carts', 'checkouts', 'orders', 'subscriptions', 'schedules', 'estimates', 'exports'
  ] LOOP
    EXECUTE format('ALTER TABLE payments.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE payments.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON payments.%I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON payments.%I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON payments.%I TO mados_app', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['accounts', 'events'] LOOP
    EXECUTE format('ALTER TABLE payments.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE payments.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON payments.%I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON payments.%I TO mados_app
         USING (account_id = tenancy.account_id()
                AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)))
         WITH CHECK (account_id = tenancy.account_id()
                AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)))',
      t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON payments.%I TO mados_app', t);
  END LOOP;
END
$$;
