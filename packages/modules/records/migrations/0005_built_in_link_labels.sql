-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION records_built_in_labels(p_sub uuid, p_account uuid) RETURNS void
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
  INSERT INTO link_labels (sub_account_id, account_id, id, name, other_name, from_kind, to_kind, from_many, to_many, automatic)
  SELECT p_sub, p_account, gen_random_uuid(), 'Ticket', b.other_name, 'ticket', b.to_kind, true, true, true
    FROM (VALUES ('company', 'Company'), ('opportunity', 'Opportunity')) AS b(to_kind, other_name)
   WHERE NOT EXISTS (SELECT 1 FROM link_labels l WHERE l.sub_account_id = p_sub AND l.account_id = p_account
                       AND l.from_kind = 'ticket' AND l.to_kind = b.to_kind AND l.automatic AND l.deleted_at IS NULL)
  ON CONFLICT DO NOTHING
$$;
REVOKE ALL ON FUNCTION records_built_in_labels(uuid, uuid) FROM PUBLIC;

CREATE FUNCTION records_sub_account_made() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM records_built_in_labels(NEW.id, NEW.account_id);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION records_sub_account_made() FROM PUBLIC;

CREATE TRIGGER records_built_in_labels AFTER INSERT ON sub_accounts FOR EACH ROW EXECUTE FUNCTION records_sub_account_made();

SELECT records_built_in_labels(s.id, s.account_id) FROM sub_accounts s;
