-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE contact_erasures ADD COLUMN kept jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(kept) = 'array');

CREATE FUNCTION public.contact_erasure_keep(p_sub_account uuid, p_account uuid, p_contact uuid, p_module text, p_what text, p_why text, p_ids uuid[])
  RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  IF coalesce(cardinality(p_ids), 0) = 0 THEN
    RETURN;
  END IF;
  IF coalesce(btrim(p_module), '') = '' OR coalesce(btrim(p_what), '') = '' OR coalesce(btrim(p_why), '') = '' THEN
    RAISE EXCEPTION 'what an erasure kept names its module, what it is and why' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.contact_erasures e
     SET kept = e.kept || jsonb_build_array(jsonb_build_object('module', p_module, 'what', p_what, 'why', p_why, 'ids', to_jsonb(p_ids), 'count', cardinality(p_ids)))
   WHERE e.sub_account_id = p_sub_account AND e.account_id = p_account AND e.contact_id = p_contact;
END
$$;
REVOKE ALL ON FUNCTION public.contact_erasure_keep(uuid, uuid, uuid, text, text, text, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.contact_erasure_keep(uuid, uuid, uuid, text, text, text, uuid[]) TO mados_app;

CREATE FUNCTION public.contact_erasure_blank(p_sub_account uuid, p_account uuid, p_contact uuid, p_ids uuid[])
  RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  IF coalesce(cardinality(p_ids), 0) = 0 THEN
    RETURN;
  END IF;
  UPDATE public.contact_erasures e
     SET object_ids = ARRAY(SELECT DISTINCT x FROM unnest(e.object_ids || p_ids) AS x)
   WHERE e.sub_account_id = p_sub_account AND e.account_id = p_account AND e.contact_id = p_contact;
END
$$;
REVOKE ALL ON FUNCTION public.contact_erasure_blank(uuid, uuid, uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.contact_erasure_blank(uuid, uuid, uuid, uuid[]) TO mados_app;
