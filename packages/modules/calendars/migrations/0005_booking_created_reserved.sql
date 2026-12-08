-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO outbox_reserved_events (event_type, principals, consumer, why) VALUES
  ('calendars.booking.created', '{user,connected-assistant,in-app-assistant,routine,workflow,app,operator,import,visitor}', 'calendars.confirmations',
   'Sends a new booking''s confirmations as the Sub-account: only Calendars'' booking tool raises it, and each confirmation goes once per booking.');
