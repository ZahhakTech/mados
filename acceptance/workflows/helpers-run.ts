// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { ACCOUNT_TOOLS, channelAccount } from '../_support/messaging.ts';
import { C, OWNER, done, getContact, poll, rest, userId, type RoleSpec } from '../_support/workflows.ts';

export async function sender(h: Harness, expect: Expect): Promise<string> {
  return (await channelAccount(h, expect, 'Acme main number')).id;
}
export const SENDER_TOOLS: readonly string[] = ACCOUNT_TOOLS;

export function textsTo(h: Harness, phone: string, mark = 0): { body: string; id: string }[] {
  return h.fakes.sms.sent.slice(mark).filter((m) => m.to === phone);
}

export async function texted(h: Harness, phone: string, mark: number, n = 1, ms = 30_000): Promise<{ body: string; id: string }[]> {
  return poll(async () => {
    const got = textsTo(h, phone, mark);
    return got.length >= n ? got : null;
  }, `${n} text(s) to ${phone}`, ms);
}

export async function tagsOf(h: Harness, expect: Expect, contactId: string, subAccount = 'Acme'): Promise<string[]> {
  return (await getContact(expect, rest(h, OWNER, subAccount), contactId)).tags.map((t) => t.name.toLowerCase());
}

let roles = 0;

export async function withPublisherRole<T>(h: Harness, who: string, spec: RoleSpec, fn: (change: (next: RoleSpec) => Promise<void>, roleId: string) => Promise<T>): Promise<T> {
  const owner = await h.tenant(OWNER, null);
  const made = await h.roles.create(owner, { name: `Publisher role ${Date.now().toString(36)}${++roles}`, ...spec });
  if (!made.id) throw new Error('the Role has no id');
  const roleId = made.id;
  await h.roles.assign(owner, userId(h, who), { roleId });
  const change = async (next: RoleSpec) => {
    await h.roles.update(await h.tenant(OWNER, null), roleId, { rights: next.rights, ...(next.hiddenFields ? { hiddenFields: next.hiddenFields } : {}), ...(next.onlyAssigned === undefined ? {} : { onlyAssigned: next.onlyAssigned }) });
  };
  try {
    return await fn(change, roleId);
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), userId(h, who), { builtIn: 'user' });
  }
}

export async function entriesBy(h: Harness, kind: string, id: string): Promise<{ id: string; action: string; onBehalfOf: string | null; recordIds: string[] }[]> {
  const { rows } = await h.pools.migrator.query<{ id: string; action: string; onBehalfOf: string | null; recordIds: string[] | null }>(
    `SELECT e.id, e.action, e.on_behalf_of AS "onBehalfOf",
            (SELECT array_agg(l.record_id::text) FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id) AS "recordIds"
       FROM activity_log e WHERE e.principal_kind = $1 AND e.principal_id = $2 ORDER BY e.at, e.id`,
    [kind, id],
  );
  return rows.map((row) => ({ ...row, recordIds: row.recordIds ?? [] }));
}

export function refuseSms(h: Harness, n: number): { refused: () => number; restore: () => void } {
  const start = h.fakes.sms.refused;
  const busy = { code: 'temporarily_unavailable', message: 'The provider is busy; try again.' };
  h.fakes.sms.failNext(busy, n);
  return { refused: () => h.fakes.sms.refused - start, restore: () => h.fakes.sms.failNext(busy, 0) };
}

export function today(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

export { C, done };
