-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $migration$
DECLARE
  v_columns text;
BEGIN
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO v_columns
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'payments.invoices'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> 'reminded_days';
  REVOKE INSERT, UPDATE ON payments.invoices FROM mados_app;
  EXECUTE format('GRANT INSERT (%s), UPDATE (%s) ON payments.invoices TO mados_app', v_columns, v_columns);
END
$migration$;

CREATE FUNCTION payments.invoice_reminded(p_invoice uuid, p_days int[]) RETURNS int[]
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_days int[];
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'an invoice''s reminders are marked by the platform''s reminders run alone' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE payments.invoices i
     SET reminded_days = ARRAY(
           SELECT DISTINCT d FROM unnest(i.reminded_days || ARRAY(
             SELECT x FROM unnest(p_days) x
              WHERE x = ANY (coalesce((SELECT s.reminder_days FROM payments.settings s WHERE s.sub_account_id = i.sub_account_id AND s.account_id = i.account_id), '{}'::int[]))
           )) d ORDER BY d)
   WHERE i.sub_account_id = t.sub_account_id AND i.account_id = t.account_id AND i.id = p_invoice
     AND i.state = 'sent' AND i.deleted_at IS NULL
  RETURNING i.reminded_days INTO v_days;
  RETURN v_days;
END
$$;
REVOKE ALL ON FUNCTION payments.invoice_reminded(uuid, int[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.invoice_reminded(uuid, int[]) TO mados_app;
