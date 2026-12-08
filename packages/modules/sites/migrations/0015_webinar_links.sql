-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_webinar_links (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  registrant_id uuid NOT NULL,
  token_hash text NOT NULL,
  device_hash text,
  opened_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, registrant_id) REFERENCES sites_webinar_registrants (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX sites_webinar_links_by_token ON sites_webinar_links (token_hash);

ALTER TABLE sites_webinar_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites_webinar_links FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sites_webinar_links TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sites_webinar_links TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON sites_webinar_links TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_webinar_links', 'moves', 'The watch links of a webinar''s registrants go with them.');

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.sites_webinar_links', 'token_hash', 'The SHA-256 of a watch link''s token, compared with the hash of the token a visitor brings; the token itself is never stored.');
