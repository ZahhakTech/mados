-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE campaign_approvals (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  content_version integer NOT NULL CHECK (content_version > 0),
  status text NOT NULL CHECK (status IN ('waiting', 'approved', 'rejected', 'withdrawn')),
  approver_ids uuid[] NOT NULL DEFAULT '{}',
  message text NOT NULL DEFAULT '',
  requested_by text NOT NULL,
  requested_by_user uuid,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by text,
  decider text,
  decided_at timestamptz,
  comment text,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, campaign_id) REFERENCES campaigns (sub_account_id, account_id, id),
  CHECK (status = 'waiting' OR status = 'withdrawn' OR decided_at IS NOT NULL)
);
CREATE INDEX campaign_approvals_by_campaign ON campaign_approvals (sub_account_id, campaign_id, requested_at DESC);

CREATE TABLE campaign_review_links (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  email text NOT NULL CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
  link_sha256 text NOT NULL CHECK (link_sha256 ~ '^[0-9a-f]{64}$'),
  link_secret_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  expires_at timestamptz NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (link_sha256),
  FOREIGN KEY (sub_account_id, account_id, campaign_id) REFERENCES campaigns (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, link_secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id)
);
CREATE INDEX campaign_review_links_by_campaign ON campaign_review_links (sub_account_id, campaign_id);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['campaign_approvals', 'campaign_review_links'] LOOP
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

GRANT SELECT, INSERT, UPDATE ON campaign_approvals, campaign_review_links TO mados_app;

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('campaigns.approval.overdue', 'A Campaign still waiting for approval when its time came: Needs attention lists it with a way to reschedule.',
   '{campaigns.approval.request,campaigns.review-links.create,social.posts.schedule,social.posts.publish,social.posts.update,campaigns.reschedule}');

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.campaign_approvals', 'moves', 'Each Campaign''s approval requests go with it.'),
  ('public.campaign_review_links', 'moves', 'Each Campaign''s review links go with it.');
