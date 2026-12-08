// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as H from '../contracts/helpdesk.ts';
import type { In, Out } from '../contracts/shared.ts';
import { USER, V, fresh } from '../_support/messaging.ts';
import { ADMIN, R, done, entries, rest, type RoleSpec } from '../_support/steps.ts';
import { TICKET_TOOLS, talker } from '../conversations/people.ts';

export { H };

export type Ticket = Out<typeof V.TicketGet>;
export type Article = Out<typeof H.HelpArticleGet>;
export type Centre = Out<typeof H.HelpCentreGet>;
export type Filter = NonNullable<In<typeof H.TicketList>['filter']>;

const EVERY = ['view', 'create', 'edit', 'delete', 'export', 'send'] as const;
const MODULES = ['contacts', 'companies', 'opportunities', 'notes', 'tasks', 'workflows', 'conversations', 'tickets', 'phone', 'email', 'help-centre'] as const;

export function lacking(module: (typeof MODULES)[number], actions: readonly string[], extra: Omit<RoleSpec, 'rights'> = {}): RoleSpec {
  const rights: Record<string, readonly string[]> = {};
  for (const m of MODULES) rights[m] = EVERY;
  rights[module] = EVERY.filter((action) => !actions.includes(action));
  return { rights, ...extra };
}

export function noneIn(module: (typeof MODULES)[number]): RoleSpec {
  return lacking(module, EVERY);
}

export { TICKET_TOOLS };

export async function ticketFor(h: Harness, expect: Expect, name = 'Ada Lovelace', body = fresh('my order arrived broken'), input: Omit<In<typeof V.TicketCreate>, 'conversationId'> = {}) {
  const talk = await talker(h, expect, name, body);
  const opened = await done(expect, rest(h, USER), V.TicketCreate, { conversationId: talk.conversation.id, ...input }, `opening a Ticket from ${name}'s conversation`);
  return { ...talk, ticket: opened };
}

export async function queue(expect: Expect, d: Driver, filter: Filter = {}, sort?: In<typeof H.TicketList>['sort'], what = 'the queue'): Promise<{ tickets: Ticket[]; count: number }> {
  const tickets: Ticket[] = [];
  let cursor: string | undefined;
  let count = -1;
  for (let pages = 0; pages < 50; pages++) {
    const page = await done(expect, d, H.TicketList, { filter, limit: 200, ...(sort ? { sort } : {}), ...(cursor ? { cursor } : {}) }, `listing ${what}`);
    tickets.push(...page.tickets);
    count = page.count;
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  expect.equal(count, tickets.length, `${what}: the count matches the list`);
  return { tickets, count };
}

export const idsOf = (tickets: readonly { id: string }[]): string[] => tickets.map((t) => t.id);

export async function article(
  h: Harness,
  expect: Expect,
  title: string,
  options: { category?: string | null; body?: string; draft?: boolean; d?: Driver } = {},
): Promise<Article> {
  const input: In<typeof H.HelpArticleCreate> = {
    title: fresh(title),
    body: options.body ?? `<p>${title}: what to do, step by step.</p>`,
    category: options.category === undefined ? 'Orders' : options.category,
    status: options.draft ? 'draft' : 'published',
  };
  return done(expect, options.d ?? rest(h, ADMIN), H.HelpArticleCreate, input, `writing the article '${title}'`);
}

export async function centreOf(h: Harness, expect: Expect, subAccount = 'Acme'): Promise<Centre> {
  const admin = subAccount === 'Acme' ? ADMIN : 'Birch Admin';
  return done(expect, rest(h, admin, subAccount), H.HelpCentreGet, {}, `reading ${subAccount}'s help centre`);
}

export function visitor(h: Harness, subAccount = 'Acme'): Driver {
  return h.anonymous('Harbor Digital', subAccount).driver('rest');
}

export function lastPart(url: string): string {
  return new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '';
}

export const CENTRE_TOOLS = ['help-centre.get', 'help-centre.home', 'help-centre.articles.get'] as const;

export async function undoNewest(h: Harness, expect: Expect, d: Driver, ids: readonly string[], what: string): Promise<void> {
  const last = (await entries(h, ids)).at(-1);
  expect.ok(last, `${what}: an Activity log entry about ${ids.join(', ')}`);
  if (!last) return;
  await done(expect, d, R.ActivityUndo, { entryId: last.id }, what);
}
