-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE client_plan_restart_quotes (
  account_id uuid NOT NULL REFERENCES accounts(id),
  sub_account_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  quote jsonb NOT NULL CHECK (jsonb_typeof(quote) = 'object'),
  PRIMARY KEY (account_id, sub_account_id, subscription_id)
);
ALTER TABLE client_plan_restart_quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_plan_restart_quotes FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON client_plan_restart_quotes TO mados_migrator USING (true) WITH CHECK (true);
INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.client_plan_restart_quotes', 'stays', 'A pending hosted checkout is sold by the original Account on its own payment account.');

ALTER TABLE plan_subscriptions ADD COLUMN restart_quote jsonb;
GRANT INSERT (restart_quote) ON plan_subscriptions TO mados_app;

CREATE FUNCTION account_complete_restart_quote() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM public.client_plan_restart_quotes q
    WHERE q.account_id = NEW.account_id AND q.sub_account_id = NEW.sub_account_id
      AND q.subscription_id = NEW.id AND q.quote = NEW.restart_quote;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION account_complete_restart_quote() FROM PUBLIC;
CREATE TRIGGER account_complete_restart_quote AFTER INSERT ON plan_subscriptions FOR EACH ROW
  WHEN (NEW.restart_from_id IS NOT NULL AND NEW.restart_quote IS NOT NULL)
  EXECUTE FUNCTION account_complete_restart_quote();
