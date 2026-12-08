-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO outbox_reserved_events (event_type, principals, consumer, why) VALUES
  ('contacts.erased', '{user,connected-assistant,in-app-assistant,routine,workflow,workflow-ai-step,app}',
   'recovery.contacts_apply, consent.erasures, workflows.enrollments.erase.follow, workflows.triggers.fire, assistant.memory.forget, live-ai-agents.contacts.erased, sites.backend.users.erase-linked, testimonials.erase-linked, calendars.bookings.erased.follow',
   'Erases for good what each module holds of the Contact it names, and a restore erases her again: only contacts.erase raises it, once public.contact_erase erased her in the same transaction.');
