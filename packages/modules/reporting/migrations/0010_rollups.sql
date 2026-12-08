-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE metric_rollup_dims (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  kind text NOT NULL,
  zone text NOT NULL,
  dim text NOT NULL,
  wanted_at timestamptz NOT NULL DEFAULT now(),
  since date,
  PRIMARY KEY (sub_account_id, account_id, kind, zone, dim),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE metric_rollup_days (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  kind text NOT NULL,
  zone text NOT NULL,
  dim text NOT NULL,
  day date NOT NULL,
  built_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, kind, zone, dim, day),
  FOREIGN KEY (sub_account_id, account_id, kind, zone, dim) REFERENCES metric_rollup_dims (sub_account_id, account_id, kind, zone, dim) ON DELETE CASCADE
);

CREATE TABLE metric_rollups (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  kind text NOT NULL,
  zone text NOT NULL,
  dim text NOT NULL,
  day date NOT NULL,
  value text,
  n bigint NOT NULL CHECK (n > 0),
  UNIQUE NULLS NOT DISTINCT (sub_account_id, account_id, kind, zone, dim, day, value),
  FOREIGN KEY (sub_account_id, account_id, kind, zone, dim, day) REFERENCES metric_rollup_days (sub_account_id, account_id, kind, zone, dim, day) ON DELETE CASCADE
);

CREATE TABLE metric_rollup_marks (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  kind text NOT NULL,
  hour timestamptz NOT NULL,
  id bigint GENERATED ALWAYS AS IDENTITY,
  PRIMARY KEY (sub_account_id, account_id, id)
);
CREATE INDEX metric_rollup_marks_by_hour ON metric_rollup_marks (sub_account_id, account_id, kind, hour);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['metric_rollup_dims', 'metric_rollup_days', 'metric_rollups', 'metric_rollup_marks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
    EXECUTE format('GRANT SELECT ON %I TO mados_app', t);
  END LOOP;
END
$$;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.metric_rollup_dims', 'moves', 'The Sub-account''s rollups of its own Records go with them.'),
  ('public.metric_rollup_days', 'moves', 'The Sub-account''s rollups of its own Records go with them.'),
  ('public.metric_rollups', 'moves', 'The Sub-account''s rollups of its own Records go with them.'),
  ('public.metric_rollup_marks', 'moves', 'The Sub-account''s rollups of its own Records go with them.');

CREATE FUNCTION public.reporting_rollup_marks() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.metric_rollup_dims) THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.metric_rollup_marks (sub_account_id, account_id, kind, hour)
    SELECT k.sub_account_id, k.account_id, k.kind, k.hour
    FROM (SELECT DISTINCT c.sub_account_id, c.account_id, c.kind, date_trunc('hour', c.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS hour FROM changed c) k
    WHERE EXISTS (SELECT 1 FROM public.metric_rollup_dims d WHERE d.sub_account_id = k.sub_account_id AND d.account_id = k.account_id AND d.kind = k.kind);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.reporting_rollup_marks() FROM PUBLIC;

CREATE TRIGGER reporting_rollup_added AFTER INSERT ON records REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION public.reporting_rollup_marks();
CREATE TRIGGER reporting_rollup_changed AFTER UPDATE ON records REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION public.reporting_rollup_marks();
CREATE TRIGGER reporting_rollup_removed AFTER DELETE ON records REFERENCING OLD TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION public.reporting_rollup_marks();
ALTER TABLE records ENABLE ALWAYS TRIGGER reporting_rollup_added;
ALTER TABLE records ENABLE ALWAYS TRIGGER reporting_rollup_changed;
ALTER TABLE records ENABLE ALWAYS TRIGGER reporting_rollup_removed;
