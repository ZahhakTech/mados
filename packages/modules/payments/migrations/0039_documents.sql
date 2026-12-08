-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE payments.document_templates (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  title text NOT NULL CHECK (btrim(title) <> '' AND length(title) <= 255),
  project_id uuid NOT NULL,
  project_version int NOT NULL CHECK (project_version > 0),
  template_version int NOT NULL CHECK (template_version > 0),
  body jsonb NOT NULL,
  fields text[] NOT NULL DEFAULT '{}',
  items jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(items) = 'array'),
  payment text NOT NULL DEFAULT 'none' CHECK (payment IN ('none', 'on-sign', 'invoice-after')),
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE payments.document_template_versions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  template_id uuid NOT NULL,
  template_version int NOT NULL CHECK (template_version > 0),
  title text NOT NULL,
  body jsonb NOT NULL,
  project_version int NOT NULL,
  items jsonb NOT NULL,
  payment text NOT NULL,
  saved_at timestamptz NOT NULL,
  saved_by_kind text NOT NULL,
  saved_by_id text NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, template_id, template_version),
  FOREIGN KEY (sub_account_id, account_id, template_id) REFERENCES payments.document_templates (sub_account_id, account_id, id)
);

CREATE TABLE payments.documents (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  template_id uuid NOT NULL,
  template_version int NOT NULL,
  project_id uuid NOT NULL,
  project_version int NOT NULL,
  title text NOT NULL,
  record_kind text CHECK (record_kind IN ('company', 'opportunity')),
  record_id uuid,
  status text NOT NULL CHECK (status IN ('draft', 'sent', 'completed', 'declined', 'withdrawn', 'awaiting-payment')),
  expires_on date,
  items jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(items) = 'array'),
  payment text NOT NULL DEFAULT 'none' CHECK (payment IN ('none', 'on-sign', 'invoice-after')),
  invoice_id uuid,
  shown_pdf bytea NOT NULL,
  shown_sha256 text NOT NULL,
  signed_pdf bytea,
  sha256 text,
  completed_at timestamptz,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, template_id) REFERENCES payments.document_templates (sub_account_id, account_id, id),
  CHECK ((status = 'completed') = (signed_pdf IS NOT NULL AND sha256 IS NOT NULL))
);

CREATE TABLE payments.document_recipients (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  document_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('signer', 'approver', 'viewer')),
  sign_order int CHECK (sign_order >= 0),
  token text,
  status text NOT NULL CHECK (status IN ('waiting', 'sent', 'viewed', 'signed', 'declined')),
  signature jsonb,
  decline_reason text,
  signed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, document_id, contact_id),
  FOREIGN KEY (sub_account_id, account_id, document_id) REFERENCES payments.documents (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX document_recipients_token ON payments.document_recipients (sub_account_id, account_id, token) WHERE token IS NOT NULL;

CREATE TABLE payments.document_events (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  document_id uuid NOT NULL,
  contact_id uuid,
  action text NOT NULL,
  device text,
  seen_sha256 text,
  at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, document_id) REFERENCES payments.documents (sub_account_id, account_id, id)
);
CREATE INDEX document_events_by_document ON payments.document_events (sub_account_id, account_id, document_id, at);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['document_templates', 'document_template_versions', 'documents', 'document_recipients', 'document_events'] LOOP
    EXECUTE format('ALTER TABLE payments.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE payments.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON payments.%I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format('CREATE POLICY app_in_scope ON payments.%I TO mados_app USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids())) WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))', t);
  END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE ON payments.document_templates, payments.documents, payments.document_recipients TO mados_app;
GRANT SELECT, INSERT ON payments.document_template_versions, payments.document_events TO mados_app;

CREATE FUNCTION payments.document_frozen() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF (NEW.shown_pdf, NEW.shown_sha256, NEW.template_id, NEW.template_version, NEW.project_id, NEW.project_version, NEW.title, NEW.record_kind, NEW.record_id, NEW.items, NEW.payment)
     IS DISTINCT FROM (OLD.shown_pdf, OLD.shown_sha256, OLD.template_id, OLD.template_version, OLD.project_id, OLD.project_version, OLD.title, OLD.record_kind, OLD.record_id, OLD.items, OLD.payment) THEN
    RAISE EXCEPTION 'A document keeps what its recipients were shown: it cannot change once made.' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'completed' AND (
       (NEW.status, NEW.signed_pdf, NEW.sha256, NEW.completed_at, NEW.expires_on, NEW.deleted_at) IS DISTINCT FROM (OLD.status, OLD.signed_pdf, OLD.sha256, OLD.completed_at, OLD.expires_on, OLD.deleted_at)
       OR (OLD.invoice_id IS NOT NULL AND NEW.invoice_id IS DISTINCT FROM OLD.invoice_id)) THEN
    RAISE EXCEPTION 'A completed document is frozen: what was signed cannot change.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION payments.document_frozen() FROM PUBLIC;
CREATE TRIGGER document_frozen BEFORE UPDATE ON payments.documents FOR EACH ROW EXECUTE FUNCTION payments.document_frozen();

CREATE FUNCTION payments.document_signature_stands() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF (NEW.document_id, NEW.contact_id, NEW.role) IS DISTINCT FROM (OLD.document_id, OLD.contact_id, OLD.role)
     OR (OLD.status IN ('signed', 'declined')
         AND (NEW.status, NEW.signature, NEW.signed_at, NEW.decline_reason, NEW.sign_order, NEW.deleted_at) IS DISTINCT FROM (OLD.status, OLD.signature, OLD.signed_at, OLD.decline_reason, OLD.sign_order, OLD.deleted_at)) THEN
    RAISE EXCEPTION 'A signature or a decline stands as given.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION payments.document_signature_stands() FROM PUBLIC;
CREATE TRIGGER document_signature_stands BEFORE UPDATE ON payments.document_recipients FOR EACH ROW EXECUTE FUNCTION payments.document_signature_stands();

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('payments.document_recipients', 'token', 'A public page token: the recipient''s signing link carries it, and it is sent to the Contact.');

INSERT INTO outbox_reserved_events (event_type, principals, consumer, why) VALUES
  ('payments.document.due', '{visitor}', 'payments.documents',
   'Takes a document on after a signature: the next recipients'' links, or the signed PDF frozen and sent, as the Sub-account. Only a signer''s own call asks for it this way.');
