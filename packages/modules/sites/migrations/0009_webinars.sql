-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_webinar_registrants (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  session_id uuid NOT NULL,
  starts_at timestamptz NOT NULL,
  contact_id uuid,
  email text NOT NULL,
  token_hash text NOT NULL,
  device_hash text,
  opened_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX sites_webinar_registrants_by_token ON sites_webinar_registrants (token_hash);
CREATE UNIQUE INDEX sites_webinar_registrants_once ON sites_webinar_registrants (sub_account_id, project_id, session_id, starts_at, lower(email));
CREATE INDEX sites_webinar_registrants_by_project ON sites_webinar_registrants (sub_account_id, project_id, created_at);

CREATE TABLE sites_webinar_rooms (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  session_id uuid NOT NULL,
  starts_at timestamptz NOT NULL,
  room text NOT NULL,
  status text NOT NULL CHECK (status IN ('live', 'ended')),
  recording boolean NOT NULL DEFAULT false,
  video_id uuid,
  started_by_kind text NOT NULL,
  started_by_id text NOT NULL,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX sites_webinar_rooms_once ON sites_webinar_rooms (sub_account_id, project_id, session_id, starts_at);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sites_webinar_registrants', 'sites_webinar_rooms'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format('CREATE POLICY app_in_scope ON %I TO mados_app USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids())) WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO mados_app', t);
  END LOOP;
END
$$;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_webinar_registrants', 'moves', 'The registrants of the webinars that move go with them.'),
  ('public.sites_webinar_rooms', 'moves', 'The live rooms of the webinars that move go with them.');

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.sites_webinar_registrants', 'token_hash', 'The SHA-256 hash of a personal watch link''s token, compared with the hash of the token a request brings; the token itself is never stored.');
