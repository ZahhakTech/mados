-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE membership_members ADD COLUMN sign_in_email text CHECK (sign_in_email IS NULL OR (sign_in_email = lower(sign_in_email) AND length(sign_in_email) <= 320));

CREATE INDEX membership_members_sign_in_email ON membership_members (sub_account_id, sign_in_email) WHERE sign_in_email IS NOT NULL;
