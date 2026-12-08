// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { userInSubAccount } from './access.ts';
import type { UndoPlace } from './state.ts';

export type ReferenceLookup =
  | { tool: string; input?: (id: string) => Record<string, unknown>; found?: (data: unknown, id: string) => boolean; next?: (data: unknown) => Record<string, unknown> | null }
  | { staff: true }
  | { find: (db: ClientBase, place: UndoPlace, id: string) => Promise<boolean> };

export interface ObjectReference {
  path: string;
  id: string;
  label: string;
  lookup: ReferenceLookup;
}

export interface UnresolvedReference<R extends ObjectReference> {
  reference: R;
  message: string;
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const MOST_PAGES = 50;

export async function unresolvedReferences<R extends ObjectReference>(context: ToolContext, references: readonly R[]): Promise<UnresolvedReference<R>[]> {
  const db = context.db;
  if (!db) throw new Error('unresolvedReferences reads the call\'s tenant transaction; give the runtime a database.');
  const place: UndoPlace = { accountId: context.tenant.accountId, subAccountId: context.tenant.subAccountId };
  const read = new Map<string, 'ok' | 'missing' | 'hidden' | 'skip'>();
  const out: UnresolvedReference<R>[] = [];
  for (const reference of references) {
    const { lookup, id } = reference;
    let found: 'ok' | 'missing' | 'hidden' | 'skip';
    if ('tool' in lookup) {
      const key = `${lookup.tool}\u0000${id}`;
      const known = read.get(key);
      if (known === undefined) {
        let input: Record<string, unknown> | null = lookup.input ? lookup.input(id) : { id };
        found = 'missing';
        for (let page = 0; input !== null && page < MOST_PAGES; page++) {
          const result = await context.tools.call(lookup.tool, input, { key: page === 0 ? reference.path : `${reference.path}.${page}` });
          if (!result.ok) {
            found = result.error.code === 'not_found' || result.error.code === 'invalid_input' ? 'missing' : result.error.code === 'forbidden' ? 'hidden' : 'skip';
            break;
          }
          if (lookup.found === undefined || lookup.found(result.data, id)) {
            found = 'ok';
            break;
          }
          input = lookup.next ? lookup.next(result.data) : null;
          if (input !== null && page === MOST_PAGES - 1) found = 'skip';
        }
        read.set(key, found);
      } else found = known;
    } else if ('staff' in lookup) {
      found = (await staffWorksIn(db, place, id)) ? 'ok' : 'missing';
    } else {
      found = (await lookup.find(db, place, id)) ? 'ok' : 'missing';
    }
    const where = place.subAccountId === null ? 'this Account' : 'this Sub-account';
    if (found === 'missing') out.push({ reference, message: `${capital(reference.label)} named at ${reference.path} is not in ${where}, or was deleted; choose another.` });
    if (found === 'hidden') out.push({ reference, message: `Your Role may not read ${reference.label} named at ${reference.path}, so it cannot be used here.` });
  }
  return out;
}

async function staffWorksIn(db: ClientBase, place: UndoPlace, userId: string): Promise<boolean> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) return false;
  if (place.subAccountId !== null) return (await userInSubAccount(db, { accountId: place.accountId, subAccountId: place.subAccountId }, userId)).ok;
  const { rows } = await db.query('SELECT 1 FROM users WHERE account_id = $1 AND id = $2 AND deactivated_at IS NULL', [place.accountId, userId]);
  return rows.length > 0;
}

export const WORKFLOW_USAGE = 'workflows.usage.find';

export async function workflowsUsing(context: ToolContext, kind: string, ref: string): Promise<{ kind: 'workflow'; id: string; name: string }[]> {
  const found = await context.tools.call(WORKFLOW_USAGE, { kind, ref });
  if (!found.ok) return [];
  const uses = (found.data as { uses?: { workflowId: string; workflowName: string }[] }).uses ?? [];
  return [...new Map(uses.map((u) => [u.workflowId, u.workflowName])).entries()].map(([id, name]) => ({ kind: 'workflow' as const, id, name }));
}
