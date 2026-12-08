-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

WITH hid AS (
  SELECT account_id, id, sub_account_id, name, rights, only_assigned, hidden_fields, version, deleted_at,
         gen_random_uuid() AS entry_id, gen_random_uuid() AS event_id
  FROM roles
  WHERE hidden_fields && ARRAY['start', 'end']::text[]
  FOR UPDATE
), changed AS (
  UPDATE roles r
     SET hidden_fields = ARRAY(SELECT u.k FROM unnest(r.hidden_fields) WITH ORDINALITY AS u(k, n) WHERE u.k NOT IN ('start', 'end') ORDER BY u.n)
    FROM hid
   WHERE r.account_id = hid.account_id AND r.id = hid.id
  RETURNING r.account_id, r.id, r.hidden_fields, r.version
), states AS (
  SELECT hid.*, changed.hidden_fields AS hidden_after, changed.version AS version_after,
         jsonb_build_object(
           'name', hid.name,
           'rights', coalesce((SELECT jsonb_agg(x ORDER BY x) FROM unnest(hid.rights) AS x), '[]'::jsonb),
           'onlyAssigned', hid.only_assigned,
           'subAccountId', hid.sub_account_id,
           'deletedAt', CASE WHEN hid.deleted_at IS NULL THEN NULL ELSE to_jsonb(hid.deleted_at) END
         ) AS state
  FROM hid JOIN changed ON changed.account_id = hid.account_id AND changed.id = hid.id
), entries AS (
  INSERT INTO activity_log (account_id, sub_account_id, id, principal_kind, principal_id, on_behalf_of, action, action_class, reason, undo_of)
  SELECT account_id, sub_account_id, entry_id, 'system', 'roles.appointment-times', NULL, 'roles.update', 'irreversible',
         'Appointment times can''t be hidden, so this Role no longer hides an appointment''s start or end.', NULL
  FROM states
  RETURNING account_id, id
), lines AS (
  INSERT INTO activity_log_lines (account_id, entry_id, line, sub_account_id, record_kind, record_id, before, after, version_before, version_after)
  SELECT account_id, entry_id, 0, sub_account_id, 'platform.role', id,
         state || jsonb_build_object('hiddenFields', to_jsonb(hidden_fields)),
         state || jsonb_build_object('hiddenFields', to_jsonb(hidden_after)),
         version, version_after
  FROM states
  RETURNING account_id
)
INSERT INTO outbox_events (event_id, account_id, sub_account_id, kind, record_kind, record_id, record_version, tombstone, activity_id)
SELECT event_id, account_id, sub_account_id, 'change', 'platform.role', id, version_after, false, entry_id
FROM states;
