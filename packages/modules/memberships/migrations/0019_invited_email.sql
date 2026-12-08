-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE membership_members ADD COLUMN invited_email text CHECK (invited_email IS NULL OR (invited_email = lower(invited_email) AND length(invited_email) <= 320));

DO $$
BEGIN
  IF to_regclass('public.contacts') IS NOT NULL THEN
    UPDATE membership_members m
       SET invited_email = lower(trim(c.email))
      FROM contacts c
     WHERE c.sub_account_id = m.sub_account_id AND c.account_id = m.account_id AND c.id = m.contact_id
       AND m.subject IS NULL AND m.sign_in_email IS NULL AND m.status IN ('invited', 'active')
       AND c.email IS NOT NULL AND trim(c.email) <> '' AND length(trim(c.email)) <= 320;
  END IF;
END
$$;
