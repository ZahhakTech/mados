-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE platform_objects (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  sub_account_id uuid,
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9-]*$'),
  user_id uuid,
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX platform_objects_by_kind ON platform_objects (account_id, kind, sub_account_id);
CREATE INDEX platform_objects_by_user ON platform_objects (account_id, user_id, kind) WHERE user_id IS NOT NULL;

CREATE TABLE platform_notifications (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  sub_account_id uuid,
  user_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind <> ''),
  record_id uuid,
  title text NOT NULL,
  body text NOT NULL,
  in_app boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (account_id, user_id) REFERENCES users (account_id, id)
);
CREATE INDEX platform_notifications_by_user ON platform_notifications (account_id, user_id, created_at DESC);

CREATE TABLE platform_inbox (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  sub_account_id uuid,
  user_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind <> ''),
  record_id uuid,
  title text NOT NULL,
  body text NOT NULL,
  in_app boolean NOT NULL DEFAULT true,
  source_event uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, id),
  UNIQUE (account_id, source_event, user_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (account_id, user_id) REFERENCES users (account_id, id)
);
CREATE INDEX platform_inbox_by_user ON platform_inbox (account_id, user_id, created_at DESC);

CREATE TABLE platform_notification_reads (
  account_id uuid NOT NULL REFERENCES accounts (id),
  notification_id uuid NOT NULL,
  sub_account_id uuid,
  user_id uuid NOT NULL,
  read_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  PRIMARY KEY (account_id, notification_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (account_id, user_id) REFERENCES users (account_id, id)
);

CREATE TABLE platform_mail_log (
  account_id uuid NOT NULL REFERENCES accounts (id),
  notification_id uuid NOT NULL,
  sub_account_id uuid,
  result text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, notification_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE platform_attention (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  sub_account_id uuid,
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['platform_objects', 'platform_notifications', 'platform_inbox', 'platform_notification_reads', 'platform_mail_log', 'platform_attention'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids())))
         WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids())))',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON platform_objects TO mados_app;
GRANT SELECT, INSERT ON platform_notifications TO mados_app;
GRANT SELECT ON platform_inbox, platform_attention TO mados_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON platform_notification_reads TO mados_app;
