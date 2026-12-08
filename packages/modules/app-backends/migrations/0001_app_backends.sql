-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE app_backends (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  app_id uuid NOT NULL UNIQUE,
  portal_id uuid NOT NULL UNIQUE,
  tables jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(tables) = 'array'),
  functions jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(functions) = 'object'),
  link_to_contacts boolean NOT NULL DEFAULT false,
  app_role jsonb CHECK (app_role IS NULL OR jsonb_typeof(app_role) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  purged_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, project_id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);
CREATE INDEX app_backends_by_app ON app_backends (account_id, app_id);

CREATE TABLE app_backend_users (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 320),
  subject text,
  contact_id uuid,
  status text NOT NULL CHECK (status IN ('pending', 'active', 'removed', 'deleted')),
  confirmed_at timestamptz,
  permission_version bigint NOT NULL DEFAULT 1 CHECK (permission_version > 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES app_backends (sub_account_id, account_id, project_id)
);
CREATE UNIQUE INDEX app_backend_users_email ON app_backend_users (sub_account_id, project_id, lower(email)) WHERE status IN ('pending', 'active');
CREATE INDEX app_backend_users_list ON app_backend_users (sub_account_id, project_id, created_at DESC, id DESC);
CREATE INDEX app_backend_users_contact ON app_backend_users (sub_account_id, contact_id) WHERE contact_id IS NOT NULL;

CREATE TABLE app_backend_rows (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  table_name text NOT NULL CHECK (table_name ~ '^[a-z][a-z0-9_-]{0,62}$'),
  data jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(data) = 'object'),
  owner_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES app_backends (sub_account_id, account_id, project_id),
  FOREIGN KEY (sub_account_id, account_id, owner_id) REFERENCES app_backend_users (sub_account_id, account_id, id)
);
CREATE INDEX app_backend_rows_list ON app_backend_rows (sub_account_id, project_id, table_name, created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX app_backend_rows_owner ON app_backend_rows (sub_account_id, owner_id) WHERE owner_id IS NOT NULL;

CREATE TABLE app_backend_links (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('confirm', 'reset')),
  link_sha256 text UNIQUE CHECK (link_sha256 ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  sent_at timestamptz,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, user_id) REFERENCES app_backend_users (sub_account_id, account_id, id)
);
CREATE INDEX app_backend_links_user ON app_backend_links (sub_account_id, user_id, created_at DESC);

CREATE TABLE app_backend_sessions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  project_id uuid NOT NULL,
  session_sha256 text NOT NULL UNIQUE CHECK (session_sha256 ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, user_id) REFERENCES app_backend_users (sub_account_id, account_id, id)
);
CREATE INDEX app_backend_sessions_user ON app_backend_sessions (sub_account_id, user_id) WHERE ended_at IS NULL;

CREATE TABLE app_backend_sign_in_attempts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  address_sha256 text NOT NULL CHECK (address_sha256 ~ '^[0-9a-f]{64}$'),
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  last_failed_at timestamptz,
  paused_until timestamptz,
  PRIMARY KEY (sub_account_id, account_id, address_sha256),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['app_backends', 'app_backend_users', 'app_backend_rows', 'app_backend_links', 'app_backend_sessions', 'app_backend_sign_in_attempts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON app_backends, app_backend_users, app_backend_rows, app_backend_links, app_backend_sessions, app_backend_sign_in_attempts TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.app_backends', 'moves', 'A project''s backend goes with its project.'),
  ('public.app_backend_users', 'moves', 'The app users of the projects that move.'),
  ('public.app_backend_rows', 'moves', 'The rows of the projects that move.'),
  ('public.app_backend_links', 'moves', 'Links of the app users that move.'),
  ('public.app_backend_sessions', 'dropped', 'Sessions end with a move; app users sign in again.'),
  ('public.app_backend_sign_in_attempts', 'moves', 'Sign-in pauses go with the Sub-account.');
