-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO outbox_reserved_events (event_type, principals, consumer, why) VALUES
  ('payments.account-sale.paid', '{provider}', 'snapshots.purchase-imports',
   'Imports a bought Snapshot as the platform into the buyer Account the event names: only the provider''s signed payment says a sale was paid.');
