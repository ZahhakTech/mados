-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION payments.page_expiry() RETURNS timestamptz
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT now() + make_interval(days => 29) $$;
REVOKE ALL ON FUNCTION payments.page_expiry() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.page_expiry() TO mados_app;

ALTER TABLE payments.card_links ALTER COLUMN created_at SET DEFAULT clock_timestamp();
ALTER TABLE payments.card_links ALTER COLUMN expires_at SET DEFAULT payments.page_expiry();

REVOKE INSERT, UPDATE ON payments.card_links FROM mados_app;
GRANT INSERT (sub_account_id, account_id, id, contact_id, payment_account_id, provider_setup_id, token, agreement_text, subscription_id, subscription_change)
  ON payments.card_links TO mados_app;
GRANT UPDATE (deleted_at, version) ON payments.card_links TO mados_app;

CREATE FUNCTION payments.card_link_agree(p_token text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL OR NOT (t.principal_kind = 'visitor' OR permissions.caller_may('payments', 'create')) THEN
    RAISE EXCEPTION 'only the Contact on a card link, or staff who may take payments, agree to it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE payments.card_links l SET agreed_at = now(), version = l.version + 1
   WHERE l.sub_account_id = t.sub_account_id AND l.account_id = t.account_id AND l.token = p_token
     AND l.card_id IS NULL AND l.deleted_at IS NULL;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION payments.card_link_agree(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.card_link_agree(text) TO mados_app;

CREATE FUNCTION payments.card_link_saved(p_link uuid, p_card uuid) RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'provider' OR t.principal_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'a card is saved on a link only by the payment provider''s signed event' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE payments.card_links l SET card_id = p_card, version = l.version + 1
   WHERE l.account_id = t.account_id AND l.sub_account_id = ANY (tenancy.sub_account_ids()) AND l.id = p_link
     AND l.card_id IS NULL AND l.agreed_at IS NOT NULL AND l.deleted_at IS NULL
     AND EXISTS (
       SELECT 1 FROM tenancy.provider_connections c
        JOIN payments.accounts a ON a.account_id = c.account_id AND a.id = l.payment_account_id
        WHERE c.account_id = t.account_id AND c.id = t.principal_id::uuid AND c.revoked_at IS NULL
          AND c.provider = a.provider AND c.ref = a.id::text)
     AND EXISTS (
       SELECT 1 FROM payments.cards k
        WHERE k.sub_account_id = l.sub_account_id AND k.account_id = l.account_id AND k.id = p_card
          AND k.contact_id = l.contact_id AND k.payment_account_id = l.payment_account_id AND k.deleted_at IS NULL);
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION payments.card_link_saved(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.card_link_saved(uuid, uuid) TO mados_app;
