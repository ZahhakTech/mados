-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE client_plan_pending_seat_renewals (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  payment_account_id uuid NOT NULL,
  period_end timestamptz NOT NULL,
  desired_seats integer NOT NULL CHECK (desired_seats > 0),
  failure text NOT NULL CHECK (failure IN ('unavailable', 'refused', 'unsupported')),
  attempts integer NOT NULL CHECK (attempts > 0),
  PRIMARY KEY (sub_account_id, account_id, subscription_id),
  FOREIGN KEY (sub_account_id, account_id, subscription_id)
    REFERENCES plan_subscriptions (sub_account_id, account_id, id) ON UPDATE CASCADE ON DELETE CASCADE
);
ALTER TABLE client_plan_pending_seat_renewals ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_plan_pending_seat_renewals FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON client_plan_pending_seat_renewals TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY job_in_business ON client_plan_pending_seat_renewals TO mados_app
  USING (tenancy.principal_kind() = 'system' AND account_id = tenancy.account_id() AND sub_account_id = tenancy.sub_account_id())
  WITH CHECK (tenancy.principal_kind() = 'system' AND account_id = tenancy.account_id() AND sub_account_id = tenancy.sub_account_id());
CREATE POLICY signed_payment_read ON client_plan_pending_seat_renewals FOR SELECT TO mados_app
  USING (tenancy.principal_kind() = 'provider' AND account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE, DELETE ON client_plan_pending_seat_renewals TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.client_plan_pending_seat_renewals', 'stays', 'A pending renewal belongs to the selling Account and its original provider subscription.');
