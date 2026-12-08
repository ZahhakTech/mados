-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE snapshots (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  latest_version integer NOT NULL CHECK (latest_version >= 1),
  source_kind text NOT NULL CHECK (source_kind IN ('own', 'shared', 'purchased', 'starter')),
  source_name text,
  protected boolean NOT NULL DEFAULT false,
  deleted_at timestamptz,
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id)
);

CREATE TABLE snapshot_versions (
  account_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  id uuid NOT NULL,
  from_sub_account_id uuid,
  choice jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(choice) = 'array'),
  items jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(items) = 'array'),
  bindings jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(bindings) = 'array'),
  counts jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(counts) = 'object'),
  content jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(content) = 'array'),
  deleted_at timestamptz,
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, snapshot_id, version),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, snapshot_id) REFERENCES snapshots (account_id, id)
);

CREATE TABLE snapshot_jobs (
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('apply', 'update')),
  snapshot_id uuid,
  starter_id text,
  version integer,
  status text NOT NULL CHECK (status IN ('running', 'paused', 'finished', 'failed')),
  attempt integer NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  retry_of uuid,
  entry_id uuid,
  undone_at timestamptz,
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id)
);

CREATE TABLE snapshot_job_results (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  job_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'done', 'failed', 'skipped')),
  copied jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(copied) = 'array'),
  kept jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(kept) = 'array'),
  error text,
  PRIMARY KEY (sub_account_id, account_id, job_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (account_id, job_id) REFERENCES snapshot_jobs (account_id, id)
);

CREATE TABLE snapshot_applied (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  source_key text NOT NULL,
  snapshot_id uuid,
  version integer NOT NULL,
  items jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(items) = 'object'),
  ids jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(ids) = 'object'),
  removed boolean NOT NULL DEFAULT false,
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  PRIMARY KEY (sub_account_id, account_id, source_key),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX snapshot_applied_by_id ON snapshot_applied (account_id, id);

CREATE TABLE snapshot_share_links (
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  version integer,
  token text NOT NULL,
  expires_at timestamptz,
  protected boolean NOT NULL DEFAULT false,
  price jsonb,
  status text NOT NULL CHECK (status IN ('active', 'revoked')),
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, snapshot_id) REFERENCES snapshots (account_id, id)
);
CREATE UNIQUE INDEX snapshot_share_links_token ON snapshot_share_links (token);

CREATE TABLE snapshot_purchases (
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  link_token text NOT NULL,
  seller_account_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('paid', 'pending', 'declined')),
  payment_id text,
  snapshot_id uuid,
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['snapshots', 'snapshot_versions', 'snapshot_jobs', 'snapshot_job_results', 'snapshot_applied', 'snapshot_share_links', 'snapshot_purchases'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['snapshots', 'snapshot_versions', 'snapshot_jobs', 'snapshot_share_links', 'snapshot_purchases'] LOOP
    EXECUTE format(
      'CREATE POLICY app_account_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL)
         WITH CHECK (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL)',
      t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['snapshot_job_results', 'snapshot_applied'] LOOP
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON snapshots, snapshot_versions, snapshot_jobs, snapshot_job_results, snapshot_applied, snapshot_share_links, snapshot_purchases TO mados_app;

CREATE FUNCTION public.snapshot_shared_by_token(p_token text)
  RETURNS jsonb
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_kind text := tenancy.principal_kind();
  v_out jsonb;
BEGIN
  IF tenancy.account_id() IS NULL OR v_kind IN ('provider', 'visitor', 'system') THEN
    RAISE EXCEPTION 'a share link is opened inside a tenant transaction, by a person or an agent' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT jsonb_build_object(
      'linkId', l.id, 'accountId', l.account_id, 'accountName', a.name, 'snapshotName', s.name,
      'version', v.version, 'expiresAt', l.expires_at, 'protected', l.protected OR s.protected, 'price', l.price, 'status', l.status,
      'gone', s.deleted_at IS NOT NULL OR v.deleted_at IS NOT NULL,
      'items', v.items, 'bindings', v.bindings, 'counts', v.counts, 'content', v.content)
    INTO v_out
    FROM public.snapshot_share_links l
    JOIN public.snapshots s ON s.account_id = l.account_id AND s.id = l.snapshot_id
    JOIN public.accounts a ON a.id = l.account_id
    JOIN public.snapshot_versions v ON v.account_id = l.account_id AND v.snapshot_id = l.snapshot_id AND v.version = coalesce(l.version, s.latest_version)
    WHERE l.token = p_token;
  RETURN v_out;
END
$$;
REVOKE ALL ON FUNCTION public.snapshot_shared_by_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.snapshot_shared_by_token(text) TO mados_app;
