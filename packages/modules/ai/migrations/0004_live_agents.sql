-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE ai_agents (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  draft jsonb NOT NULL,
  channel_account_ids uuid[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'live', 'unpublished')),
  live_version integer CHECK (live_version > 0),
  latest_version integer CHECK (latest_version > 0),
  needs jsonb NOT NULL DEFAULT '[]',
  shared_item_id uuid,
  permission_version bigint NOT NULL DEFAULT 1 CHECK (permission_version > 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX ai_agents_by_name ON ai_agents (sub_account_id, lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE ai_agent_versions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  definition jsonb NOT NULL,
  published_at timestamptz NOT NULL,
  published_by_kind text NOT NULL,
  published_by_id text NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, agent_id, version),
  FOREIGN KEY (sub_account_id, account_id, agent_id) REFERENCES ai_agents (sub_account_id, account_id, id)
);

CREATE TABLE ai_agent_contacts_off (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  off boolean NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, contact_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE ai_agent_threads (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  channel_account_id uuid,
  agent_id uuid,
  state text NOT NULL DEFAULT 'agent' CHECK (state IN ('agent', 'person', 'goal')),
  log_id uuid,
  last_inbound_at timestamptz,
  last_agent_at timestamptz,
  handed_back_at timestamptz,
  follow_ups_sent integer NOT NULL DEFAULT 0 CHECK (follow_ups_sent >= 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, conversation_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE ai_agent_log (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  agent_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('conversation', 'call')),
  test boolean NOT NULL DEFAULT false,
  contact_id uuid,
  conversation_id uuid,
  call_id uuid,
  version integer,
  language text,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  rested_at timestamptz,
  transcript jsonb NOT NULL DEFAULT '[]',
  recording jsonb,
  summary text,
  tool_calls jsonb NOT NULL DEFAULT '[]',
  knowledge jsonb NOT NULL DEFAULT '[]',
  goals jsonb NOT NULL DEFAULT '[]',
  handoffs jsonb NOT NULL DEFAULT '[]',
  cost_micros bigint NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  erased boolean NOT NULL DEFAULT false,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, agent_id) REFERENCES ai_agents (sub_account_id, account_id, id)
);
CREATE INDEX ai_agent_log_by_agent ON ai_agent_log (sub_account_id, agent_id, started_at DESC);
CREATE INDEX ai_agent_log_by_contact ON ai_agent_log (sub_account_id, contact_id) WHERE contact_id IS NOT NULL;

CREATE TABLE ai_agent_gaps (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  question_key text NOT NULL,
  question text NOT NULL,
  asked_at timestamptz NOT NULL,
  count integer NOT NULL DEFAULT 1 CHECK (count > 0),
  PRIMARY KEY (sub_account_id, account_id, agent_id, question_key),
  FOREIGN KEY (sub_account_id, account_id, agent_id) REFERENCES ai_agents (sub_account_id, account_id, id)
);

CREATE TABLE ai_agent_work (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('reply', 'follow-up', 'rest')),
  conversation_id uuid,
  contact_id uuid,
  message_id uuid,
  due_at timestamptz NOT NULL,
  taken_at timestamptz,
  done_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX ai_agent_work_once ON ai_agent_work (sub_account_id, kind, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX ai_agent_work_due ON ai_agent_work (due_at) WHERE done_at IS NULL;

CREATE TABLE ai_agent_codes (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  agent_id uuid NOT NULL,
  conversation_id uuid,
  contact_id uuid NOT NULL,
  action jsonb NOT NULL,
  code_hash text NOT NULL,
  sent_to text NOT NULL,
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  used_at timestamptz,
  tries integer NOT NULL DEFAULT 0 CHECK (tries >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, agent_id) REFERENCES ai_agents (sub_account_id, account_id, id)
);
CREATE INDEX ai_agent_codes_by_conversation ON ai_agent_codes (sub_account_id, conversation_id, created_at DESC);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_agents', 'ai_agent_versions', 'ai_agent_contacts_off', 'ai_agent_threads', 'ai_agent_log', 'ai_agent_gaps', 'ai_agent_work', 'ai_agent_codes'] LOOP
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
GRANT SELECT, INSERT, UPDATE ON ai_agents, ai_agent_versions, ai_agent_threads, ai_agent_log, ai_agent_gaps, ai_agent_work, ai_agent_codes TO mados_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_agent_contacts_off TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.ai_agents', 'moves', 'A Live AI agent is the Sub-account''s own setup.'),
  ('public.ai_agent_versions', 'moves', 'An agent''s versions go with it.'),
  ('public.ai_agent_contacts_off', 'moves', 'Which Contacts AI stays away from goes with them.'),
  ('public.ai_agent_threads', 'moves', 'Which agent answers a conversation goes with the conversation.'),
  ('public.ai_agent_log', 'moves', 'An agent''s log goes with it and the Contacts it talked to.'),
  ('public.ai_agent_gaps', 'moves', 'Knowledge gaps go with the agent.'),
  ('public.ai_agent_work', 'dropped', 'Turns waiting to run are only a queue; the new Account starts without them.'),
  ('public.ai_agent_codes', 'dropped', 'One-time codes last minutes; the new Account starts without them.');
