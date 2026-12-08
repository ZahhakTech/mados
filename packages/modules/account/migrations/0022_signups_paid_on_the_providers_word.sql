-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO outbox_reserved_events (event_type, principals, consumer, why) VALUES
  ('client-plans.signup.paid', '{provider}', 'account.plan-setup',
   'Sets a sign-up up as the Client plan''s own principal, with its set-up Role: only the provider''s signed payment says a sign-up was paid.');
