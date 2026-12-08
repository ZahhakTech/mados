CREATE FUNCTION billing.void_unpaid(p_account_id uuid) RETURNS integer
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  r billing.accounts;
  v_voided integer;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO r FROM billing.accounts WHERE account_id = p_account_id FOR UPDATE;
  IF r.account_id IS NULL OR r.status <> 'past_due' THEN
    RAISE EXCEPTION 'only a past-due Plan''s unpaid invoices are voided' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE billing.invoices SET status = 'void', next_attempt_at = NULL
   WHERE account_id = p_account_id AND status = 'open' AND paid_at IS NULL AND payment_id IS NULL;
  GET DIAGNOSTICS v_voided = ROW_COUNT;
  UPDATE billing.accounts SET status = 'ended', past_due_since = NULL, suspends_at = NULL, cancel_at = NULL WHERE account_id = p_account_id;
  RETURN v_voided;
END
$$;
REVOKE ALL ON FUNCTION billing.void_unpaid(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.void_unpaid(uuid) TO mados_app;
