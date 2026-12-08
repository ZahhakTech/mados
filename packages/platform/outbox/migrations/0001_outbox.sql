-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE activity_log (
  account_id uuid NOT NULL,
  sub_account_id uuid,
  id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  principal_kind text NOT NULL CHECK (principal_kind IN (
    'user', 'connected-assistant', 'in-app-assistant', 'live-ai-agent', 'routine', 'workflow',
    'app', 'operator', 'import', 'member', 'visitor', 'system')),
  principal_id text NOT NULL,
  on_behalf_of text,
  action text NOT NULL CHECK (action <> ''),
  action_class text NOT NULL CHECK (action_class IN ('reversible', 'compensatable', 'irreversible')),
  reason text,
  undo_of uuid,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, undo_of) REFERENCES activity_log (account_id, id)
);
CREATE UNIQUE INDEX activity_log_undone_once ON activity_log (account_id, undo_of) WHERE undo_of IS NOT NULL;
CREATE INDEX activity_log_by_sub_account ON activity_log (account_id, sub_account_id, at DESC);

CREATE TABLE activity_log_lines (
  account_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  line integer NOT NULL,
  sub_account_id uuid,
  record_kind text NOT NULL CHECK (record_kind <> ''),
  record_id uuid NOT NULL,
  before jsonb,
  after jsonb,
  version_before bigint,
  version_after bigint NOT NULL,
  PRIMARY KEY (account_id, entry_id, line),
  FOREIGN KEY (account_id, entry_id) REFERENCES activity_log (account_id, id)
);
CREATE INDEX activity_log_lines_by_record ON activity_log_lines (account_id, sub_account_id, record_kind, record_id);

CREATE TABLE outbox_events (
  txid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  event_id uuid NOT NULL,
  account_id uuid NOT NULL,
  sub_account_id uuid,
  kind text NOT NULL CHECK (kind IN ('change', 'business')),
  record_kind text,
  record_id uuid,
  record_version bigint,
  tombstone boolean NOT NULL DEFAULT false,
  event_type text,
  schema_version integer,
  data jsonb,
  activity_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (txid, seq),
  CHECK (kind <> 'change' OR (record_kind IS NOT NULL AND record_id IS NOT NULL AND record_version IS NOT NULL)),
  CHECK (kind <> 'business' OR (event_type <> '' AND schema_version > 0 AND data IS NOT NULL AND NOT tombstone))
);
CREATE UNIQUE INDEX outbox_events_event_id ON outbox_events (event_id);
CREATE INDEX outbox_events_created_at ON outbox_events (created_at);

CREATE TABLE outbox_relay_positions (
  relay text PRIMARY KEY,
  base pg_snapshot NOT NULL,
  target pg_snapshot,
  after_txid xid8 NOT NULL DEFAULT '0',
  after_seq bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outbox_receipts (
  consumer text NOT NULL,
  event_id uuid NOT NULL,
  account_id uuid NOT NULL,
  sub_account_id uuid,
  applied_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);
CREATE INDEX outbox_receipts_applied_at ON outbox_receipts (applied_at);
