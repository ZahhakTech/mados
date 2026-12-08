-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ad_days ADD COLUMN new_contacts bigint NOT NULL DEFAULT 0 CHECK (new_contacts >= 0);
ALTER TABLE ad_leads ADD COLUMN made_contact boolean NOT NULL DEFAULT false;

CREATE TABLE ad_click_contacts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  noted_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'clicked', 'none')),
  made_at timestamptz,
  click_id text CHECK (click_id IS NULL OR length(click_id) BETWEEN 1 AND 500),
  click_kind text CHECK (click_kind IS NULL OR click_kind IN ('gclid', 'fbclid', 'msclkid', 'ttclid')),
  ad_account_id uuid,
  ad_id uuid,
  PRIMARY KEY (sub_account_id, account_id, contact_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, ad_id) REFERENCES ads (sub_account_id, account_id, id),
  CHECK (status <> 'clicked' OR made_at IS NOT NULL),
  CHECK (ad_id IS NULL OR status = 'clicked')
);
CREATE INDEX ad_click_contacts_open ON ad_click_contacts (sub_account_id, account_id, noted_at) WHERE status = 'pending' OR (status = 'clicked' AND ad_id IS NULL);
CREATE INDEX ad_click_contacts_ad ON ad_click_contacts (sub_account_id, account_id, ad_id) WHERE ad_id IS NOT NULL;
CREATE INDEX ad_lead_forms_ad ON ad_lead_forms (sub_account_id, account_id, ad_id) WHERE ad_id IS NOT NULL;

ALTER TABLE ad_click_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ad_click_contacts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON ad_click_contacts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON ad_click_contacts TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON ad_click_contacts TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.ad_click_contacts', 'moves', 'Which ad brought each of the Sub-account''s new Contacts goes with it.');

COMMENT ON COLUMN ads.publishing_at IS 'The claim of the call publishing the ad now; one whose call died is passed over after two minutes.';
COMMENT ON COLUMN ad_audiences.sending_at IS 'The claim of the call sending the audience now; one whose call died is passed over after two minutes.';

CREATE OR REPLACE FUNCTION public.marketing_forget_erased_ads() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  UPDATE public.ad_leads l SET answers = '{}'
   WHERE l.sub_account_id = NEW.sub_account_id AND l.account_id = NEW.account_id AND l.contact_id = NEW.contact_id AND l.answers <> '{}';
  UPDATE public.ad_conversions c SET click_id = NULL, version = c.version + 1
   WHERE c.sub_account_id = NEW.sub_account_id AND c.account_id = NEW.account_id AND c.contact_id = NEW.contact_id AND c.click_id IS NOT NULL;
  UPDATE public.ad_click_contacts k SET click_id = NULL, click_kind = NULL
   WHERE k.sub_account_id = NEW.sub_account_id AND k.account_id = NEW.account_id AND k.contact_id = NEW.contact_id AND k.click_id IS NOT NULL;
  RETURN NULL;
END
$$;
