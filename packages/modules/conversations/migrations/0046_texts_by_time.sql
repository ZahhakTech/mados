-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE INDEX messages_texts_out_by_time ON messages (account_id, sub_account_id, at)
  WHERE channel IN ('sms', 'mms') AND direction = 'outbound' AND kind = 'message';

CREATE FUNCTION public.conversations_texting_stats(p_sub_account_ids uuid[], p_days integer)
  RETURNS TABLE (sub_account_id uuid, sent integer, delivered integer, failed integer)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    t tenancy.tenant := tenancy.current();
    v_ids uuid[];
    v_since timestamptz := pg_catalog.now() - pg_catalog.make_interval(days => LEAST(GREATEST(COALESCE(p_days, 30), 1), 90));
  BEGIN
    IF t.account_id IS NULL OR t.sub_account_id IS NOT NULL
       OR NOT (t.principal_kind = 'system' OR permissions.caller_may_tool('phone.overview.get') OR permissions.caller_may_tool('phone.clients.list') OR permissions.caller_may_tool('phone.clients.export')) THEN
      RETURN;
    END IF;
    v_ids := ARRAY(SELECT x FROM pg_catalog.unnest(p_sub_account_ids) x
                    WHERE tenancy.sub_account_live(t.account_id, x)
                      AND (t.principal_kind = 'system' OR x = ANY (tenancy.sub_account_ids())));
    RETURN QUERY
      SELECT m.sub_account_id,
             pg_catalog.count(*)::integer,
             (pg_catalog.count(*) FILTER (WHERE m.status IN ('delivered', 'read')))::integer,
             (pg_catalog.count(*) FILTER (WHERE m.status IN ('failed', 'undelivered')))::integer
        FROM public.messages m
       WHERE m.account_id = t.account_id AND m.sub_account_id = ANY (v_ids)
         AND m.channel IN ('sms', 'mms') AND m.direction = 'outbound' AND m.kind = 'message'
         AND m.status IN ('sent', 'delivered', 'read', 'failed', 'undelivered')
         AND m.at >= v_since
       GROUP BY m.sub_account_id;
  END
  $$;
REVOKE ALL ON FUNCTION public.conversations_texting_stats(uuid[], integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.conversations_texting_stats(uuid[], integer) TO mados_app;
