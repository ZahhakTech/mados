-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ai_agent_texts ADD COLUMN blocked_before_dispatch boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF to_regclass('public.messages') IS NULL OR to_regclass('public.message_dispatches') IS NULL THEN
    RETURN;
  END IF;

  WITH single_action AS (
    SELECT account_id, sub_account_id, message_id FROM public.ai_agent_texts
     WHERE message_id IS NOT NULL
     GROUP BY account_id, sub_account_id, message_id HAVING count(*) = 1
  )
  UPDATE public.ai_agent_texts t SET blocked_before_dispatch = true
    FROM public.messages m JOIN single_action a
      ON a.account_id = m.account_id AND a.sub_account_id = m.sub_account_id AND a.message_id = m.id
   WHERE t.message_id = m.id AND t.account_id = m.account_id AND t.sub_account_id = m.sub_account_id
     AND t.contact_id = m.contact_id
     AND ((t.status = 'sent' AND m.author_kind = 'live-ai-agent' AND m.author_id = t.agent_id::text
            AND m.ai_info->'agent'->>'id' = t.agent_id::text
            AND m.ai_info->'tools' = jsonb_build_array('text.' || t.action_key))
       OR (t.status = 'released' AND t.released_at IS NOT NULL AND t.body IS NOT NULL AND m.author_kind IN ('user', 'connected-assistant', 'in-app-assistant', 'routine', 'app')))
     AND m.kind = 'message' AND m.direction = 'outbound' AND m.channel = 'sms'
     AND m.status = 'blocked' AND m.status_history->0->>'status' = 'blocked'
     AND jsonb_array_length(m.status_history) = 1 AND m.provider_id IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.message_dispatches d
        WHERE d.account_id = m.account_id AND d.sub_account_id = m.sub_account_id AND d.message_id = m.id
     );
END
$$;
