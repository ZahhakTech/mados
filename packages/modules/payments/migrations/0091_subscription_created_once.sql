-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.subscriptions ADD COLUMN created_told_at timestamptz;
GRANT INSERT (created_told_at), UPDATE (created_told_at) ON payments.subscriptions TO mados_app;

INSERT INTO outbox_reserved_events (event_type, principals, consumer, why) VALUES
  ('payments.subscription.created', '{user,connected-assistant,in-app-assistant,routine,workflow,app,visitor,provider}', 'workflows.triggers.fire',
   'Starts the workflows listening for a new subscription on the Contact it names: only Payments'' own create, checkout, upsell and settle raise it, once per subscription.');
