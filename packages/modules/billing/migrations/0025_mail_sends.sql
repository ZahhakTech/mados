-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE billing.mail_sends (
  account_id uuid NOT NULL,
  mail_id uuid NOT NULL,
  recipient text NOT NULL,
  state text NOT NULL CHECK (state IN ('sending', 'sent', 'waiting', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  retry_at timestamptz,
  error text,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, mail_id, recipient),
  FOREIGN KEY (account_id, mail_id) REFERENCES billing.mail (account_id, id) ON DELETE CASCADE
);
ALTER TABLE billing.mail_sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.mail_sends FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.mail_sends TO mados_migrator USING (true) WITH CHECK (true);
