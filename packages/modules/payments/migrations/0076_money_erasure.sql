-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.payments_forget_erased_money() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_id uuid;
  v_blanked uuid[];
  v_ids uuid[];
  v_why text := 'Financial records are kept for the business''s books and tax: amounts, numbers and dates stay, under an id that names no one.';
BEGIN
  FOR v_id IN
    UPDATE payments.subscriptions s
       SET status = 'cancelled', cancel_at_period_end = false, retrying = false, card_token = NULL, version = s.version + 1
     WHERE s.sub_account_id = NEW.sub_account_id AND s.account_id = NEW.account_id AND s.contact_id = NEW.contact_id
       AND (s.status <> 'cancelled' OR s.card_token IS NOT NULL)
    RETURNING s.id
  LOOP
    PERFORM engine.cancel_events('payments.subscription-renew:' || v_id::text);
  END LOOP;

  FOR v_id IN
    UPDATE payments.schedules sc
       SET count = cardinality(sc.issued_invoice_ids), payment_method_id = NULL, version = sc.version + 1
     WHERE sc.sub_account_id = NEW.sub_account_id AND sc.account_id = NEW.account_id AND sc.contact_id = NEW.contact_id
       AND (sc.count IS DISTINCT FROM cardinality(sc.issued_invoice_ids) OR sc.payment_method_id IS NOT NULL)
    RETURNING sc.id
  LOOP
    PERFORM engine.cancel_events('payments.invoice-schedule:' || v_id::text);
  END LOOP;

  WITH blanked AS (
    UPDATE payments.cards c
       SET removed_at = coalesce(c.removed_at, now()), provider_token = '', version = c.version + 1
     WHERE c.sub_account_id = NEW.sub_account_id AND c.account_id = NEW.account_id AND c.contact_id = NEW.contact_id
       AND (c.removed_at IS NULL OR c.provider_token <> '')
    RETURNING c.id)
  SELECT coalesce(array_agg(id), '{}') INTO v_blanked FROM blanked;
  PERFORM public.contact_erasure_blank(NEW.sub_account_id, NEW.account_id, NEW.contact_id, v_blanked);

  UPDATE payments.card_links l
     SET deleted_at = now(), version = l.version + 1
   WHERE l.sub_account_id = NEW.sub_account_id AND l.account_id = NEW.account_id AND l.contact_id = NEW.contact_id AND l.deleted_at IS NULL;

  WITH blanked AS (
    UPDATE payments.checkouts k
       SET email = NULL, phone = NULL, customer = '{}'::jsonb, version = k.version + 1
     WHERE k.sub_account_id = NEW.sub_account_id AND k.account_id = NEW.account_id
       AND (k.email IS NOT NULL OR k.phone IS NOT NULL OR k.customer <> '{}'::jsonb)
       AND (k.contact_id = NEW.contact_id
            OR EXISTS (SELECT 1 FROM payments.orders o
                        WHERE o.sub_account_id = k.sub_account_id AND o.account_id = k.account_id AND o.checkout_id = k.id AND o.contact_id = NEW.contact_id)
            OR EXISTS (SELECT 1 FROM payments.payments p
                        WHERE p.sub_account_id = k.sub_account_id AND p.account_id = k.account_id AND p.checkout_id = k.id AND p.contact_id = NEW.contact_id))
    RETURNING k.id)
  SELECT coalesce(array_agg(id), '{}') INTO v_blanked FROM blanked;
  PERFORM public.contact_erasure_blank(NEW.sub_account_id, NEW.account_id, NEW.contact_id, v_blanked);

  WITH blanked AS (
    UPDATE payments.gift_cards g
       SET email = NULL, version = g.version + 1
     WHERE g.sub_account_id = NEW.sub_account_id AND g.account_id = NEW.account_id AND g.contact_id = NEW.contact_id AND g.email IS NOT NULL
    RETURNING g.id)
  SELECT coalesce(array_agg(id), '{}') INTO v_blanked FROM blanked;
  PERFORM public.contact_erasure_blank(NEW.sub_account_id, NEW.account_id, NEW.contact_id, v_blanked);

  SELECT coalesce(array_agg(i.id ORDER BY i.id), '{}') INTO v_ids FROM payments.invoices i
   WHERE i.sub_account_id = NEW.sub_account_id AND i.account_id = NEW.account_id AND i.contact_id = NEW.contact_id;
  PERFORM public.contact_erasure_keep(NEW.sub_account_id, NEW.account_id, NEW.contact_id, 'payments', 'invoices', v_why, v_ids);
  SELECT coalesce(array_agg(p.id ORDER BY p.id), '{}') INTO v_ids FROM payments.payments p
   WHERE p.sub_account_id = NEW.sub_account_id AND p.account_id = NEW.account_id AND p.contact_id = NEW.contact_id;
  PERFORM public.contact_erasure_keep(NEW.sub_account_id, NEW.account_id, NEW.contact_id, 'payments', 'payments', v_why, v_ids);
  SELECT coalesce(array_agg(r.id ORDER BY r.id), '{}') INTO v_ids FROM payments.refunds r
    JOIN payments.payments p ON p.sub_account_id = r.sub_account_id AND p.account_id = r.account_id AND p.id = r.payment_id
   WHERE r.sub_account_id = NEW.sub_account_id AND r.account_id = NEW.account_id AND p.contact_id = NEW.contact_id;
  PERFORM public.contact_erasure_keep(NEW.sub_account_id, NEW.account_id, NEW.contact_id, 'payments', 'refunds', v_why, v_ids);
  SELECT coalesce(array_agg(o.id ORDER BY o.id), '{}') INTO v_ids FROM payments.orders o
   WHERE o.sub_account_id = NEW.sub_account_id AND o.account_id = NEW.account_id AND o.contact_id = NEW.contact_id;
  PERFORM public.contact_erasure_keep(NEW.sub_account_id, NEW.account_id, NEW.contact_id, 'payments', 'orders', v_why, v_ids);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.payments_forget_erased_money() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.payments_forget_erased_money() TO mados_app;

CREATE TRIGGER payments_forget_erased_money AFTER INSERT ON public.contact_erasures
  FOR EACH ROW EXECUTE FUNCTION public.payments_forget_erased_money();
