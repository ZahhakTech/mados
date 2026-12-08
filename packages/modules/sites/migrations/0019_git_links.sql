-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_git_links (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  repository text NOT NULL CHECK (char_length(repository) BETWEEN 1 AND 150),
  branch text NOT NULL CHECK (char_length(branch) BETWEEN 1 AND 40),
  app_id uuid NOT NULL UNIQUE,
  linked_by uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('linked', 'unlinked')),
  token_secret_id uuid,
  connection_id uuid,
  last_commit text CHECK (last_commit IS NULL OR char_length(last_commit) <= 100),
  pushed_version integer,
  synced_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  linked_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, token_secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id),
  CHECK (status <> 'linked' OR token_secret_id IS NOT NULL)
);
CREATE UNIQUE INDEX sites_git_links_one_live ON sites_git_links (sub_account_id, project_id) WHERE status = 'linked';
CREATE INDEX sites_git_links_by_project ON sites_git_links (sub_account_id, project_id, linked_at DESC);

ALTER TABLE sites_git_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites_git_links FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sites_git_links TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sites_git_links TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON sites_git_links TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_git_links', 'moves', 'A project''s repository link, its App and its token go with the project.');

CREATE FUNCTION public.sites_git_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT permissions.caller_may_tool('sites.git.connect') THEN
    RAISE EXCEPTION 'only a caller who may link a repository adds its connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_add(p_id, p_provider, p_ref, p_secret_id, 'sites');
END
$$;
REVOKE ALL ON FUNCTION public.sites_git_connection_add(uuid, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sites_git_connection_add(uuid, text, text, uuid) TO mados_app;

CREATE FUNCTION public.sites_git_connection_change(p_id uuid, p_secret_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT permissions.caller_may_tool('sites.git.disconnect') THEN
    RAISE EXCEPTION 'only a caller who may unlink a repository takes its connection away' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_change(p_id, p_secret_id, 'sites');
END
$$;
REVOKE ALL ON FUNCTION public.sites_git_connection_change(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sites_git_connection_change(uuid, uuid) TO mados_app;
