-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE public.plan_signups ADD COLUMN checkout_terms jsonb;

CREATE FUNCTION account_signup_capture_terms() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  SELECT jsonb_build_object('name', p.name, 'price', p.price, 'interval', p.interval,
           'perSeat', p.per_seat, 'seats', p.seats, 'trialDays', p.trial_days, 'setupFee', p.setup_fee,
           'coupons', coalesce((SELECT jsonb_agg(c) FROM jsonb_array_elements(p.coupons) c WHERE c->>'code' = NEW.coupon_code), '[]'::jsonb))
    INTO STRICT NEW.checkout_terms FROM public.client_plans p
   WHERE p.account_id = NEW.account_id AND p.id = NEW.client_plan_id;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION account_signup_capture_terms() FROM PUBLIC;
CREATE TRIGGER account_signup_capture_terms BEFORE INSERT ON public.plan_signups
  FOR EACH ROW EXECUTE FUNCTION account_signup_capture_terms();
