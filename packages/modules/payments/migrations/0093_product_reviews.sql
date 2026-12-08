-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE payments.product_reviews (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  product_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  order_id uuid,
  verified boolean NOT NULL DEFAULT false,
  via text NOT NULL CHECK (via IN ('order-link', 'product-page')),
  rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  title text NOT NULL DEFAULT '' CHECK (length(title) <= 120),
  body text NOT NULL DEFAULT '' CHECK (length(body) <= 5000),
  author text NOT NULL DEFAULT '' CHECK (length(author) <= 100),
  has_photo boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('pending', 'published', 'hidden')),
  reply_body text CHECK (reply_body IS NULL OR length(reply_body) BETWEEN 1 AND 4000),
  reply_by text,
  replied_at timestamptz,
  reply_draft text CHECK (reply_draft IS NULL OR length(reply_draft) BETWEEN 1 AND 4000),
  edit_secret_sha256 text,
  submitted_at timestamptz NOT NULL,
  edited_at timestamptz,
  published_at timestamptz,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX product_reviews_one_per_contact ON payments.product_reviews (sub_account_id, account_id, product_id, contact_id) WHERE deleted_at IS NULL AND via = 'order-link';
CREATE INDEX product_reviews_by_product ON payments.product_reviews (sub_account_id, account_id, product_id, status, submitted_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX product_reviews_by_time ON payments.product_reviews (sub_account_id, account_id, submitted_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX product_reviews_by_contact ON payments.product_reviews (sub_account_id, account_id, contact_id);
CREATE UNIQUE INDEX product_reviews_edit_secret ON payments.product_reviews (sub_account_id, account_id, edit_secret_sha256) WHERE edit_secret_sha256 IS NOT NULL;

CREATE TABLE payments.product_review_photos (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  review_id uuid NOT NULL,
  content_type text NOT NULL CHECK (content_type = 'image/jpeg'),
  content bytea,
  size integer NOT NULL CHECK (size >= 0 AND size <= 3145728),
  width integer NOT NULL CHECK (width >= 0),
  height integer NOT NULL CHECK (height >= 0),
  created_at timestamptz NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, review_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE payments.order_review_links (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  token text NOT NULL,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, order_id),
  UNIQUE (sub_account_id, account_id, token),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['product_reviews', 'product_review_photos', 'order_review_links'] LOOP
    EXECUTE format('ALTER TABLE payments.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE payments.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON payments.%I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format($p$CREATE POLICY app_in_scope ON payments.%I TO mados_app
      USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
      WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))$p$, t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON payments.%I TO mados_app', t);
  END LOOP;
END
$$;

INSERT INTO secrets.plain_columns (relation, column_name, why, bearer) VALUES
  ('payments.product_reviews', 'edit_secret_sha256', 'The SHA-256 of the long random secret a product page''s review form answered its author once, to change that review again; the secret itself is kept nowhere.', false),
  ('payments.order_review_links', 'token', 'An order''s review link: whoever holds it reviews what the order bought as its Contact, verified, as a page token does.', true);

ALTER TABLE payments.settings ADD COLUMN product_reviews jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(product_reviews) = 'object');

INSERT INTO tenancy.public_tokens (sub_account_id, account_id, kind, token_sha256)
  SELECT p.sub_account_id, p.account_id, 'payments.product', tenancy.public_token_sha256(p.id::text)
    FROM payments.products p
   WHERE p.deleted_at IS NULL
ON CONFLICT DO NOTHING;

CREATE FUNCTION public.payments_forget_erased_reviews() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_blanked uuid[];
BEGIN
  WITH blanked AS (
    UPDATE payments.product_reviews r
       SET title = '', body = '', author = '', has_photo = false, reply_body = NULL, reply_by = NULL, reply_draft = NULL,
           edit_secret_sha256 = NULL, status = 'hidden', deleted_at = coalesce(r.deleted_at, now()), version = r.version + 1
     WHERE r.sub_account_id = NEW.sub_account_id AND r.account_id = NEW.account_id AND r.contact_id = NEW.contact_id
       AND (r.deleted_at IS NULL OR r.body <> '' OR r.title <> '' OR r.author <> '' OR r.has_photo
            OR r.reply_body IS NOT NULL OR r.reply_draft IS NOT NULL OR r.edit_secret_sha256 IS NOT NULL)
    RETURNING r.id)
  SELECT coalesce(array_agg(id), '{}') INTO v_blanked FROM blanked;
  UPDATE payments.product_review_photos ph
     SET content = NULL, size = 0, width = 0, height = 0, version = ph.version + 1
   WHERE ph.sub_account_id = NEW.sub_account_id AND ph.account_id = NEW.account_id AND ph.content IS NOT NULL
     AND ph.review_id IN (SELECT r.id FROM payments.product_reviews r WHERE r.sub_account_id = NEW.sub_account_id AND r.account_id = NEW.account_id AND r.contact_id = NEW.contact_id);
  PERFORM public.contact_erasure_blank(NEW.sub_account_id, NEW.account_id, NEW.contact_id, v_blanked);
  UPDATE payments.order_review_links l
     SET deleted_at = now(), version = l.version + 1
   WHERE l.sub_account_id = NEW.sub_account_id AND l.account_id = NEW.account_id AND l.contact_id = NEW.contact_id AND l.deleted_at IS NULL;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.payments_forget_erased_reviews() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.payments_forget_erased_reviews() TO mados_app;

CREATE TRIGGER payments_forget_erased_reviews AFTER INSERT ON public.contact_erasures
  FOR EACH ROW EXECUTE FUNCTION public.payments_forget_erased_reviews();
