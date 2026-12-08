-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $$
BEGIN
  IF to_regclass('phone.objects') IS NULL THEN
    RETURN;
  END IF;

  UPDATE public.messages m SET kind = 'call', version = m.version + 1,
         call = m.call || jsonb_build_object('result', 'missed', 'noVoicemail', true, 'recording', (m.call ->> 'recording')::boolean IS TRUE AND p.data ->> 'recordingFileId' IS NOT NULL)
    FROM phone.objects p
   WHERE m.kind = 'voicemail' AND m.direction = 'inbound' AND m.call ->> 'result' = 'voicemail'
     AND p.account_id = m.account_id AND p.sub_account_id = m.sub_account_id AND p.kind = 'call' AND p.id::text = m.call ->> 'callId'
     AND p.data ->> 'direction' = 'inbound' AND p.data ->> 'status' = 'voicemail' AND jsonb_typeof(p.data -> 'voicemail') IS DISTINCT FROM 'object'
     AND p.data ->> 'endedAt' IS NOT NULL
     AND (p.data ->> 'recordingFailed' = 'true' AND p.data #>> '{recording,state}' = 'off') IS NOT TRUE;

  UPDATE public.messages m SET call = m.call || '{"recording": false}'::jsonb, version = m.version + 1
    FROM phone.objects p
   WHERE m.kind = 'call' AND m.direction = 'inbound' AND m.call ->> 'result' = 'missed' AND (m.call ->> 'recording')::boolean IS TRUE
     AND p.account_id = m.account_id AND p.sub_account_id = m.sub_account_id AND p.kind = 'call' AND p.id::text = m.call ->> 'callId'
     AND p.data ->> 'recordingFileId' IS NULL;
END
$$;
