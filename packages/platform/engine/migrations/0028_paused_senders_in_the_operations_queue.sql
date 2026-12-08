-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE engine.paused_sender (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  channel text NOT NULL,
  sender_id uuid NOT NULL,
  status text NOT NULL,
  since timestamptz NOT NULL DEFAULT now(),
  resumed_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, channel, sender_id)
);
CREATE INDEX paused_sender_by_account ON engine.paused_sender (account_id, since DESC) WHERE resumed_at IS NULL;
ALTER TABLE engine.paused_sender ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.paused_sender FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.paused_sender TO mados_migrator USING (true) WITH CHECK (true);

CREATE FUNCTION engine.sender_paused(p_channel text, p_sender uuid, p_status text) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL OR p_sender IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO engine.paused_sender AS s (sub_account_id, account_id, channel, sender_id, status)
  VALUES (t.sub_account_id, t.account_id, left(p_channel, 40), p_sender, left(coalesce(p_status, 'paused'), 300))
  ON CONFLICT (sub_account_id, account_id, channel, sender_id) DO UPDATE
    SET status = excluded.status,
        since = CASE WHEN s.resumed_at IS NULL THEN s.since ELSE now() END,
        resumed_at = NULL;
END
$$;
REVOKE ALL ON FUNCTION engine.sender_paused(text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.sender_paused(text, uuid, text) TO mados_app;

CREATE FUNCTION engine.sender_resumed(p_channel text, p_sender uuid) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL THEN
    RETURN;
  END IF;
  UPDATE engine.paused_sender s SET resumed_at = now()
   WHERE s.sub_account_id = t.sub_account_id AND s.account_id = t.account_id AND s.channel = p_channel AND s.sender_id = p_sender AND s.resumed_at IS NULL;
END
$$;
REVOKE ALL ON FUNCTION engine.sender_resumed(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.sender_resumed(text, uuid) TO mados_app;
