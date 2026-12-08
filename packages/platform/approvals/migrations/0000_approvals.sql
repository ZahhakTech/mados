-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE approvals (
  account_id uuid NOT NULL REFERENCES accounts (id),
  sub_account_id uuid,
  id uuid NOT NULL,
  principal_kind text NOT NULL CHECK (principal_kind <> ''),
  principal_id text NOT NULL CHECK (principal_id <> ''),
  on_behalf_of uuid,
  surface text NOT NULL CHECK (surface <> ''),
  tool text NOT NULL CHECK (tool <> ''),
  module text NOT NULL CHECK (module <> ''),
  action text NOT NULL CHECK (action <> ''),
  action_class text NOT NULL CHECK (action_class IN ('read', 'reversible', 'compensatable', 'irreversible')),
  input jsonb NOT NULL,
  input_hash text NOT NULL CHECK (input_hash <> ''),
  sensitive boolean NOT NULL,
  record_count integer CHECK (record_count IS NULL OR record_count >= 0),
  amount_micros bigint CHECK (amount_micros IS NULL OR amount_micros >= 0),
  currency text,
  cost_description text,
  reason text NOT NULL CHECK (reason <> ''),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'rejected', 'used')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  decided_by uuid,
  decided_at timestamptz,
  decision_reason text,
  used_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (account_id, on_behalf_of) REFERENCES users (account_id, id),
  FOREIGN KEY (account_id, decided_by) REFERENCES users (account_id, id),
  CHECK ((amount_micros IS NULL) = (currency IS NULL)),
  CHECK ((status = 'waiting') = (decided_by IS NULL AND decided_at IS NULL)),
  CHECK ((status = 'used') = (used_at IS NOT NULL))
);
CREATE INDEX approvals_by_place ON approvals (account_id, sub_account_id, status, created_at DESC);
CREATE INDEX approvals_waiting ON approvals (account_id, principal_kind, principal_id, tool, input_hash) WHERE status = 'waiting';

CREATE FUNCTION approvals_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'waiting' OR NEW.used_at IS NOT NULL OR NEW.decision_reason IS NOT NULL OR NEW.version <> 1 THEN
      RAISE EXCEPTION 'approvals: a new request starts waiting and undecided';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.account_id, NEW.sub_account_id, NEW.id, NEW.principal_kind, NEW.principal_id, NEW.on_behalf_of, NEW.surface,
      NEW.tool, NEW.module, NEW.action, NEW.action_class, NEW.input, NEW.input_hash, NEW.sensitive, NEW.record_count,
      NEW.amount_micros, NEW.currency, NEW.cost_description, NEW.reason, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.account_id, OLD.sub_account_id, OLD.id, OLD.principal_kind, OLD.principal_id, OLD.on_behalf_of, OLD.surface,
      OLD.tool, OLD.module, OLD.action, OLD.action_class, OLD.input, OLD.input_hash, OLD.sensitive, OLD.record_count,
      OLD.amount_micros, OLD.currency, OLD.cost_description, OLD.reason, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'approvals: what a request asks for never changes';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'approvals: every change bumps the version by one';
  END IF;

  IF OLD.status = 'waiting' AND NEW.status IN ('approved', 'rejected') THEN
    IF tenancy.principal_kind() IS DISTINCT FROM 'user' OR NEW.decided_by::text IS DISTINCT FROM tenancy.principal_id() THEN
      RAISE EXCEPTION 'approvals: only a signed-in User decides, as themselves';
    END IF;
    IF NEW.principal_kind = 'user' AND NEW.principal_id = NEW.decided_by::text THEN
      RAISE EXCEPTION 'approvals: no one decides their own request';
    END IF;
    IF NEW.decided_at >= OLD.expires_at THEN
      RAISE EXCEPTION 'approvals: the request expired before it was decided';
    END IF;
    IF NEW.used_at IS NOT NULL THEN
      RAISE EXCEPTION 'approvals: a decision does not use the approval';
    END IF;
  ELSIF OLD.status = 'approved' AND NEW.status = 'used' THEN
    IF tenancy.principal_kind() IS DISTINCT FROM NEW.principal_kind OR tenancy.principal_id() IS DISTINCT FROM NEW.principal_id THEN
      RAISE EXCEPTION 'approvals: only the principal that asked uses the approval';
    END IF;
    IF NEW.used_at >= OLD.expires_at THEN
      RAISE EXCEPTION 'approvals: the approval expired before it was used';
    END IF;
    IF (NEW.decided_by, NEW.decided_at, NEW.decision_reason) IS DISTINCT FROM (OLD.decided_by, OLD.decided_at, OLD.decision_reason) THEN
      RAISE EXCEPTION 'approvals: using an approval does not change its decision';
    END IF;
  ELSE
    RAISE EXCEPTION 'approvals: a request cannot go from % to %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER approvals_guard BEFORE INSERT OR UPDATE ON approvals FOR EACH ROW EXECUTE FUNCTION approvals_guard();

ALTER TABLE approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON approvals TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_select ON approvals FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id()
    AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
    AND (tenancy.principal_kind() = 'user'
      OR (principal_kind = tenancy.principal_kind() AND principal_id = tenancy.principal_id())));
CREATE POLICY app_insert ON approvals FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id()
    AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
    AND principal_kind = tenancy.principal_kind()
    AND principal_id = tenancy.principal_id()
    AND on_behalf_of IS NOT DISTINCT FROM tenancy.on_behalf_of()::uuid);
CREATE POLICY app_update ON approvals FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id()
    AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
    AND (tenancy.principal_kind() = 'user'
      OR (principal_kind = tenancy.principal_kind() AND principal_id = tenancy.principal_id())))
  WITH CHECK (account_id = tenancy.account_id()
    AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
    AND (tenancy.principal_kind() = 'user'
      OR (principal_kind = tenancy.principal_kind() AND principal_id = tenancy.principal_id())));
GRANT SELECT, INSERT, UPDATE ON approvals TO mados_app;
