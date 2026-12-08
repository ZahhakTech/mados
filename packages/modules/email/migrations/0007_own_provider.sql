-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE email_messages ADD COLUMN own_provider text CHECK (own_provider IN ('mailgun', 'sendgrid', 'amazon-ses'));
ALTER TABLE email_messages ADD COLUMN own_provider_id uuid;
ALTER TABLE email_messages ADD CONSTRAINT email_messages_own_provider CHECK ((via = 'own-provider') = (own_provider IS NOT NULL AND own_provider_id IS NOT NULL));
