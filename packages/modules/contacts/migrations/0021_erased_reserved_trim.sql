-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE outbox_reserved_events
   SET principals = '{user,connected-assistant,in-app-assistant,routine,app}'
 WHERE event_type = 'contacts.erased';
