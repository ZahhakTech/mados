-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE video_testimonials (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  author text NOT NULL DEFAULT '',
  channel text NOT NULL CHECK (channel IN ('sms', 'email', 'whatsapp')),
  message_id uuid,
  send_status text NOT NULL CHECK (send_status IN ('sent', 'blocked')),
  send_detail text,
  link_sha256 text NOT NULL,
  link_secret_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'waiting-review', 'approved', 'rejected', 'withdrawn', 'erased')),
  business_name text NOT NULL DEFAULT '',
  statement text NOT NULL,
  accepted_at timestamptz,
  accepted_from text,
  file_id uuid,
  content_type text,
  size_bytes bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
  duration_seconds numeric(8, 3) CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
  received_at timestamptz,
  title text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  decided_by text,
  decided_at timestamptz,
  withdrawn_at timestamptz,
  withdrawn_by text,
  erased_at timestamptz,
  requested_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX video_testimonials_link ON video_testimonials (sub_account_id, account_id, link_sha256);
CREATE INDEX video_testimonials_by_contact ON video_testimonials (sub_account_id, account_id, contact_id);
CREATE INDEX video_testimonials_by_status ON video_testimonials (sub_account_id, account_id, status, received_at DESC);

ALTER TABLE video_testimonials ENABLE ROW LEVEL SECURITY;
ALTER TABLE video_testimonials FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON video_testimonials TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON video_testimonials TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON video_testimonials TO mados_app;

ALTER TABLE review_widgets ADD COLUMN videos boolean NOT NULL DEFAULT true;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.video_testimonials', 'moves', 'The Sub-account''s video testimonials go with it.');
