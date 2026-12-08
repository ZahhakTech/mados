-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE conversation_counts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  shown bigint NOT NULL,
  unread bigint NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, id)
);
ALTER TABLE conversation_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_counts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON conversation_counts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope_select ON conversation_counts FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT ON conversation_counts TO mados_app;
INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.conversation_counts', 'moves', 'The counts of the conversations that move.');

INSERT INTO conversation_counts (sub_account_id, account_id, shown, unread)
  SELECT sub_account_id, account_id,
         count(*) FILTER (WHERE deleted_at IS NULL AND status <> 'spam' AND last_message_id IS NOT NULL),
         count(*) FILTER (WHERE deleted_at IS NULL AND status <> 'spam' AND last_message_id IS NOT NULL AND unread_count > 0)
  FROM conversations GROUP BY 1, 2;

CREATE FUNCTION public.conversation_counts_fold(p_sub_account_id uuid, p_account_id uuid) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF (SELECT count(*) FROM public.conversation_counts WHERE sub_account_id = p_sub_account_id AND account_id = p_account_id) > 32
     AND pg_try_advisory_xact_lock(hashtextextended('conversation_counts:' || p_sub_account_id::text, 0)) THEN
    WITH gone AS (
      DELETE FROM public.conversation_counts WHERE sub_account_id = p_sub_account_id AND account_id = p_account_id RETURNING shown, unread)
    INSERT INTO public.conversation_counts (sub_account_id, account_id, shown, unread)
      SELECT p_sub_account_id, p_account_id, sum(shown), sum(unread) FROM gone HAVING count(*) > 0;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION public.conversation_counts_fold(uuid, uuid) FROM PUBLIC;

CREATE FUNCTION public.conversation_counts_added() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.conversation_counts (sub_account_id, account_id, shown, unread)
    SELECT sub_account_id, account_id, count(*), count(*) FILTER (WHERE unread_count > 0)
    FROM added WHERE deleted_at IS NULL AND status <> 'spam' AND last_message_id IS NOT NULL
    GROUP BY 1, 2;
  IF FOUND THEN
    PERFORM public.conversation_counts_fold(k.sub_account_id, k.account_id) FROM (SELECT DISTINCT sub_account_id, account_id FROM added) k;
  END IF;
  RETURN NULL;
END
$$;

CREATE FUNCTION public.conversation_counts_changed() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.conversation_counts (sub_account_id, account_id, shown, unread)
    SELECT d.sub_account_id, d.account_id, sum(d.shown), sum(d.unread)
    FROM (
      SELECT n.sub_account_id, n.account_id,
             (n.deleted_at IS NULL AND n.status <> 'spam' AND n.last_message_id IS NOT NULL)::int
               - (o.deleted_at IS NULL AND o.status <> 'spam' AND o.last_message_id IS NOT NULL)::int AS shown,
             (n.deleted_at IS NULL AND n.status <> 'spam' AND n.last_message_id IS NOT NULL AND n.unread_count > 0)::int
               - (o.deleted_at IS NULL AND o.status <> 'spam' AND o.last_message_id IS NOT NULL AND o.unread_count > 0)::int AS unread
      FROM old_rows o JOIN new_rows n ON n.id = o.id AND n.sub_account_id = o.sub_account_id
    ) d
    GROUP BY 1, 2 HAVING sum(d.shown) <> 0 OR sum(d.unread) <> 0;
  IF FOUND THEN
    PERFORM public.conversation_counts_fold(k.sub_account_id, k.account_id)
      FROM (SELECT DISTINCT n.sub_account_id, n.account_id FROM new_rows n) k;
  END IF;
  RETURN NULL;
END
$$;

CREATE FUNCTION public.conversation_counts_removed() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.conversation_counts (sub_account_id, account_id, shown, unread)
    SELECT sub_account_id, account_id, -count(*), -count(*) FILTER (WHERE unread_count > 0)
    FROM removed WHERE deleted_at IS NULL AND status <> 'spam' AND last_message_id IS NOT NULL
    GROUP BY 1, 2;
  IF FOUND THEN
    PERFORM public.conversation_counts_fold(k.sub_account_id, k.account_id) FROM (SELECT DISTINCT sub_account_id, account_id FROM removed) k;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.conversation_counts_added() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.conversation_counts_changed() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.conversation_counts_removed() FROM PUBLIC;

CREATE TRIGGER conversation_counts_added AFTER INSERT ON conversations
  REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION public.conversation_counts_added();
CREATE TRIGGER conversation_counts_changed AFTER UPDATE ON conversations
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.conversation_counts_changed();
CREATE TRIGGER conversation_counts_removed AFTER DELETE ON conversations
  REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION public.conversation_counts_removed();
ALTER TABLE conversations ENABLE ALWAYS TRIGGER conversation_counts_added;
ALTER TABLE conversations ENABLE ALWAYS TRIGGER conversation_counts_changed;
ALTER TABLE conversations ENABLE ALWAYS TRIGGER conversation_counts_removed;

CREATE INDEX conversations_without_newest ON conversations (sub_account_id, account_id) WHERE last_message_id IS NULL AND deleted_at IS NULL;
