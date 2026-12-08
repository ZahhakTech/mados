-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE engine.dispatch ADD COLUMN sender jsonb CHECK (
  sender IS NULL OR (
    jsonb_typeof(sender) = 'object'
    AND sender->>'kind' IN ('user', 'connected-assistant', 'in-app-assistant', 'live-ai-agent', 'routine', 'workflow-ai-step',
                            'workflow', 'app', 'operator', 'import', 'member', 'visitor', 'system', 'provider')
    AND jsonb_typeof(sender->'id') = 'string' AND btrim(sender->>'id') <> ''
    AND jsonb_typeof(sender->'tool') = 'string' AND btrim(sender->>'tool') <> ''
    AND (NOT sender ? 'onBehalfOf' OR (jsonb_typeof(sender->'onBehalfOf') = 'string' AND btrim(sender->>'onBehalfOf') <> ''))
  )
);

DROP FUNCTION engine.dispatch_enqueue(uuid, text, text, text, double precision, uuid);
CREATE FUNCTION engine.dispatch_enqueue(p_id uuid, p_module text, p_channel text, p_purpose text, p_after double precision, p_reservation uuid, p_sender jsonb)
  RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_sub uuid := tenancy.sub_account_id();
  v_account uuid := tenancy.account_id();
BEGIN
  IF v_account IS NULL OR v_sub IS NULL THEN
    RAISE EXCEPTION 'a send is queued in a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO engine.dispatch (sub_account_id, account_id, id, module, channel, purpose, run_at, reservation_id, sender)
  VALUES (v_sub, v_account, p_id, p_module, p_channel, p_purpose, now() + make_interval(secs => greatest(coalesce(p_after, 0), 0)), p_reservation, p_sender)
  ON CONFLICT DO NOTHING;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION engine.dispatch_enqueue(uuid, text, text, text, double precision, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.dispatch_enqueue(uuid, text, text, text, double precision, uuid, jsonb) TO mados_app;
