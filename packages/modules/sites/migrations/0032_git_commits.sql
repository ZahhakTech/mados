-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_git_commits (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  commit text NOT NULL CHECK (char_length(commit) BETWEEN 1 AND 100),
  repository text NOT NULL CHECK (char_length(repository) BETWEEN 1 AND 150),
  came_from text NOT NULL CHECK (came_from IN ('repository', 'site')),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, project_id, version, commit),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);

ALTER TABLE sites_git_commits ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites_git_commits FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sites_git_commits TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sites_git_commits TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT ON sites_git_commits TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_git_commits', 'moves', 'Which commit each version of a project is goes with the project''s versions.');
