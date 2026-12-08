-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

-- contract: none it widens the kind check: every kind the release before writes still passes, and that release never reads a caller-id row
ALTER TABLE twilio.reviews DROP CONSTRAINT reviews_kind_check;
ALTER TABLE twilio.reviews ADD CONSTRAINT reviews_kind_check CHECK (kind IN ('a2p-brand', 'a2p-campaign', 'toll-free', 'regulatory-bundle', 'port', 'caller-id'));
