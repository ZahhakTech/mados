-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE email_domains d
   SET status = 'failing',
       status_reason = 'Another Sub-account verified this domain, so it stopped sending here. To send from it here again, publish the DNS records shown here and check it again.',
       version = d.version + 1
 WHERE d.status = 'verified' AND d.deleted_at IS NULL
   AND EXISTS (SELECT 1 FROM email_domains o
                WHERE o.domain = d.domain AND o.status = 'verified' AND o.deleted_at IS NULL AND o.sub_account_id <> d.sub_account_id
                  AND (o.checked_at, o.id) > (d.checked_at, d.id));

CREATE UNIQUE INDEX email_domains_one_verified ON email_domains (domain) WHERE status = 'verified' AND deleted_at IS NULL;

CREATE FUNCTION public.email_domain_take(p_id uuid) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_domain text;
  v_entry uuid;
  v_reason constant text := 'Another Sub-account verified this domain, so it stopped sending here. To send from it here again, publish the DNS records shown here and check it again.';
  r record;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL
     OR NOT (permissions.caller_may_tool('email-domains.verify') OR permissions.caller_may_tool('email-domains.recheck')) THEN
    RAISE EXCEPTION 'only a check of a sending domain takes it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT d.domain INTO v_domain FROM public.email_domains d
   WHERE d.sub_account_id = t.sub_account_id AND d.account_id = t.account_id AND d.id = p_id AND d.deleted_at IS NULL;
  IF v_domain IS NULL THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('email.domain-owner:' || v_domain, 0));
  FOR r IN
    UPDATE public.email_domains d SET status = 'failing', status_reason = v_reason, version = d.version + 1
     WHERE d.domain = v_domain AND d.status = 'verified' AND d.deleted_at IS NULL
       AND NOT (d.sub_account_id = t.sub_account_id AND d.account_id = t.account_id AND d.id = p_id)
    RETURNING d.sub_account_id, d.account_id, d.id, d.version, to_jsonb(d) - ARRAY['sub_account_id', 'account_id', 'id', 'version', 'held_since', 'rechecked_at'] AS state
  LOOP
    v_entry := gen_random_uuid();
    INSERT INTO public.activity_log (account_id, sub_account_id, id, principal_kind, principal_id, action, action_class, reason)
      VALUES (r.account_id, r.sub_account_id, v_entry, 'system', 'email-domains', 'email-domains.verify', 'irreversible', 'Another Sub-account verified ' || v_domain || ', so it stopped sending here.');
    INSERT INTO public.activity_log_lines (account_id, entry_id, line, sub_account_id, record_kind, record_id, before, after, version_before, version_after)
      VALUES (r.account_id, v_entry, 1, r.sub_account_id, 'email-domain', r.id, r.state || jsonb_build_object('status', 'verified', 'status_reason', NULL), r.state, r.version - 1, r.version);
    INSERT INTO public.outbox_events (event_id, account_id, sub_account_id, kind, record_kind, record_id, record_version, event_type, schema_version, data, activity_id)
      VALUES (gen_random_uuid(), r.account_id, r.sub_account_id, 'change', 'email-domain', r.id, r.version, NULL, NULL, NULL, v_entry),
             (gen_random_uuid(), r.account_id, r.sub_account_id, 'business', NULL, NULL, NULL, 'email-domains.failing', 1,
              jsonb_build_object('domainId', r.id, 'reason', v_reason, 'attention', jsonb_build_object(
                'key', 'email-domain-failing:email-domain:' || r.id, 'kind', 'email-domain-failing',
                'title', v_domain || ' stopped sending', 'detail', v_reason,
                'about', jsonb_build_object('kind', 'email-domain', 'id', r.id),
                'fix', jsonb_build_object('label', 'Check the domain again', 'tool', 'email-domains.verify', 'input', jsonb_build_object('id', r.id), 'url', NULL),
                'right', jsonb_build_object('module', 'email', 'action', 'manage-settings'))),
              v_entry);
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION public.email_domain_take(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.email_domain_take(uuid) TO mados_app;
