-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE wallet.signup_card (
  account_id         uuid NOT NULL REFERENCES public.accounts (id),
  signup_id          uuid NOT NULL,
  provider           text NOT NULL,
  event_id           text NOT NULL,
  payment_account_id uuid NOT NULL,
  provider_token     text NOT NULL,
  brand              text NOT NULL,
  last4              text NOT NULL CHECK (last4 ~ '^[0-9]{4}$'),
  exp_month          int NOT NULL CHECK (exp_month BETWEEN 1 AND 12),
  exp_year           int NOT NULL,
  kept_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, signup_id),
  UNIQUE (account_id, provider, event_id)
);
ALTER TABLE wallet.signup_card ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet.signup_card FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON wallet.signup_card TO mados_migrator USING (true) WITH CHECK (true);

CREATE FUNCTION wallet.signup_card_keep(p_account_id uuid, p_signup uuid, p_provider text, p_event text, p_payment_account uuid, p_card jsonb)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS DISTINCT FROM p_account_id OR t.principal_kind IS DISTINCT FROM 'provider' THEN
    RAISE EXCEPTION 'a sign-up''s card is kept only from the payment provider''s signed event' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_card IS NULL OR jsonb_typeof(p_card) <> 'object'
     OR coalesce(p_card ->> 'token', '') = '' OR coalesce(p_card ->> 'brand', '') = ''
     OR coalesce(p_card ->> 'last4', '') !~ '^[0-9]{4}$'
     OR coalesce(p_card ->> 'expMonth', '') !~ '^([1-9]|1[0-2])$' OR coalesce(p_card ->> 'expYear', '') !~ '^[0-9]{4}$' THEN
    RETURN false;
  END IF;
  INSERT INTO wallet.signup_card (account_id, signup_id, provider, event_id, payment_account_id, provider_token, brand, last4, exp_month, exp_year)
  VALUES (p_account_id, p_signup, p_provider, p_event, p_payment_account, p_card ->> 'token', p_card ->> 'brand', p_card ->> 'last4', (p_card ->> 'expMonth')::int, (p_card ->> 'expYear')::int)
  ON CONFLICT DO NOTHING;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION wallet.signup_card_keep(uuid, uuid, text, text, uuid, jsonb) FROM PUBLIC;

CREATE FUNCTION wallet.signup_card_attach(p_account_id uuid, p_signup uuid, p_sub_account_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_set boolean;
BEGIN
  IF tenancy.account_id() IS DISTINCT FROM p_account_id THEN
    RAISE EXCEPTION 'a sign-up''s card goes only to its own Account''s Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO wallet.billing_card (sub_account_id, account_id, provider, payment_account_id, provider_token, brand, last4, exp_month, exp_year, changed_at)
  SELECT p_sub_account_id, c.account_id, c.provider, c.payment_account_id, c.provider_token, c.brand, c.last4, c.exp_month, c.exp_year, now()
    FROM wallet.signup_card c WHERE c.account_id = p_account_id AND c.signup_id = p_signup
  ON CONFLICT (sub_account_id, account_id) DO NOTHING;
  v_set := FOUND;
  DELETE FROM wallet.signup_card WHERE account_id = p_account_id AND signup_id = p_signup;
  RETURN v_set;
END
$$;
REVOKE ALL ON FUNCTION wallet.signup_card_attach(uuid, uuid, uuid) FROM PUBLIC;

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('wallet.billing_card', 'provider_token', 'The provider''s id for a client''s saved card, which only the provider key of the Payment account it was saved at (never stored here) can charge.'),
  ('wallet.signup_card', 'provider_token', 'The provider''s id for the card a client saved at a Client-plan sign-up, which only the provider key of that Payment account (never stored here) can charge.');
