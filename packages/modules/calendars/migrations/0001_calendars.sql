-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE records DROP CONSTRAINT records_kind_check;
ALTER TABLE records ADD CONSTRAINT records_kind_check CHECK (
  kind ~ '^(contact|company|opportunity|task|project|ticket|booking|custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
);

CREATE TABLE calendar_objects (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z-]*$'),
  id uuid NOT NULL,
  slug text CHECK (slug ~ '^[a-z]-[a-z0-9]{8,40}$'),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, kind, id),
  UNIQUE (sub_account_id, account_id, slug),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX calendar_objects_by_kind ON calendar_objects (sub_account_id, kind, created_at);

CREATE TABLE bookings (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'booking' CHECK (kind = 'booking'),
  id uuid NOT NULL,
  calendar_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  status text NOT NULL CHECK (btrim(status) <> ''),
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL CHECK (end_at > start_at),
  time_zone text NOT NULL,
  seats integer NOT NULL DEFAULT 1 CHECK (seats > 0),
  guests jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(guests) = 'array'),
  user_ids uuid[] NOT NULL DEFAULT '{}',
  resource_ids uuid[] NOT NULL DEFAULT '{}',
  buffer_before integer NOT NULL DEFAULT 0 CHECK (buffer_before >= 0),
  buffer_after integer NOT NULL DEFAULT 0 CHECK (buffer_after >= 0),
  recurrence jsonb CHECK (recurrence IS NULL OR jsonb_typeof(recurrence) = 'object'),
  exceptions jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(exceptions) = 'array'),
  series_end_at timestamptz,
  hold_expires_at timestamptz,
  payment jsonb NOT NULL CHECK (jsonb_typeof(payment) = 'object'),
  location jsonb NOT NULL CHECK (jsonb_typeof(location) = 'object'),
  lines jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(lines) = 'array'),
  total jsonb CHECK (total IS NULL OR jsonb_typeof(total) = 'object'),
  reminders jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(reminders) = 'array'),
  answers jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(answers) = 'object'),
  imported boolean NOT NULL DEFAULT false,
  outside_event_id text,
  visit_id uuid,
  link_id uuid,
  public_token text,
  synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, kind, id) REFERENCES records (sub_account_id, account_id, kind, id),
  FOREIGN KEY (sub_account_id, account_id, calendar_id) REFERENCES calendar_objects (sub_account_id, account_id, id)
);
CREATE INDEX bookings_by_calendar ON bookings (sub_account_id, calendar_id, start_at);
CREATE INDEX bookings_by_start ON bookings (sub_account_id, start_at);
CREATE INDEX bookings_by_contact ON bookings (sub_account_id, contact_id);
CREATE INDEX bookings_by_user ON bookings USING gin (user_ids);
CREATE INDEX bookings_by_resource ON bookings USING gin (resource_ids);
CREATE INDEX bookings_to_sync ON bookings (sub_account_id, created_at) WHERE synced_at IS NULL;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['calendar_objects', 'bookings'] LOOP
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

GRANT SELECT, INSERT, UPDATE ON calendar_objects, bookings TO mados_app;
