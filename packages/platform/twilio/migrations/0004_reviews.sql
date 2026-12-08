-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE twilio.reviews (
  ref text PRIMARY KEY,
  account_sid text NOT NULL CHECK (account_sid ~ '^AC[0-9a-f]{32}$'),
  kind text NOT NULL CHECK (kind IN ('a2p-brand', 'a2p-campaign', 'toll-free', 'regulatory-bundle', 'port')),
  asked_as text NOT NULL,
  resources jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reason text,
  reported boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  checked_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX reviews_asked ON twilio.reviews (account_sid, kind, asked_as);
CREATE INDEX reviews_pending ON twilio.reviews (checked_at) WHERE status = 'pending' OR NOT reported;

ALTER TABLE twilio.reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE twilio.reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON twilio.reviews TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON twilio.reviews FROM PUBLIC;
