-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE SCHEMA billing;
GRANT USAGE ON SCHEMA billing TO mados_app;

CREATE TABLE billing.accounts (
  account_id uuid PRIMARY KEY REFERENCES public.accounts (id),
  subscription_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'none' CHECK (status IN ('none', 'trialing', 'active', 'past_due', 'ended')),
  plan_id text,
  started_at timestamptz,
  trial_started_at timestamptz,
  trial_ends_at timestamptz,
  trial_used boolean NOT NULL DEFAULT false,
  anchor timestamptz,
  period_start timestamptz,
  period_end timestamptz,
  allowance int NOT NULL DEFAULT 0 CHECK (allowance >= 0),
  cancel_at timestamptz,
  card jsonb,
  card_ref text,
  details jsonb NOT NULL DEFAULT '{"name": null, "email": null, "address": null, "taxId": null}',
  credit_micros bigint NOT NULL DEFAULT 0 CHECK (credit_micros >= 0),
  currency text NOT NULL DEFAULT 'USD',
  past_due_since timestamptz,
  suspends_at timestamptz,
  due_at timestamptz,
  next_number int NOT NULL DEFAULT 1,
  version bigint NOT NULL DEFAULT 1,
  details_version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL
);
CREATE INDEX accounts_due ON billing.accounts (due_at) WHERE due_at IS NOT NULL;

CREATE TABLE billing.invoices (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  id uuid NOT NULL,
  number text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('renewal', 'start', 'proration', 'last')),
  period_key text,
  status text NOT NULL CHECK (status IN ('open', 'paid', 'void')),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  issued_at timestamptz NOT NULL,
  lines jsonb NOT NULL,
  currency text NOT NULL,
  subtotal_micros bigint NOT NULL,
  tax_micros bigint NOT NULL,
  total_micros bigint NOT NULL,
  billed_to jsonb NOT NULL,
  attempts jsonb NOT NULL DEFAULT '[]',
  first_failed_at timestamptz,
  next_attempt_at timestamptz,
  paid_at timestamptz,
  payment_id text,
  paid_with jsonb,
  receipt_id uuid,
  PRIMARY KEY (account_id, id),
  UNIQUE (account_id, number)
);
CREATE UNIQUE INDEX invoices_once_per_period ON billing.invoices (account_id, period_key) WHERE period_key IS NOT NULL;
CREATE INDEX invoices_by_issue ON billing.invoices (account_id, issued_at DESC, id DESC);

CREATE TABLE billing.activity (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  period_start timestamptz NOT NULL,
  sub_account_id uuid NOT NULL,
  first_at timestamptz NOT NULL,
  first_activity text NOT NULL,
  PRIMARY KEY (account_id, period_start, sub_account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);

CREATE TABLE billing.mail (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  id uuid NOT NULL,
  recipients text[] NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  PRIMARY KEY (account_id, id)
);
CREATE INDEX mail_unsent ON billing.mail (created_at) WHERE sent_at IS NULL;

CREATE TABLE billing.cursor (
  id int PRIMARY KEY CHECK (id = 1),
  at timestamptz NOT NULL
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['accounts', 'invoices', 'activity', 'mail'] LOOP
    EXECUTE format('ALTER TABLE billing.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE billing.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON billing.%I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_own_account ON billing.%I TO mados_app
         USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id())',
      t);
  END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE ON billing.accounts, billing.invoices, billing.mail TO mados_app;
GRANT SELECT ON billing.activity TO mados_app;

ALTER TABLE billing.cursor ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.cursor FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.cursor TO mados_migrator USING (true) WITH CHECK (true);

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('billing.*', 'stays', 'What an Account paid us, and which of its Sub-accounts were active when, stays in its own books.');
