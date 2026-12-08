-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE activity_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE activity_log FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON activity_log TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON activity_log TO mados_app
  USING (account_id = tenancy.account_id() AND (
    sub_account_id = ANY (tenancy.sub_account_ids())
    OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)))
  WITH CHECK (account_id = tenancy.account_id() AND (
    sub_account_id = ANY (tenancy.sub_account_ids())
    OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)));
GRANT SELECT, INSERT ON activity_log TO mados_app;

ALTER TABLE activity_log_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE activity_log_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON activity_log_lines TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON activity_log_lines TO mados_app
  USING (account_id = tenancy.account_id() AND (
    sub_account_id = ANY (tenancy.sub_account_ids())
    OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)))
  WITH CHECK (account_id = tenancy.account_id() AND (
    sub_account_id = ANY (tenancy.sub_account_ids())
    OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)));
GRANT SELECT, INSERT ON activity_log_lines TO mados_app;

ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_events FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON outbox_events TO mados_migrator USING (true) WITH CHECK (true);

ALTER TABLE outbox_relay_positions ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_relay_positions FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON outbox_relay_positions TO mados_migrator USING (true) WITH CHECK (true);

ALTER TABLE outbox_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON outbox_receipts TO mados_migrator USING (true) WITH CHECK (true);
