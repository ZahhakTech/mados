-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE link_hits DROP CONSTRAINT link_hits_via_check;
ALTER TABLE link_hits ADD CONSTRAINT link_hits_via_check CHECK (via IN ('click', 'scan', 'save'));

CREATE TABLE link_cards (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  link_id uuid NOT NULL,
  user_id uuid,
  is_on boolean NOT NULL DEFAULT true,
  show text[] NOT NULL DEFAULT '{}',
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  title text CHECK (title IS NULL OR char_length(title) BETWEEN 1 AND 200),
  phone text CHECK (phone IS NULL OR char_length(phone) BETWEEN 3 AND 32),
  email text CHECK (email IS NULL OR char_length(email) BETWEEN 3 AND 320),
  website text CHECK (website IS NULL OR char_length(website) BETWEEN 1 AND 2048),
  address text CHECK (address IS NULL OR char_length(address) BETWEEN 1 AND 500),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, link_id) REFERENCES links (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX link_cards_user ON link_cards (sub_account_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX link_cards_business ON link_cards (sub_account_id) WHERE user_id IS NULL;
CREATE UNIQUE INDEX link_cards_link ON link_cards (sub_account_id, link_id);

CREATE TABLE link_wallet_passes (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  link_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('ios', 'android')),
  url text NOT NULL CHECK (char_length(url) BETWEEN 1 AND 4096),
  organization text NOT NULL CHECK (char_length(organization) BETWEEN 1 AND 200),
  logo_url text CHECK (logo_url IS NULL OR char_length(logo_url) BETWEEN 1 AND 4096),
  voided boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, link_id) REFERENCES links (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX link_wallet_passes_one ON link_wallet_passes (sub_account_id, link_id, platform);

ALTER TABLE link_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE link_cards FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON link_cards TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON link_cards TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON link_cards TO mados_app;

ALTER TABLE link_wallet_passes ENABLE ROW LEVEL SECURITY;
ALTER TABLE link_wallet_passes FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON link_wallet_passes TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON link_wallet_passes TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON link_wallet_passes TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.link_cards', 'moves', 'The business cards of the Sub-accounts that move.'),
  ('public.link_wallet_passes', 'moves', 'The wallet passes of the links that move.');
