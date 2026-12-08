-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO outbox_reserved_events (event_type, principals, consumer, why) VALUES
  ('calendars.booking.payment-paid', '{visitor,provider}', 'calendars.confirmations',
   'Sends a held booking''s confirmations as the Sub-account once its payment booked it: only the payer''s call or the provider''s signed event says it was paid.');
