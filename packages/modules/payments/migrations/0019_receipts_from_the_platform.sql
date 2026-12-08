-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO outbox_reserved_events (event_type, principals, consumer, why) VALUES
  ('payments.receipt.due', '{visitor,provider}', 'payments.receipts',
   'Sends the receipt it names to its Contact as the Sub-account: only a payer''s call or the provider''s signed event asks for one this way.');
