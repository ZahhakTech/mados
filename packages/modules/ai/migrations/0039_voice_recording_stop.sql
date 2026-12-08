-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ai_voice_calls ADD COLUMN recording_stopped boolean NOT NULL DEFAULT false;

WITH stopped AS (
  UPDATE ai_voice_calls c
    SET recording_stopped=true, recording=false, transcribing=false, version=version+1
   WHERE NOT c.recording_stopped AND c.state <> 'ended' AND c.phone_call_id IS NOT NULL AND EXISTS (
     SELECT 1 FROM outbox_events e
      WHERE (e.account_id,e.sub_account_id,e.record_id)=(c.account_id,c.sub_account_id,c.phone_call_id)
        AND e.event_type='phone.call.recording-stopped'
   )
   RETURNING c.account_id,c.sub_account_id,c.id,c.joined_at
)
INSERT INTO outbox_events(event_id,account_id,sub_account_id,kind,record_kind,record_id,event_type,schema_version,data)
SELECT gen_random_uuid(),account_id,sub_account_id,'business','ai-voice-call',id,
       'live-ai-agents.room.stop-recording',1,'{}'::jsonb FROM stopped WHERE joined_at IS NOT NULL;
