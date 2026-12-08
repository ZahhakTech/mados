-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $migration$
DECLARE
  v_columns text;
BEGIN
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO v_columns
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'payments.subscriptions'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> 'card_token';
  REVOKE INSERT, UPDATE ON payments.subscriptions FROM mados_app;
  EXECUTE format('GRANT INSERT (%s), UPDATE (%s) ON payments.subscriptions TO mados_app', v_columns, v_columns);
END
$migration$;

CREATE FUNCTION payments.subscription_card_token(p_subscription uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_token text;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL OR NOT (permissions.caller_may('payments', 'edit') OR t.principal_kind = 'provider') THEN
    RAISE EXCEPTION 'a subscription''s card link is kept by its renewal and the provider''s word' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE payments.subscriptions s
     SET card_token = (
           SELECT l.token FROM payments.card_links l
            WHERE l.sub_account_id = s.sub_account_id AND l.account_id = s.account_id
              AND l.subscription_id = s.id AND l.subscription_change = 'card'
              AND l.contact_id = s.contact_id AND l.payment_account_id = s.payment_account_id
              AND l.card_id IS NULL AND l.deleted_at IS NULL AND l.expires_at > now()
            ORDER BY l.created_at DESC, l.id DESC LIMIT 1)
   WHERE s.sub_account_id = t.sub_account_id AND s.account_id = t.account_id AND s.id = p_subscription
  RETURNING s.card_token INTO v_token;
  RETURN v_token;
END
$$;
REVOKE ALL ON FUNCTION payments.subscription_card_token(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.subscription_card_token(uuid) TO mados_app;
