-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE calendar_page_slugs (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  slug text NOT NULL CHECK (
    slug ~ '^[a-z0-9][a-z0-9-]{2,60}$'
    AND slug NOT IN ('details', 'manage')
    AND slug !~ '^[a-z]-[a-z0-9]{8,40}$'
  ),
  calendar_id uuid NOT NULL,
  current boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, slug),
  FOREIGN KEY (sub_account_id, account_id, calendar_id) REFERENCES calendar_objects (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX calendar_page_slugs_current ON calendar_page_slugs (sub_account_id, account_id, calendar_id) WHERE current;
CREATE INDEX calendar_page_slugs_by_name ON calendar_page_slugs (account_id, slug);

ALTER TABLE calendar_page_slugs ENABLE ROW LEVEL SECURITY;
ALTER TABLE calendar_page_slugs FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON calendar_page_slugs TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON calendar_page_slugs TO mados_app
  USING (account_id = (SELECT tenancy.account_id()) AND sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[]));
GRANT SELECT ON calendar_page_slugs TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.calendar_page_slugs', 'moves', 'The Sub-account''s booking link names go with its Calendars.');

CREATE FUNCTION calendars_page_slug_shape(p_slug text) RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT p_slug ~ '^[a-z0-9][a-z0-9-]{2,60}$' AND p_slug NOT IN ('details', 'manage') AND p_slug !~ '^[a-z]-[a-z0-9]{8,40}$'
  $$;
REVOKE ALL ON FUNCTION calendars_page_slug_shape(text) FROM PUBLIC;

CREATE FUNCTION calendars_page_slug_free(p_account_id uuid, p_brand_id uuid, p_sub_account_id uuid, p_calendar_id uuid, p_slug text) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT NOT EXISTS (
      SELECT 1 FROM public.calendar_page_slugs c
        JOIN public.sub_accounts s ON s.account_id = c.account_id AND s.id = c.sub_account_id
       WHERE c.account_id = p_account_id AND c.slug = p_slug AND s.brand_id = p_brand_id
         AND (c.sub_account_id <> p_sub_account_id OR (c.current AND c.calendar_id <> p_calendar_id)))
  $$;
REVOKE ALL ON FUNCTION calendars_page_slug_free(uuid, uuid, uuid, uuid, text) FROM PUBLIC;

CREATE FUNCTION calendars_page_slug_claim(p_calendar_id uuid, p_slug text, OUT taken boolean, OUT suggestion text)
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_brand uuid;
  v_try text;
BEGIN
  taken := false;
  IF t.account_id IS NULL OR t.sub_account_id IS NULL
     OR NOT coalesce(permissions.caller_may_tool('calendars.update'), false) THEN
    RAISE EXCEPTION 'only a caller who may change this Sub-account''s Calendars names their booking links'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.calendar_objects o
     WHERE o.sub_account_id = t.sub_account_id AND o.account_id = t.account_id AND o.id = p_calendar_id AND o.kind = 'calendar'
  ) THEN
    RAISE EXCEPTION 'Calendar % is not in this Sub-account', p_calendar_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_slug IS NULL THEN
    UPDATE public.calendar_page_slugs SET current = false
     WHERE sub_account_id = t.sub_account_id AND account_id = t.account_id AND calendar_id = p_calendar_id AND current;
    RETURN;
  END IF;
  IF NOT public.calendars_page_slug_shape(p_slug) THEN
    RAISE EXCEPTION 'a booking link name is 3 to 61 lower-case letters, digits and dashes, not a reserved word'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('calendars:page-slug:' || t.account_id::text || ':' || p_slug, 0));
  SELECT s.brand_id INTO v_brand FROM public.sub_accounts s WHERE s.account_id = t.account_id AND s.id = t.sub_account_id;
  IF NOT public.calendars_page_slug_free(t.account_id, v_brand, t.sub_account_id, p_calendar_id, p_slug) THEN
    taken := true;
    FOR n IN 2..999 LOOP
      v_try := left(p_slug, 60 - length(n::text)) || '-' || n::text;
      IF public.calendars_page_slug_shape(v_try) AND public.calendars_page_slug_free(t.account_id, v_brand, t.sub_account_id, p_calendar_id, v_try) THEN
        suggestion := v_try;
        RETURN;
      END IF;
    END LOOP;
    RETURN;
  END IF;
  UPDATE public.calendar_page_slugs SET current = false
   WHERE sub_account_id = t.sub_account_id AND account_id = t.account_id AND calendar_id = p_calendar_id AND current AND slug <> p_slug;
  INSERT INTO public.calendar_page_slugs (sub_account_id, account_id, slug, calendar_id, current)
  VALUES (t.sub_account_id, t.account_id, p_slug, p_calendar_id, true)
  ON CONFLICT (sub_account_id, account_id, slug) DO UPDATE SET calendar_id = EXCLUDED.calendar_id, current = true;
END
$$;
REVOKE ALL ON FUNCTION calendars_page_slug_claim(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION calendars_page_slug_claim(uuid, text) TO mados_app;

CREATE FUNCTION calendars_page_slug_resolve(p_slug text) RETURNS TABLE (token text, current_slug text)
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_brand uuid;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NOT NULL OR t.on_behalf_of IS NOT NULL
     OR t.principal_kind IS DISTINCT FROM 'visitor' OR t.principal_id NOT LIKE 'host:%' THEN
    RAISE EXCEPTION 'only a visitor of a Brand''s app host, at its Account scope, opens a booking link by name'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT h.brand_id INTO v_brand FROM identity.hosts h
   WHERE h.host = substring(t.principal_id FROM '^host:(.+):[^:]+$') AND h.account_id = t.account_id
     AND h.kind = 'app' AND h.removed_at IS NULL;
  IF v_brand IS NULL OR p_slug IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT o.slug, cur.slug
      FROM public.calendar_page_slugs c
      JOIN public.sub_accounts s ON s.account_id = c.account_id AND s.id = c.sub_account_id AND s.brand_id = v_brand
      JOIN public.calendar_objects o ON o.sub_account_id = c.sub_account_id AND o.account_id = c.account_id AND o.id = c.calendar_id AND o.kind = 'calendar'
      JOIN public.calendar_page_slugs cur ON cur.sub_account_id = c.sub_account_id AND cur.account_id = c.account_id AND cur.calendar_id = c.calendar_id AND cur.current
     WHERE c.account_id = t.account_id AND c.slug = p_slug
       AND tenancy.sub_account_live(c.account_id, c.sub_account_id)
       AND o.deleted_at IS NULL AND o.slug IS NOT NULL
       AND coalesce((o.data->>'active')::boolean, false) AND coalesce((o.data->>'published')::boolean, false)
     ORDER BY c.created_at, c.sub_account_id
     LIMIT 1;
END
$$;
REVOKE ALL ON FUNCTION calendars_page_slug_resolve(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION calendars_page_slug_resolve(text) TO mados_app;
