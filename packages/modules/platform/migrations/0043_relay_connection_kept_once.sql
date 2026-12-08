-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('relay-sign-ins.release',
   'A relay that could not be told a sign-in ended is asked again until it has ended it.',
   '{channel-accounts.connect,channel-accounts.disconnect,social-accounts.connect,social-accounts.disconnect,calendars.connections.connect,calendars.connections.disconnect,mailboxes.connect,mailboxes.disconnect}');

DELETE FROM secrets.secrets s
 USING public.platform_objects o
 WHERE o.kind = 'relay-connection' AND o.account_id IS DISTINCT FROM tenancy.install_account_id()
   AND s.account_id = o.account_id AND s.id::text = o.data->>'secretId';
DELETE FROM public.platform_objects
 WHERE kind = 'relay-connection' AND account_id IS DISTINCT FROM tenancy.install_account_id();
