// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { forbidden, notFound, one, type Place } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { AccessRule } from './schemas.ts';
import { projectOf, type BackendRow, type TableDef } from './store.ts';

export type Caller =
  | { kind: 'staff' }
  | { kind: 'app' }
  | { kind: 'app-user'; userId: string }
  | { kind: 'visitor' };

export async function callerOf(context: ToolContext, db: ClientBase, place: Place, backend: BackendRow, now: string): Promise<Caller> {
  const { kind, id } = context.tenant.principal;
  if (kind === 'visitor' || kind === 'member') {
    const project = await projectOf(db, place, backend.project_id, now);
    if (!project?.live) throw notFound();
    if (kind === 'visitor') return { kind: 'visitor' };
    const user = await one<{ id: string }>(
      db,
      `SELECT id FROM app_backend_users WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND project_id = $4 AND status = 'active'`,
      [place.subAccountId, place.accountId, id, backend.project_id],
    );
    if (!user) throw notFound();
    return { kind: 'app-user', userId: user.id };
  }
  if (kind === 'app') {
    if (id === backend.app_id) return { kind: 'app' };
    const other = await one<{ project_id: string }>(db, 'SELECT project_id FROM app_backends WHERE account_id = $1 AND app_id = $2', [place.accountId, id]);
    if (other) throw notFound();
  }
  return { kind: 'staff' };
}

export function reach(rule: AccessRule, caller: Caller): 'all' | 'own' | 'none' {
  if (caller.kind === 'staff' || caller.kind === 'app') return 'all';
  switch (rule) {
    case 'anyone':
      return 'all';
    case 'app-users':
      return caller.kind === 'app-user' ? 'all' : 'none';
    case 'own-row':
      return caller.kind === 'app-user' ? 'own' : 'none';
    case 'staff':
      return 'none';
  }
}

const RULE_WORDS: Readonly<Record<AccessRule, string>> = {
  anyone: 'anyone',
  'app-users': 'signed-in app users',
  'own-row': "each row's own app user",
  staff: "the Sub-account's staff",
};

export function refusedBy(table: TableDef, caller: Caller): never {
  const signIn = caller.kind === 'visitor' && table.access !== 'staff' ? ' Sign in to the app first.' : '';
  throw forbidden(`The table "${table.name}" is open only to ${RULE_WORDS[table.access]}.${signIn}`);
}

export function tableOf(backend: BackendRow, name: string): TableDef {
  const table = backend.tables.find((t) => t.name === name);
  if (!table) throw notFound();
  return table;
}
