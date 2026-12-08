// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantContext } from '@mados/shared';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { MailProviderFake } from '../src/fakes-mailbox.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { fund, readySender, signInState } from './attack-email.ts';

export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const ADMIN = 'Acme Admin';
export const OWNER = 'Owner of Harbor';
export const BIRCH_ADMIN = 'Birch Admin';
export const SAM_MAILBOX = 'sam@acme.example';
export const KIM_MAILBOX = 'kim@acme.example';

export async function bootMailSync(): Promise<Harness> {
  return boot({ template: await acceptanceTemplate(), engine: true });
}

export function rest(h: Harness, who: string, subAccount: string | null = 'Acme'): Driver {
  return h.as(who, { subAccount }).driver('rest');
}

export const fake = (h: Harness, provider: 'gmail' | 'outlook'): MailProviderFake => h.fakes[provider];

export async function poll<T>(check: () => Promise<T | null>, what: string, ms = 60_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export const said = (outcome: Outcome) => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 600)}` : JSON.stringify(outcome.error));

export function ok<T = Record<string, unknown>>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${said(outcome)}`);
  return outcome.data as T;
}

export const code = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error.code);

let n = 0;
export const stamp = () => `${Date.now().toString(36)}${(++n).toString(36)}`;

export async function adaAt(h: Harness, address = `ada.${stamp()}@example.com`, subAccount = 'Acme'): Promise<{ id: string; address: string }> {
  const made = ok<{ id: string }>(await rest(h, OWNER, subAccount).call('contacts.create', { firstName: 'Ada', lastName: 'Lovelace', email: address }), `adding Ada (${address}) in ${subAccount}`);
  return { id: made.id, address };
}

export interface Seen {
  id: string;
  conversationId: string;
  direction: string;
  subject: string | null;
  body: string;
  html?: string | null;
  mailboxId?: string | null;
  at: string;
  [key: string]: unknown;
}

export async function conversations(h: Harness, contactId: string, who: string, subAccount = 'Acme'): Promise<Record<string, unknown>[]> {
  return ok<{ conversations: Record<string, unknown>[] }>(await rest(h, who, subAccount).call('conversations.list', { filter: { contactId } }), `${who} lists the Contact's conversations`).conversations;
}

export async function seen(h: Harness, contactId: string, who: string, subAccount = 'Acme'): Promise<Seen[]> {
  const out: Seen[] = [];
  for (const c of await conversations(h, contactId, who, subAccount)) {
    let cursor: string | undefined;
    for (;;) {
      const page = ok<{ messages: Seen[]; cursor?: string | null }>(
        await rest(h, who, subAccount).call('conversations.messages.list', { conversationId: c['id'], limit: 200, ...(cursor ? { cursor } : {}) }),
        `${who} reads a conversation`,
      );
      out.push(...page.messages);
      if (!page.cursor) break;
      cursor = page.cursor;
    }
  }
  return out;
}

export async function count(h: Harness, contactId: string, who: string, text: string, subAccount = 'Acme'): Promise<number> {
  return (await seen(h, contactId, who, subAccount)).filter((m) => (m.subject ?? '').includes(text) || m.body.includes(text)).length;
}

export async function arrives(h: Harness, contactId: string, who: string, text: string, ms = 60_000, subAccount = 'Acme'): Promise<Seen> {
  return poll(async () => (await seen(h, contactId, who, subAccount)).find((m) => (m.subject ?? '').includes(text) || m.body.includes(text)) ?? null, `'${text}' for ${who} in ${subAccount}`, ms);
}

export async function synced(h: Harness, who: string, box: { id: string }, subAccount = 'Acme', ms = 60_000): Promise<void> {
  await poll(async () => {
    const status = ok<{ state: string; backlog: number }>(await rest(h, who, subAccount).call('mailboxes.sync-status', { id: box.id }), 'reading the sync state');
    return status.state === 'up-to-date' && status.backlog === 0 ? true : null;
  }, `the mailbox ${box.id} synced`, ms);
}

export interface Mailbox {
  id: string;
  address: string;
  status: string;
  visibility: string;
}

export async function connected(h: Harness, who: string, provider: 'gmail' | 'outlook', address: string, subAccount = 'Acme'): Promise<Mailbox> {
  const list = ok<{ mailboxes: Mailbox[] }>(await rest(h, who, subAccount).call('mailboxes.list', {}), `listing ${who}'s mailboxes`).mailboxes;
  const found = list.find((m) => m.address === address && m.status === 'connected');
  if (found) return found;
  const code = fake(h, provider).consent(address);
  const state = await signInState(rest(h, who, subAccount), provider);
  return ok<Mailbox>(await rest(h, who, subAccount).call('mailboxes.connect', { provider, credentials: { code, state } }), `connecting ${who}'s ${provider} mailbox ${address} in ${subAccount}`);
}

const defaults = new WeakMap<Harness, string>();

export async function defaultSender(h: Harness): Promise<string> {
  const known = defaults.get(h);
  if (known) return known;
  await fund(h, 'Acme');
  const made = await readySender(h, 'Acme');
  ok(await rest(h, ADMIN).call('email-senders.update', { id: made.id, default: 'sub-account' }), "making it Acme's default sender");
  defaults.set(h, made.address);
  return made.address;
}

export async function mailboxNow(h: Harness, who: string, id: string, subAccount = 'Acme'): Promise<Mailbox | undefined> {
  return ok<{ mailboxes: Mailbox[] }>(await rest(h, who, subAccount).call('mailboxes.list', {}), `listing ${who}'s mailboxes`).mailboxes.find((m) => m.id === id);
}

export const samBox = (h: Harness) => connected(h, 'Sam', 'gmail', SAM_MAILBOX);
export const kimBox = (h: Harness) => connected(h, 'Kim', 'outlook', KIM_MAILBOX);

export const tenant = (accountId: string, subAccountId: string | null, principal: TenantContext['principal']): TenantContext => ({ accountId, subAccountId, principal, permissionVersion: 1 });

export async function signInOf(h: Harness, mailboxId: string): Promise<{ ref: string; sub_account_id: string; account_id: string; refresh_token_id: string | null; status: string; watch_id: string | null }> {
  const { rows } = await h.pools.migrator.query<{ ref: string; sub_account_id: string; account_id: string; refresh_token_id: string | null; status: string; watch_id: string | null }>(
    `SELECT s.ref, s.sub_account_id::text, s.account_id::text, s.refresh_token_id::text, s.status, s.watch_id
     FROM email_mailboxes mb JOIN mail_sync.sign_ins s ON s.ref = mb.credential_ref WHERE mb.id = $1`,
    [mailboxId],
  );
  const row = rows[0];
  if (!row) throw new Error(`no sign-in behind the mailbox ${mailboxId}`);
  return row;
}
