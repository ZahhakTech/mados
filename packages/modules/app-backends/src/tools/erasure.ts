// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, dbOf, kept, placeOf, recordTool, rows } from '@mados/record-core';
import { EventJobInput, ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { isoNow } from '../deps.ts';
import { MODULE, loadUser } from '../store.ts';
import { APP_DATA } from './rows.ts';
import { eraseUser } from './users.ts';

const ERASED = 'contacts.erased';
const EMPTIED = 'sites.trash.emptied';
const ERASURE_READ = 'contacts.erasures.get';

async function erasedHere(context: ToolContext, eventId: string, contactId: string): Promise<boolean> {
  const read = await context.tools.call(ERASURE_READ, { id: contactId });
  if (read.ok) return true;
  if (read.error.code !== 'not_found') throw new ToolError(read.error);
  console.warn(JSON.stringify({ message: 'sites.backend.users.erase-linked: contacts.erased names no erased Contact; nothing erased', eventId, contactId }));
  return false;
}

export function erasureTools(): AnyTool[] {
  const erased = recordTool({
    name: 'sites.backend.users.erase-linked',
    title: "Erase the app users of an erased Contact",
    description: "The platform's own job: once a Contact is erased, erases every app user linked to them, in any project, with every row they own.",
    input: EventJobInput,
    output: z.object({ users: z.number().int(), rows: z.number().int() }),
    tables: ['app_backend_users', 'app_backend_rows', 'app_backend_sessions'],
    actionClass: 'irreversible',
    undo: { none: 'Erasure is permanent.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'delete' },
    copy: APP_DATA,
    onEvents: [ERASED],
    platformCalls: [ERASURE_READ],
    examples: [{ eventId: EXAMPLE_ID, type: ERASED, recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.recordId === null) return kept(context, { users: 0, rows: 0 });
      if (!(await erasedHere(context, input.eventId, input.recordId))) return kept(context, { users: 0, rows: 0 });
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = isoNow(context);
      const linked = await rows<{ id: string }>(
        db,
        `SELECT id FROM app_backend_users WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND NOT (status = 'deleted' AND subject IS NULL AND email = 'erased@erased.invalid') ORDER BY id`,
        [place.subAccountId, place.accountId, input.recordId],
      );
      let users = 0;
      let erasedRows = 0;
      for (const { id } of linked) {
        const user = await loadUser(db, place, id, true);
        if (!user) continue;
        erasedRows += await eraseUser(context, db, place, user, now);
        users++;
      }
      const answer = { users, rows: erasedRows };
      return users === 0 ? kept(context, answer) : answer;
    },
  });
  const purge = recordTool({
    name: 'sites.backend.purge',
    title: "Purge the backends of projects emptied from the trash",
    description: "The platform's own job: once the Sites trash is emptied, purges the backend of each project purged with it: every row's values and every app user's email go for good, their sessions and links end, and its functions and tables are cleared.",
    input: EventJobInput,
    output: z.object({ projects: z.number().int(), rows: z.number().int(), users: z.number().int() }),
    tables: ['app_backends', 'app_backend_rows', 'app_backend_users', 'app_backend_sessions', 'app_backend_links'],
    actionClass: 'irreversible',
    undo: { none: 'Purged data is gone for good.' },
    principals: ['system'],
    purges: true,
    permission: { module: MODULE, action: 'delete' },
    copy: APP_DATA,
    onEvents: [EMPTIED],
    examples: [{ eventId: EXAMPLE_ID, type: EMPTIED, recordKind: null, recordId: null }],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = isoNow(context);
      const purged = await rows<{ project_id: string }>(
        db,
        `SELECT b.project_id FROM app_backends b JOIN sites_projects p ON p.sub_account_id = b.sub_account_id AND p.account_id = b.account_id AND p.id = b.project_id
          WHERE b.sub_account_id = $1 AND b.account_id = $2 AND b.purged_at IS NULL AND (p.purged_at IS NOT NULL OR p.purge_at <= $3::timestamptz) ORDER BY b.project_id FOR UPDATE OF b`,
        [place.subAccountId, place.accountId, now],
      );
      let rowCount = 0;
      let userCount = 0;
      for (const { project_id: projectId } of purged) {
        const args = [place.subAccountId, place.accountId, projectId, now];
        const gone = await db.query(`UPDATE app_backend_rows SET data = '{}'::jsonb, deleted_at = coalesce(deleted_at, $4::timestamptz), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3`, args);
        const users = await db.query(
          `UPDATE app_backend_users SET email = 'erased@erased.invalid', subject = NULL, contact_id = NULL, status = 'deleted', permission_version = permission_version + 1, version = version + 1, updated_at = $4
            WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3`,
          args,
        );
        await db.query('UPDATE app_backend_sessions SET ended_at = coalesce(ended_at, $4::timestamptz) WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3', args);
        await db.query(
          `UPDATE app_backend_links l SET used_at = coalesce(l.used_at, $4::timestamptz) FROM app_backend_users u
            WHERE l.sub_account_id = $1 AND l.account_id = $2 AND u.sub_account_id = l.sub_account_id AND u.account_id = l.account_id AND u.id = l.user_id AND u.project_id = $3`,
          args,
        );
        await db.query(`UPDATE app_backends SET tables = '[]', functions = '{}', app_role = NULL, purged_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3`, args);
        rowCount += gone.rowCount ?? 0;
        userCount += users.rowCount ?? 0;
      }
      const answer = { projects: purged.length, rows: rowCount, users: userCount };
      if (purged.length === 0) return kept(context, answer);
      context.activity.event({ type: 'sites.backend.purged', schemaVersion: 1, data: answer });
      return answer;
    },
  });
  return [erased, purge];
}
