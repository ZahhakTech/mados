-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE contacts ALTER COLUMN first_name DROP NOT NULL;
ALTER TABLE contacts DROP CONSTRAINT contacts_first_name_check;
ALTER TABLE contacts ADD CONSTRAINT contacts_first_name_check CHECK (first_name IS NULL OR (btrim(first_name) <> '' AND char_length(first_name) <= 200));
ALTER TABLE contacts ADD CONSTRAINT contacts_identified CHECK (
  erased_at IS NOT NULL OR first_name IS NOT NULL OR btrim(coalesce(last_name, '')) <> '' OR email IS NOT NULL OR phone IS NOT NULL OR handles <> '[]'::jsonb
);
