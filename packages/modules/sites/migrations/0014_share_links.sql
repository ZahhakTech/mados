-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_shares (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  token_hash bytea NOT NULL CHECK (octet_length(token_hash) = 32),
  is_on boolean NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CHECK (deleted_at IS NULL OR NOT is_on),
  PRIMARY KEY (sub_account_id, account_id, project_id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX sites_shares_by_token ON sites_shares (token_hash);

ALTER TABLE sites_shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites_shares FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sites_shares TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sites_shares TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON sites_shares TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_shares', 'moves', 'A project''s share link goes with the project.');

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.sites_shares', 'token_hash', 'The SHA-256 hash of a share link''s token, compared with the hash of the token a copier brings; the token itself is never stored.');

CREATE FUNCTION public.sites_share_open(p_token text) RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_share public.sites_shares%ROWTYPE;
  v_name text;
  v_type text;
  v_files jsonb;
  v_forms jsonb;
BEGIN
  IF NOT permissions.caller_may_tool('sites.projects.copy') THEN
    RAISE EXCEPTION 'only a caller who may copy a project opens a share link' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_token IS NULL OR length(p_token) NOT BETWEEN 40 AND 200 THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_share FROM public.sites_shares WHERE token_hash = sha256(convert_to(p_token, 'UTF8'));
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF NOT v_share.is_on THEN
    RETURN jsonb_build_object('on', false);
  END IF;
  SELECT p.name, p.type, v.files INTO v_name, v_type, v_files
    FROM public.sites_projects p
    JOIN public.sites_versions v ON v.sub_account_id = p.sub_account_id AND v.account_id = p.account_id AND v.project_id = p.id AND v.version = p.draft_version
   WHERE p.sub_account_id = v_share.sub_account_id AND p.account_id = v_share.account_id AND p.id = v_share.project_id
     AND p.deleted_at IS NULL AND p.purged_at IS NULL AND (p.purge_at IS NULL OR p.purge_at > now());
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'kind', f.kind, 'name', f.name, 'draft', f.draft)), '[]'::jsonb) INTO v_forms
    FROM public.sites_forms f
    JOIN public.sites_projects fp ON fp.sub_account_id = f.sub_account_id AND fp.account_id = f.account_id AND fp.id = f.project_id
   WHERE f.sub_account_id = v_share.sub_account_id AND f.account_id = v_share.account_id
     AND fp.deleted_at IS NULL AND fp.purged_at IS NULL
     AND strpos(v_files::text, f.id::text) > 0;
  RETURN jsonb_build_object('on', true, 'name', v_name, 'type', v_type, 'files', v_files, 'forms', v_forms);
END
$$;
REVOKE ALL ON FUNCTION public.sites_share_open(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sites_share_open(text) TO mados_app;
