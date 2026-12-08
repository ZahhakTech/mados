-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('own-providers.recheck', 'Checks a connected provider daily or after a provider failure.', '{own-providers.connect}'),
  ('own-providers.account-recheck', 'Checks the Account’s own connected provider.', '{own-providers.connect}');

CREATE FUNCTION public.platform_own_provider_timer() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM engine.scheduled_event WHERE account_id = OLD.account_id AND sub_account_id IS NOT DISTINCT FROM OLD.sub_account_id
      AND key IN ('own-provider-health:' || OLD.id, 'own-provider-failure:' || OLD.id);
    RETURN OLD;
  END IF;
  IF NEW.deleted_at IS NOT NULL OR NEW.data->>'status' = 'disconnected' OR NEW.data->>'secretId' IS NULL THEN
    DELETE FROM engine.scheduled_event WHERE account_id = NEW.account_id AND sub_account_id IS NOT DISTINCT FROM NEW.sub_account_id
      AND key IN ('own-provider-health:' || NEW.id, 'own-provider-failure:' || NEW.id);
  ELSIF TG_OP = 'INSERT' OR OLD.deleted_at IS NOT NULL OR OLD.data->>'secretId' IS DISTINCT FROM NEW.data->>'secretId' THEN
    INSERT INTO engine.scheduled_event (account_id, sub_account_id, key, type, record_kind, record_id, run_at, tool)
    VALUES (NEW.account_id, NEW.sub_account_id, 'own-provider-health:' || NEW.id, 'own-providers.health-due', 'own-provider',
            NEW.id, now() + interval '1 day', CASE WHEN NEW.sub_account_id IS NULL THEN 'own-providers.account-recheck' ELSE 'own-providers.recheck' END)
    ON CONFLICT (sub_account_id, account_id, key) DO UPDATE SET run_at = excluded.run_at, event_id = NULL, attempts = 0;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.platform_own_provider_timer() FROM PUBLIC;
CREATE TRIGGER own_provider_timer AFTER INSERT OR UPDATE ON public.platform_objects
  FOR EACH ROW WHEN (NEW.kind = 'own-provider') EXECUTE FUNCTION public.platform_own_provider_timer();
CREATE TRIGGER own_provider_timer_end AFTER DELETE ON public.platform_objects
  FOR EACH ROW WHEN (OLD.kind = 'own-provider') EXECUTE FUNCTION public.platform_own_provider_timer();

INSERT INTO engine.scheduled_event (account_id, sub_account_id, key, type, record_kind, record_id, run_at, tool)
SELECT account_id, sub_account_id, 'own-provider-health:' || id, 'own-providers.health-due', 'own-provider',
       id, now() + interval '1 day', CASE WHEN sub_account_id IS NULL THEN 'own-providers.account-recheck' ELSE 'own-providers.recheck' END
  FROM public.platform_objects WHERE kind = 'own-provider' AND deleted_at IS NULL
    AND data->>'status' <> 'disconnected' AND data->>'secretId' IS NOT NULL
ON CONFLICT (sub_account_id, account_id, key) DO NOTHING;

CREATE TABLE platform_own_provider_observations (
  account_id uuid NOT NULL,
  provider_id uuid NOT NULL,
  sub_account_id uuid,
  checked_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, provider_id),
  FOREIGN KEY (account_id, provider_id) REFERENCES platform_objects(account_id, id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);
INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.platform_own_provider_observations', 'moves', 'A provider’s check time follows its connection to the new Account.');
ALTER TABLE platform_own_provider_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_own_provider_observations FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON platform_own_provider_observations TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY observations_here ON platform_own_provider_observations FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id IS NOT DISTINCT FROM tenancy.sub_account_id());
GRANT SELECT ON platform_own_provider_observations TO mados_app;

CREATE FUNCTION public.platform_note_own_provider_check(p_id uuid) RETURNS timestamptz
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO public.platform_own_provider_observations (account_id, provider_id, sub_account_id, checked_at)
  SELECT o.account_id, o.id, o.sub_account_id, now() FROM public.platform_objects o
  WHERE o.account_id = tenancy.account_id() AND o.id = p_id AND o.sub_account_id IS NOT DISTINCT FROM tenancy.sub_account_id()
    AND o.kind = 'own-provider' AND o.deleted_at IS NULL AND o.data->>'status' <> 'disconnected'
    AND (permissions.caller_may_tool('own-providers.check') OR (tenancy.current()).principal_kind = 'system')
  ON CONFLICT (account_id, provider_id) DO UPDATE SET checked_at = greatest(platform_own_provider_observations.checked_at, excluded.checked_at)
  RETURNING checked_at
$$;
REVOKE ALL ON FUNCTION public.platform_note_own_provider_check(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_note_own_provider_check(uuid) TO mados_app;

CREATE FUNCTION public.platform_own_provider_report(p_id uuid, p_status text, p_problem text)
  RETURNS SETOF public.platform_objects
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF tenancy.principal_kind() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'only a scheduled provider check reports health here' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY UPDATE public.platform_objects o
     SET data = o.data || jsonb_build_object('status', p_status, 'problem', p_problem, 'checkedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
         version = o.version + 1, updated_at = now()
   WHERE o.account_id = tenancy.account_id() AND o.sub_account_id IS NOT DISTINCT FROM tenancy.sub_account_id()
     AND o.id = p_id AND o.kind = 'own-provider' AND o.deleted_at IS NULL
     AND o.data->>'status' IN ('healthy', 'failing') AND o.data->>'secretId' IS NOT NULL
     AND ((p_status = 'healthy' AND p_problem IS NULL) OR (p_status = 'failing' AND length(p_problem) > 0))
  RETURNING o.*;
END
$$;
REVOKE ALL ON FUNCTION public.platform_own_provider_report(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_own_provider_report(uuid, text, text) TO mados_app;
