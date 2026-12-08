-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION contacts_search_added() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.search_values (sub_account_id, account_id, record_id, field, value)
    SELECT n.sub_account_id, n.account_id, n.id, f.field, f.value FROM added n
    CROSS JOIN LATERAL (VALUES ('contact:firstName', n.first_name_folded), ('contact:lastName', n.last_name_folded),
      ('contact:city', n.city_folded), ('contact:companyName', n.company_name_folded)) f(field, value)
    WHERE f.value IS NOT NULL AND f.value <> '';
  RETURN NULL;
END
$$;

CREATE FUNCTION contacts_search_changed() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  WITH changed AS (
    SELECT sub_account_id, account_id, id, first_name_folded, last_name_folded, city_folded, company_name_folded FROM new_rows
    EXCEPT
    SELECT sub_account_id, account_id, id, first_name_folded, last_name_folded, city_folded, company_name_folded FROM old_rows),
  gone AS (
    DELETE FROM public.search_values v USING changed c
    WHERE v.sub_account_id = c.sub_account_id AND v.record_id = c.id
      AND v.field IN ('contact:firstName', 'contact:lastName', 'contact:city', 'contact:companyName'))
  INSERT INTO public.search_values (sub_account_id, account_id, record_id, field, value)
    SELECT c.sub_account_id, c.account_id, c.id, f.field, f.value FROM changed c
    CROSS JOIN LATERAL (VALUES ('contact:firstName', c.first_name_folded), ('contact:lastName', c.last_name_folded),
      ('contact:city', c.city_folded), ('contact:companyName', c.company_name_folded)) f(field, value)
    WHERE f.value IS NOT NULL AND f.value <> '';
  RETURN NULL;
END
$$;

CREATE FUNCTION contacts_search_removed() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  DELETE FROM public.search_values v USING removed o
    WHERE v.sub_account_id = o.sub_account_id AND v.record_id = o.id
      AND v.field IN ('contact:firstName', 'contact:lastName', 'contact:city', 'contact:companyName');
  RETURN NULL;
END
$$;

CREATE FUNCTION contact_values_search_added() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.search_values (sub_account_id, account_id, record_id, field, value)
    SELECT n.sub_account_id, n.account_id, n.contact_id, 'contact:' || n.kind, n.value FROM added n
    WHERE n.kind IN ('email', 'phone') AND n.value <> '';
  RETURN NULL;
END
$$;

CREATE FUNCTION contact_values_search_removed() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  DELETE FROM public.search_values v USING removed o
    WHERE v.sub_account_id = o.sub_account_id AND v.record_id = o.contact_id AND v.field = 'contact:' || o.kind AND v.value = o.value
      AND o.kind IN ('email', 'phone');
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION contacts_search_added() FROM PUBLIC;
REVOKE ALL ON FUNCTION contacts_search_changed() FROM PUBLIC;
REVOKE ALL ON FUNCTION contacts_search_removed() FROM PUBLIC;
REVOKE ALL ON FUNCTION contact_values_search_added() FROM PUBLIC;
REVOKE ALL ON FUNCTION contact_values_search_removed() FROM PUBLIC;

CREATE TRIGGER contacts_search_added AFTER INSERT ON contacts REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION contacts_search_added();
CREATE TRIGGER contacts_search_changed AFTER UPDATE ON contacts REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION contacts_search_changed();
CREATE TRIGGER contacts_search_removed AFTER DELETE ON contacts REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION contacts_search_removed();
CREATE TRIGGER contact_values_search_added AFTER INSERT ON contact_values REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION contact_values_search_added();
CREATE TRIGGER contact_values_search_removed AFTER DELETE ON contact_values REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION contact_values_search_removed();
ALTER TABLE contacts ENABLE ALWAYS TRIGGER contacts_search_added;
ALTER TABLE contacts ENABLE ALWAYS TRIGGER contacts_search_changed;
ALTER TABLE contacts ENABLE ALWAYS TRIGGER contacts_search_removed;
ALTER TABLE contact_values ENABLE ALWAYS TRIGGER contact_values_search_added;
ALTER TABLE contact_values ENABLE ALWAYS TRIGGER contact_values_search_removed;

CREATE INDEX search_values_contact_firstname ON search_values USING gin (value gin_trgm_ops) WHERE field = 'contact:firstName';
CREATE INDEX search_values_contact_lastname ON search_values USING gin (value gin_trgm_ops) WHERE field = 'contact:lastName';
CREATE INDEX search_values_contact_city ON search_values USING gin (value gin_trgm_ops) WHERE field = 'contact:city';
CREATE INDEX search_values_contact_companyname ON search_values USING gin (value gin_trgm_ops) WHERE field = 'contact:companyName';
CREATE INDEX search_values_contact_email ON search_values USING gin (value gin_trgm_ops) WHERE field = 'contact:email';
CREATE INDEX search_values_contact_phone ON search_values USING gin (value gin_trgm_ops) WHERE field = 'contact:phone';

INSERT INTO search_values (sub_account_id, account_id, record_id, field, value)
  SELECT c.sub_account_id, c.account_id, c.id, f.field, f.value FROM contacts c
  CROSS JOIN LATERAL (VALUES ('contact:firstName', c.first_name_folded), ('contact:lastName', c.last_name_folded),
    ('contact:city', c.city_folded), ('contact:companyName', c.company_name_folded)) f(field, value)
  WHERE f.value IS NOT NULL AND f.value <> '';
INSERT INTO search_values (sub_account_id, account_id, record_id, field, value)
  SELECT v.sub_account_id, v.account_id, v.contact_id, 'contact:' || v.kind, v.value FROM contact_values v
  WHERE v.kind IN ('email', 'phone') AND v.value <> '';
