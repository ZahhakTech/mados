-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE twilio.calls ADD COLUMN records boolean NOT NULL DEFAULT false;
ALTER TABLE twilio.calls ADD COLUMN unrecorded boolean NOT NULL DEFAULT false;
