-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $$
BEGIN
  IF to_regclass('public.client_settings') IS NOT NULL THEN
    UPDATE public.client_settings c
       SET time_zone = o.data ->> 'value', version = c.version + 1
      FROM public.platform_objects o
     WHERE o.kind = 'setting' AND o.data ->> 'key' = 'general.time-zone' AND o.deleted_at IS NULL
       AND o.sub_account_id = c.sub_account_id AND o.account_id = c.account_id
       AND jsonb_typeof(o.data -> 'value') = 'string' AND c.time_zone IS DISTINCT FROM o.data ->> 'value';
  END IF;
  UPDATE public.platform_objects
     SET deleted_at = now(), version = version + 1, updated_at = now()
   WHERE kind = 'setting' AND data ->> 'key' = 'general.time-zone' AND sub_account_id IS NOT NULL AND deleted_at IS NULL;
END
$$;
