-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO activity_secret_fields (record_kind, field, why) VALUES
  ('email-mailbox', 'credential_ref', 'The mail-sync service''s reference to a mailbox''s credentials: whoever holds it can ask for the mailbox.');
SELECT activity_hide_secret_fields('email-mailbox');
