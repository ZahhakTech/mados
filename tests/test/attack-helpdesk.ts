// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { RoleAction } from '@mados/tools';
import type { Driver, Harness } from '../src/index.ts';
import { connectNumber, contact, fresh, must, ok, phone, textIn } from './attack-conversations.ts';
import { OWNER, STAFF_ACTIONS, rest, type RoleSpec } from './attack-records.ts';

export { OWNER, rest };

export const ADMIN = 'Acme Admin';

const MODULES = ['contacts', 'companies', 'opportunities', 'notes', 'tasks', 'workflows', 'conversations', 'tickets', 'phone', 'email', 'help-centre'] as const;

export function lacking(module: (typeof MODULES)[number], actions: readonly RoleAction[], extra: Omit<RoleSpec, 'rights'> = {}): RoleSpec {
  const rights: Record<string, readonly RoleAction[]> = {};
  for (const m of MODULES) rights[m] = STAFF_ACTIONS;
  rights[module] = STAFF_ACTIONS.filter((action) => !actions.includes(action));
  return { rights, ...extra };
}

export interface TicketOut {
  id: string;
  conversationId: string;
  contactId: string;
  status: string;
  assigneeId: string | null;
  subject?: string;
  tags?: string[];
  fields?: Record<string, unknown>;
  links: { kind: string; id: string }[];
}

const numbers = new WeakMap<Harness, string>();

async function acmeNumber(h: Harness): Promise<string> {
  const known = numbers.get(h);
  if (known) return known;
  const made = (await connectNumber(h, 'Acme')).number;
  numbers.set(h, made);
  return made;
}

export async function ticketFor(h: Harness, name = 'Ada Lovelace', body = fresh('my order arrived broken'), input: Record<string, unknown> = {}) {
  const to = await acmeNumber(h);
  const [firstName = 'Ada', ...rest_] = name.split(' ');
  const person = await contact(h, { firstName, ...(rest_.length ? { lastName: rest_.join(' ') } : {}), phone: phone() });
  must(person.phone !== null, 'the Contact has a phone');
  const status = await textIn(h, person.phone, to, body);
  must(status >= 200 && status < 300, `the text came in (status ${status})`);
  const sam = rest(h, 'Sam');
  let conversation: { id: string } | undefined;
  for (let i = 0; i < 100 && !conversation; i++) {
    conversation = ok<{ conversations: { id: string }[] }>(await sam.call('conversations.list', { filter: { contactId: person.id } }), "listing the Contact's conversations").conversations[0];
    if (!conversation) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  must(conversation !== undefined, `a conversation for ${name}`);
  const ticket = ok<TicketOut>(await sam.call('tickets.create', { conversationId: conversation.id, ...input }), `opening a Ticket from ${name}'s conversation`);
  return { contact: person, conversation, ticket };
}

export async function queue(d: Driver, filter: Record<string, unknown> = {}): Promise<{ tickets: TicketOut[]; count: number }> {
  const tickets: TicketOut[] = [];
  let cursor: string | null = null;
  let count = -1;
  for (let pages = 0; pages < 50; pages++) {
    const page: { tickets: TicketOut[]; count: number; cursor: string | null } = ok(await d.call('tickets.list', { filter, limit: 200, ...(cursor ? { cursor } : {}) }), 'listing the queue');
    tickets.push(...page.tickets);
    count = page.count;
    cursor = page.cursor;
    if (!cursor) break;
  }
  must(count === tickets.length, `the queue's count ${count} matches the ${tickets.length} it lists`);
  return { tickets, count };
}

export interface ArticleOut {
  id: string;
  title: string;
  body: string;
  status: string;
  slug: string | null;
  url: string | null;
}

export async function article(h: Harness, title: string, options: { category?: string | null; body?: string; draft?: boolean } = {}): Promise<ArticleOut> {
  return ok<ArticleOut>(
    await rest(h, ADMIN).call('help-articles.create', {
      title: fresh(title),
      body: options.body ?? `<p>${title}: what to do, step by step.</p>`,
      category: options.category === undefined ? 'Orders' : options.category,
      status: options.draft ? 'draft' : 'published',
    }),
    `writing the article '${title}'`,
  );
}

export async function centreOf(h: Harness, subAccount = 'Acme'): Promise<{ id: string; slug: string; name: string; public: boolean; url: string }> {
  return ok(await rest(h, subAccount === 'Acme' ? ADMIN : 'Birch Admin', subAccount).call('help-centre.get', {}), `reading ${subAccount}'s help centre`);
}

export function visitor(h: Harness, subAccount = 'Acme'): Driver {
  return h.anonymous('Harbor Digital', subAccount).driver('rest');
}

export async function northwind(h: Harness): Promise<{ id: string }> {
  return ok(await rest(h, OWNER).call('companies.create', { name: 'Northwind', domain: `${fresh('northwind').replace(/\s+/g, '-')}.example` }), 'adding Northwind');
}

export async function fieldOn(h: Harness, kind: string, name: string, extra: Record<string, unknown> = {}): Promise<{ id: string; key: string }> {
  const admin = rest(h, ADMIN);
  const listed = ok<{ fields: { id: string; key: string; name: string }[] }>(await admin.call('custom-fields.list', { kind }), `listing ${kind} fields`);
  return listed.fields.find((f) => f.name === name) ?? ok(await admin.call('custom-fields.create', { kind, name, type: 'text', ...extra }), `adding the ${kind} field ${name}`);
}
