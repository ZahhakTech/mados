-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE email_messages ADD COLUMN kept_facts jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE FUNCTION email_facts_merge(a jsonb, b jsonb) RETURNS jsonb
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT jsonb_build_object(
      'delivered', coalesce((a ->> 'delivered')::boolean, false) OR coalesce((b ->> 'delivered')::boolean, false),
      'humanOpen', coalesce((a ->> 'humanOpen')::boolean, false) OR coalesce((b ->> 'humanOpen')::boolean, false),
      'machineOpen', coalesce((a ->> 'machineOpen')::boolean, false) OR coalesce((b ->> 'machineOpen')::boolean, false),
      'humanClick', coalesce((a ->> 'humanClick')::boolean, false) OR coalesce((b ->> 'humanClick')::boolean, false),
      'machineClick', coalesce((a ->> 'machineClick')::boolean, false) OR coalesce((b ->> 'machineClick')::boolean, false),
      'links', coalesce((
        SELECT jsonb_object_agg(l.url, jsonb_build_object('human', l.human, 'machine', l.machine))
          FROM (SELECT x.key AS url, bool_or(coalesce((x.value ->> 'human')::boolean, false)) AS human, bool_or(coalesce((x.value ->> 'machine')::boolean, false)) AS machine
                  FROM (SELECT * FROM jsonb_each(coalesce(a -> 'links', '{}'::jsonb)) UNION ALL SELECT * FROM jsonb_each(coalesce(b -> 'links', '{}'::jsonb))) x
                 GROUP BY x.key) l), '{}'::jsonb))
  $$;
REVOKE ALL ON FUNCTION email_facts_merge(jsonb, jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.email_events_purge(p_keep_days integer, p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_count integer;
BEGIN
  IF t.principal_kind IS DISTINCT FROM 'system' OR t.account_id IS NULL OR t.sub_account_id IS NULL
     OR NOT permissions.caller_may_tool('email.retention.purge') THEN
    RAISE EXCEPTION 'only the platform''s retention run removes email events' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_keep_days IS NULL OR p_keep_days < 90 THEN
    RAISE EXCEPTION 'email events are kept at least 90 days' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  WITH removed AS (
    DELETE FROM public.email_events e
     WHERE (e.sub_account_id, e.account_id, e.id) IN (
       SELECT x.sub_account_id, x.account_id, x.id FROM public.email_events x
        WHERE x.sub_account_id = t.sub_account_id AND x.account_id = t.account_id
          AND x.at < now() - make_interval(days => p_keep_days)
          AND x.type IN ('accepted', 'delivered', 'deferred', 'opened', 'clicked')
        LIMIT greatest(p_limit, 0)
        FOR UPDATE SKIP LOCKED)
    RETURNING e.email_id, e.type, e.automated, e.url
  ),
  links AS (
    SELECT r.email_id, jsonb_object_agg(r.url, jsonb_build_object('human', r.human, 'machine', r.machine)) AS links
      FROM (SELECT email_id, url, bool_or(NOT automated) AS human, bool_or(automated) AS machine
              FROM removed WHERE type = 'clicked' AND url IS NOT NULL GROUP BY email_id, url) r
     GROUP BY r.email_id
  ),
  folded AS (
    SELECT r.email_id, jsonb_build_object(
             'delivered', bool_or(r.type = 'delivered'),
             'humanOpen', bool_or(r.type = 'opened' AND NOT r.automated),
             'machineOpen', bool_or(r.type = 'opened' AND r.automated),
             'humanClick', bool_or(r.type = 'clicked' AND NOT r.automated),
             'machineClick', bool_or(r.type = 'clicked' AND r.automated),
             'links', coalesce((SELECT l.links FROM links l WHERE l.email_id = r.email_id), '{}'::jsonb)) AS facts
      FROM removed r GROUP BY r.email_id
  ),
  kept AS (
    UPDATE public.email_messages m SET events_purged = true, kept_facts = public.email_facts_merge(m.kept_facts, f.facts)
      FROM folded f
     WHERE m.sub_account_id = t.sub_account_id AND m.account_id = t.account_id AND m.id = f.email_id
    RETURNING m.id
  )
  SELECT count(*)::integer INTO v_count FROM removed;
  RETURN v_count;
END
$$;
