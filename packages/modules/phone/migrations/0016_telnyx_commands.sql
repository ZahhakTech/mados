-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE phone.telnyx_commands (
  account_id uuid NOT NULL,
  sub_account_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  outcome text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending','sent','refused')),
  provider_ref text,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts(id, account_id) ON DELETE CASCADE
);
ALTER TABLE phone.telnyx_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE phone.telnyx_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON phone.telnyx_commands TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON phone.telnyx_commands FROM PUBLIC, mados_app;

CREATE TABLE phone.telnyx_call_legs (
  account_id uuid NOT NULL,
  sub_account_id uuid NOT NULL,
  application_id text NOT NULL,
  leg_id text NOT NULL,
  number_id uuid NOT NULL,
  control_ref text NOT NULL,
  call_id uuid,
  answered_at timestamptz,
  voicemail boolean NOT NULL DEFAULT false,
  PRIMARY KEY (application_id, leg_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts(id, account_id) ON DELETE CASCADE
);
ALTER TABLE phone.telnyx_call_legs ENABLE ROW LEVEL SECURITY;
ALTER TABLE phone.telnyx_call_legs FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON phone.telnyx_call_legs TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON phone.telnyx_call_legs FROM PUBLIC, mados_app;
