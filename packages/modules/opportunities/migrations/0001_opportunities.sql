-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE pipelines (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  position integer NOT NULL DEFAULT 0,
  stages jsonb NOT NULL CHECK (jsonb_typeof(stages) = 'array' AND jsonb_array_length(stages) > 0),
  visible_to uuid[],
  add_panel text[],
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX pipelines_live ON pipelines (sub_account_id, position) WHERE deleted_at IS NULL;

CREATE TABLE opportunities (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'opportunity' CHECK (kind = 'opportunity'),
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 300),
  pipeline_id uuid NOT NULL,
  stage_id uuid NOT NULL,
  stage_entered_at timestamptz NOT NULL DEFAULT now(),
  stage_history jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(stage_history) = 'array'),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'won', 'lost', 'abandoned')),
  lost_reason text,
  amount_micros bigint NOT NULL DEFAULT 0 CHECK (amount_micros >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  contact_id uuid,
  company_id uuid,
  expected_close_date date,
  closed_on date,
  trashed_with uuid,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, kind, id) REFERENCES records (sub_account_id, account_id, kind, id),
  FOREIGN KEY (sub_account_id, account_id, pipeline_id) REFERENCES pipelines (sub_account_id, account_id, id),
  CHECK (contact_id IS NOT NULL OR company_id IS NOT NULL),
  CHECK ((status IN ('won', 'lost')) = (closed_on IS NOT NULL) OR status = 'abandoned')
);
CREATE INDEX opportunities_by_stage ON opportunities (sub_account_id, pipeline_id, stage_id);
CREATE INDEX opportunities_by_contact ON opportunities (sub_account_id, contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX opportunities_by_company ON opportunities (sub_account_id, company_id) WHERE company_id IS NOT NULL;
CREATE INDEX opportunities_by_name ON opportunities (sub_account_id, lower(name));
CREATE INDEX opportunities_trashed_with ON opportunities (sub_account_id, trashed_with) WHERE trashed_with IS NOT NULL;

CREATE TABLE opportunity_settings (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  several_open boolean NOT NULL DEFAULT false,
  lost_reasons text[] NOT NULL DEFAULT '{Price,Timing}',
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE opportunity_cards (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  fields text[] NOT NULL DEFAULT '{}',
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, user_id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE opportunity_imports (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  pipeline_id uuid NOT NULL,
  file_name text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'finished')),
  rows integer NOT NULL DEFAULT 0,
  added integer NOT NULL DEFAULT 0,
  updated integer NOT NULL DEFAULT 0,
  rejected integer NOT NULL DEFAULT 0,
  contacts_added integer NOT NULL DEFAULT 0,
  rejected_file_id uuid,
  results jsonb NOT NULL DEFAULT '[]',
  created_by_kind text NOT NULL,
  created_by_id text NOT NULL,
  created_for uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, pipeline_id) REFERENCES pipelines (sub_account_id, account_id, id)
);

CREATE FUNCTION opportunities_follow_record_trash() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
    WITH taken AS (
      UPDATE opportunities o SET trashed_with = NEW.id
      FROM records r
      WHERE o.sub_account_id = NEW.sub_account_id AND o.account_id = NEW.account_id
        AND (o.contact_id = NEW.id OR o.company_id = NEW.id)
        AND r.sub_account_id = o.sub_account_id AND r.account_id = o.account_id AND r.id = o.id AND r.deleted_at IS NULL
      RETURNING o.id
    )
    UPDATE records r SET deleted_at = NEW.deleted_at, version = r.version + 1
    FROM taken WHERE r.sub_account_id = NEW.sub_account_id AND r.account_id = NEW.account_id AND r.id = taken.id;
  ELSIF NEW.deleted_at IS NULL AND OLD.deleted_at IS NOT NULL THEN
    WITH back AS (
      UPDATE opportunities o SET trashed_with = NULL
      WHERE o.sub_account_id = NEW.sub_account_id AND o.account_id = NEW.account_id AND o.trashed_with = NEW.id
      RETURNING o.id
    )
    UPDATE records r SET deleted_at = NULL, version = r.version + 1
    FROM back WHERE r.sub_account_id = NEW.sub_account_id AND r.account_id = NEW.account_id AND r.id = back.id;
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER opportunities_follow_record_trash AFTER UPDATE OF deleted_at ON records
  FOR EACH ROW WHEN (OLD.kind IN ('contact', 'company') AND OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
  EXECUTE FUNCTION opportunities_follow_record_trash();

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pipelines', 'opportunities', 'opportunity_settings', 'opportunity_cards', 'opportunity_imports'] LOOP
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

GRANT SELECT, INSERT, UPDATE ON pipelines, opportunities, opportunity_settings, opportunity_cards, opportunity_imports TO mados_app;
