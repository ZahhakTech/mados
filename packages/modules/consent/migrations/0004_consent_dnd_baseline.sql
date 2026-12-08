-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DELETE FROM tenancy.move_rules WHERE relation IN ('public.consent_registry_uploads', 'public.consent_registry_numbers');
DROP TABLE consent_registry_numbers;
DROP TABLE consent_registry_uploads;

DROP POLICY app_append ON consent_entries;
DELETE FROM consent_confirmations c USING consent_entries e
  WHERE c.account_id = e.account_id AND c.entry_id = e.id AND e.kind NOT IN ('consent', 'withdrawal', 'carrier-block', 'carrier-unblock');
DELETE FROM consent_entries WHERE kind NOT IN ('consent', 'withdrawal', 'carrier-block', 'carrier-unblock');
ALTER TABLE consent_entries DROP CONSTRAINT consent_entries_kind_check;
ALTER TABLE consent_entries ADD CONSTRAINT consent_entries_kind_check CHECK (kind IN ('consent', 'withdrawal', 'carrier-block', 'carrier-unblock'));
ALTER TABLE consent_entries DROP COLUMN call_type, DROP COLUMN subject, DROP COLUMN opt_out_offered, DROP COLUMN expires_at;

CREATE POLICY app_append ON consent_entries FOR INSERT TO mados_app
  WITH CHECK (
    account_id = tenancy.account_id()
    AND (
      sending_business_id = ANY (tenancy.sub_account_ids())
      OR EXISTS (SELECT 1 FROM sending_business_uses u WHERE u.account_id = consent_entries.account_id AND u.sending_business_id = consent_entries.sending_business_id)
    )
  );

ALTER TABLE sending_businesses DROP COLUMN do_not_call_subscription, DROP COLUMN affiliate_ids;
