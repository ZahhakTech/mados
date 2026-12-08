-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION companies_search_added() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.search_values (sub_account_id, account_id, record_id, field, value)
    SELECT n.sub_account_id, n.account_id, n.id, f.field, f.value FROM added n
    CROSS JOIN LATERAL (VALUES ('company:name', n.name_folded), ('company:city', n.city_folded), ('company:domain', n.domain),
      ('company:email', n.email), ('company:phone', n.phone)) f(field, value)
    WHERE f.value IS NOT NULL AND f.value <> '';
  RETURN NULL;
END
$$;

CREATE FUNCTION companies_search_changed() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  WITH changed AS (
    SELECT sub_account_id, account_id, id, name_folded, city_folded, domain, email, phone FROM new_rows
    EXCEPT
    SELECT sub_account_id, account_id, id, name_folded, city_folded, domain, email, phone FROM old_rows),
  gone AS (
    DELETE FROM public.search_values v USING changed c
    WHERE v.sub_account_id = c.sub_account_id AND v.record_id = c.id AND v.field LIKE 'company:%')
  INSERT INTO public.search_values (sub_account_id, account_id, record_id, field, value)
    SELECT c.sub_account_id, c.account_id, c.id, f.field, f.value FROM changed c
    CROSS JOIN LATERAL (VALUES ('company:name', c.name_folded), ('company:city', c.city_folded), ('company:domain', c.domain),
      ('company:email', c.email), ('company:phone', c.phone)) f(field, value)
    WHERE f.value IS NOT NULL AND f.value <> '';
  RETURN NULL;
END
$$;

CREATE FUNCTION companies_search_removed() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  DELETE FROM public.search_values v USING removed o
    WHERE v.sub_account_id = o.sub_account_id AND v.record_id = o.id AND v.field LIKE 'company:%';
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION companies_search_added() FROM PUBLIC;
REVOKE ALL ON FUNCTION companies_search_changed() FROM PUBLIC;
REVOKE ALL ON FUNCTION companies_search_removed() FROM PUBLIC;

CREATE TRIGGER companies_search_added AFTER INSERT ON companies REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION companies_search_added();
CREATE TRIGGER companies_search_changed AFTER UPDATE ON companies REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION companies_search_changed();
CREATE TRIGGER companies_search_removed AFTER DELETE ON companies REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION companies_search_removed();
ALTER TABLE companies ENABLE ALWAYS TRIGGER companies_search_added;
ALTER TABLE companies ENABLE ALWAYS TRIGGER companies_search_changed;
ALTER TABLE companies ENABLE ALWAYS TRIGGER companies_search_removed;

CREATE INDEX search_values_company_name ON search_values USING gin (value gin_trgm_ops) WHERE field = 'company:name';
CREATE INDEX search_values_company_city ON search_values USING gin (value gin_trgm_ops) WHERE field = 'company:city';
CREATE INDEX search_values_company_domain ON search_values USING gin (value gin_trgm_ops) WHERE field = 'company:domain';
CREATE INDEX search_values_company_email ON search_values USING gin (value gin_trgm_ops) WHERE field = 'company:email';
CREATE INDEX search_values_company_phone ON search_values USING gin (value gin_trgm_ops) WHERE field = 'company:phone';

INSERT INTO search_values (sub_account_id, account_id, record_id, field, value)
  SELECT c.sub_account_id, c.account_id, c.id, f.field, f.value FROM companies c
  CROSS JOIN LATERAL (VALUES ('company:name', c.name_folded), ('company:city', c.city_folded), ('company:domain', c.domain),
    ('company:email', c.email), ('company:phone', c.phone)) f(field, value)
  WHERE f.value IS NOT NULL AND f.value <> '';
