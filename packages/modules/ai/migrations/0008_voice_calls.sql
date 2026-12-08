-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE ai_voice_calls (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  agent_id uuid NOT NULL,
  agent_version integer NOT NULL CHECK (agent_version > 0),
  room text NOT NULL CHECK (char_length(room) BETWEEN 1 AND 200),
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  channel text NOT NULL CHECK (channel IN ('call', 'whatsapp')),
  phone_call_id uuid,
  contact_id uuid,
  caller text,
  reservation_id uuid,
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'live', 'ended')),
  recording boolean NOT NULL DEFAULT false,
  transcribing boolean NOT NULL DEFAULT false,
  silences integer NOT NULL DEFAULT 0 CHECK (silences >= 0),
  said jsonb NOT NULL DEFAULT '[]',
  joined_at timestamptz,
  ended_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, agent_id) REFERENCES ai_agents (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX ai_voice_calls_by_room ON ai_voice_calls (sub_account_id, room);
CREATE INDEX ai_voice_calls_by_phone_call ON ai_voice_calls (sub_account_id, phone_call_id) WHERE phone_call_id IS NOT NULL;

ALTER TABLE ai_voice_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_voice_calls FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON ai_voice_calls TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON ai_voice_calls TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON ai_voice_calls TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.ai_voice_calls', 'dropped', 'A call in a voice room lasts minutes; its log entry and the phone call move, and the new Account starts without the room.');

CREATE OR REPLACE FUNCTION public.ai_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT (permissions.caller_may_tool('routines.triggers.set') OR permissions.caller_may_tool('live-ai-agents.voice.set')) THEN
    RAISE EXCEPTION 'only a caller who may set a Routine''s triggers or an agent''s voice adds this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_add(p_id, p_provider, p_ref, p_secret_id, 'ai');
END
$$;

CREATE OR REPLACE FUNCTION public.ai_connection_change(p_id uuid, p_secret_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT (permissions.caller_may_tool('routines.webhook.rotate') OR permissions.caller_may_tool('live-ai-agents.voice.set')) THEN
    RAISE EXCEPTION 'only a caller who may rotate a Routine''s webhook secret or set an agent''s voice changes this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_change(p_id, p_secret_id, 'ai');
END
$$;
