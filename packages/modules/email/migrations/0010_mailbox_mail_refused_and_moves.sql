-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE email_mailbox_mail ADD COLUMN refused text CHECK (refused IS NULL OR length(refused) <= 500);

ALTER TABLE email_mailbox_mail DROP CONSTRAINT email_mailbox_mail_sub_account_id_account_id_mailbox_id_fkey;
ALTER TABLE email_mailbox_mail ADD CONSTRAINT email_mailbox_mail_mailbox
  FOREIGN KEY (sub_account_id, account_id, mailbox_id) REFERENCES email_mailboxes (sub_account_id, account_id, id) ON DELETE CASCADE;
