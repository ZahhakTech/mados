-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE consent_entries ADD COLUMN rehash boolean NOT NULL DEFAULT false;

UPDATE consent_entries SET rehash = true
WHERE destination ? 'email' AND destination->>'email' ~ '[^!-~]';

CREATE INDEX consent_entries_to_rehash ON consent_entries (account_id, id) WHERE rehash;
