-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE wallet.ledger_account ADD CONSTRAINT ledger_account_tenant_id UNIQUE (account_id, id);

ALTER TABLE wallet.balance_row ADD CONSTRAINT balance_row_tenant_id UNIQUE (account_id, id);
ALTER TABLE wallet.balance_row DROP CONSTRAINT balance_row_available_account_id_fkey;
ALTER TABLE wallet.balance_row ADD CONSTRAINT balance_row_available_account_fkey
  FOREIGN KEY (account_id, available_account_id) REFERENCES wallet.ledger_account (account_id, id);
ALTER TABLE wallet.balance_row DROP CONSTRAINT balance_row_reserved_account_id_fkey;
ALTER TABLE wallet.balance_row ADD CONSTRAINT balance_row_reserved_account_fkey
  FOREIGN KEY (account_id, reserved_account_id) REFERENCES wallet.ledger_account (account_id, id);

ALTER TABLE wallet.reservation ADD CONSTRAINT reservation_tenant_id UNIQUE (sub_account_id, account_id, id);

ALTER TABLE wallet.permit ADD CONSTRAINT permit_tenant_id UNIQUE (sub_account_id, account_id, id);
ALTER TABLE wallet.permit DROP CONSTRAINT permit_reservation_id_fkey;
ALTER TABLE wallet.permit ADD CONSTRAINT permit_reservation_fkey
  FOREIGN KEY (sub_account_id, account_id, reservation_id) REFERENCES wallet.reservation (sub_account_id, account_id, id);

ALTER TABLE wallet.usage_event ADD CONSTRAINT usage_event_tenant_id UNIQUE (sub_account_id, account_id, id);
ALTER TABLE wallet.usage_event DROP CONSTRAINT usage_event_reservation_id_fkey;
ALTER TABLE wallet.usage_event ADD CONSTRAINT usage_event_reservation_fkey
  FOREIGN KEY (sub_account_id, account_id, reservation_id) REFERENCES wallet.reservation (sub_account_id, account_id, id);

ALTER TABLE wallet.deferred_charge ADD CONSTRAINT deferred_charge_tenant_id UNIQUE (sub_account_id, account_id, usage_event_id);
ALTER TABLE wallet.deferred_charge DROP CONSTRAINT deferred_charge_usage_event_id_fkey;
ALTER TABLE wallet.deferred_charge ADD CONSTRAINT deferred_charge_usage_event_fkey
  FOREIGN KEY (sub_account_id, account_id, usage_event_id) REFERENCES wallet.usage_event (sub_account_id, account_id, id);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'ledger_account', 'transfer', 'line', 'balance_row', 'row_change', 'reservation', 'permit',
    'usage_event', 'deferred_charge', 'price_book', 'agency_price', 'reconciliation_open', 'internal_alert'
  ] LOOP
    EXECUTE format('ALTER TABLE wallet.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE wallet.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON wallet.%I TO mados_migrator USING (true) WITH CHECK (true)', t);
  END LOOP;
END
$$;

GRANT USAGE ON SCHEMA wallet TO mados_app;

CREATE POLICY app_in_scope ON wallet.balance_row FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND (
    sub_account_id = ANY (tenancy.sub_account_ids())
    OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)));
GRANT SELECT ON wallet.balance_row TO mados_app;

CREATE POLICY app_in_scope ON wallet.reservation FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT ON wallet.reservation TO mados_app;

CREATE POLICY app_in_scope ON wallet.permit FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT ON wallet.permit TO mados_app;

CREATE POLICY app_in_scope ON wallet.usage_event FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT ON wallet.usage_event TO mados_app;

CREATE POLICY app_in_scope ON wallet.deferred_charge FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT ON wallet.deferred_charge TO mados_app;

CREATE POLICY app_own_account ON wallet.agency_price FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id());
GRANT SELECT ON wallet.agency_price TO mados_app;
