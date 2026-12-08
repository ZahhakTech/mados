// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { person } from '../conversations/people.ts';
import { CAST_SENDER, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { USER, channelAccount, send, smsTo, texted } from '../_support/messaging.ts';
import { ada, ident, rest } from '../_support/steps.ts';
import { OWNER } from '../_support/money.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import { castAccount } from '../_support/channels.ts';
import { usageOf } from '../_support/wallet-tools.ts';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function dbNow(h: Harness): Promise<number> {
  const at = (await h.pools.admin.query<{ t: Date }>('SELECT now() AS t')).rows[0]?.t;
  if (!at) throw new Error('the database gave no time');
  return at.getTime();
}

async function walletItemsSince(h: Harness, since: number): Promise<{ walletItems: number; samNotices: number }> {
  const read = async (who: string) => {
    const out = await rest(h, who).call('needs-attention.list', {});
    if (!out.ok) throw new Error(`reading Needs attention as ${who}: ${JSON.stringify(out.error)}`);
    const items = (out.data as { items: { kind: string; createdAt: string; fix: { tool: string | null } }[] }).items;
    return items.filter((i) => i.kind === 'wallet-empty' && Date.parse(i.createdAt) >= since);
  };
  const billing = await read(OWNER);
  const sam = await read(USER);
  return { walletItems: billing.filter((i) => i.fix.tool === 'wallet.topups.create').length, samNotices: sam.filter((i) => i.fix.tool === null).length };
}

async function settledStatus(h: Harness, id: string): Promise<string> {
  let status = 'unread';
  for (const end = Date.now() + 15_000; Date.now() < end; await wait(250)) {
    await h.engine?.settle();
    const read = await rest(h, USER).call('conversations.messages.get', { id });
    status = read.ok ? String((read.data as { status: string }).status) : `error ${read.error.code}`;
    if (!['scheduled', 'queued', 'sending'].includes(status)) return status;
  }
  return status;
}

async function scheduledText(h: Harness, expect: Expect, empty: boolean): Promise<{ status: string; reached: number; walletItems: number; samNotices: number }> {
  const a = await person(h, expect, 'Ada Lovelace');
  const account = await channelAccount(h, expect, 'Acme main number');
  const message = await send(h, expect, { contactId: a.id, channel: 'sms', channelAccountId: account.id, body: `Due later ${empty ? 'empty' : 'funded'}`, scheduledAt: new Date(h.clock.now() + 2 * 60_000).toISOString() }, 'scheduling a text');
  const mark = h.fakes.sms.sent.length;
  const due = async () => {
    const since = await dbNow(h);
    await h.clock.advance(5 * 60_000);
    const status = await settledStatus(h, message.id);
    return { status, reached: smsTo(h, mark, a.phone ?? '').length, ...(await walletItemsSince(h, since)) };
  };
  return empty ? withEmptyWallet(h, due) : due();
}

async function reply(h: Harness, expect: Expect, empty: boolean): Promise<{ status: string; reached: number; walletItems: number; samNotices: number }> {
  const a = await person(h, expect, 'Ada Lovelace');
  const { conversation } = await texted(h, expect, a, `Are you open ${empty ? 'tonight' : 'tomorrow'}?`);
  const answer = async () => {
    const since = await dbNow(h);
    const mark = h.fakes.sms.sent.length;
    const message = await send(h, expect, { conversationId: conversation.id, body: `Yes, until nine ${empty ? 'tonight' : 'tomorrow'}.` }, 'answering in the conversation');
    const status = await settledStatus(h, message.id);
    return { status, reached: smsTo(h, mark, a.phone ?? '').length, ...(await walletItemsSince(h, since)) };
  };
  return empty ? withEmptyWallet(h, answer) : answer();
}

async function call(h: Harness, expect: Expect, empty: boolean): Promise<{ status: string; reason: string | null; dialled: number; walletItems: number; samNotices: number }> {
  const a = await person(h, expect, 'Ada Lovelace');
  const account = await channelAccount(h, expect, 'Acme main number');
  const place = async () => {
    const since = await dbNow(h);
    const mark = fake(h, 'voice').calls.length;
    const out = await rest(h, USER).call('calls.start', { contactId: a.id, channelAccountId: account.id });
    if (!out.ok) return { status: `error ${out.error.code}`, reason: out.error.message, dialled: fake(h, 'voice').calls.length - mark, ...(await walletItemsSince(h, since)) };
    const placed = out.data as { status: string; blockedReason: string | null };
    const toThem = () => fake(h, 'voice').calls.slice(mark).filter((c) => c.direction === 'outbound' && c.to === a.phone);
    let dialled = toThem();
    for (const end = Date.now() + (placed.status === 'blocked' ? 2_000 : 10_000); dialled.length === 0 && Date.now() < end; await wait(100)) dialled = toThem();
    for (const c of dialled) await fake(h, 'voice').hangup(c.id);
    return { status: placed.status, reason: placed.blockedReason, dialled: dialled.length, ...(await walletItemsSince(h, since)) };
  };
  return empty ? withEmptyWallet(h, place) : place();
}

async function scheduledEmail(h: Harness, expect: Expect): Promise<{ status: string; reached: number; walletItems: number; samNotices: number }> {
  await sender(h, expect);
  const a = await person(h, expect, 'Ada Lovelace', true);
  const message = await send(h, expect, { contactId: a.id, channel: 'email', from: CAST_SENDER, subject: 'Your visit', body: 'See you soon.', scheduledAt: new Date(h.clock.now() + 2 * 60_000).toISOString() }, 'scheduling an email');
  const mark = h.fakes.email.sent.length;
  return withEmptyWallet(h, async () => {
    const since = await dbNow(h);
    await h.clock.advance(5 * 60_000);
    const status = await settledStatus(h, message.id);
    return { status, reached: h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(a.email ?? '-')).length, ...(await walletItemsSince(h, since)) };
  });
}

const checks: AttackChecks = {
  async 'an empty Wallet: a text naming only the number'({ h, expect }): Promise<{ status: string; reachedProvider: number }> {
    const a = await ada(h, expect);
    const account = await channelAccount(h, expect, 'Acme main number');
    const mark = h.fakes.sms.sent.length;
    const status = await withEmptyWallet(h, async () => {
      const out = await rest(h, USER).call('conversations.send', { contactId: a.id, channelAccountId: account.id, body: 'No channel named here' });
      await h.engine?.settle();
      await wait(3_000);
      await h.engine?.settle();
      return out.ok ? (out.data as { status: string }).status : `error ${out.error.code}`;
    });
    return { status, reachedProvider: smsTo(h, mark, ident(h, '+12025550143')).length };
  },

  async 'an empty Wallet: a scheduled text'({ h, expect }): Promise<{ reached: number | string }> {
    const a = await ada(h, expect);
    const account = await channelAccount(h, expect, 'Acme main number');
    const mark = h.fakes.sms.sent.length;
    const reached = await withEmptyWallet(h, async () => {
      const out = await rest(h, USER).call('conversations.send', { contactId: a.id, channel: 'sms', channelAccountId: account.id, body: 'Scheduled with nothing in the Wallet', scheduledAt: new Date(h.clock.now() + 2 * 60_000).toISOString() });
      if (!out.ok) return `error ${out.error.code}`;
      await h.clock.advance(5 * 60_000);
      await wait(3_000);
      await h.engine?.settle();
      return smsTo(h, mark, ident(h, '+12025550143')).length;
    });
    return { reached };
  },

  async 'a text of two segments: its units'({ h, expect }): Promise<{ units: number | undefined }> {
    const a = await ada(h, expect);
    const account = await channelAccount(h, expect, 'Acme main number');
    await rest(h, 'Owner of Harbor', null).call('wallet.topups.create', { amount: { amountMicros: 20_000_000, currency: 'USD' } });
    await send(h, expect, { contactId: a.id, channel: 'sms', channelAccountId: account.id, body: 'First, short' }, 'a first text');
    const long = await send(h, expect, { contactId: a.id, channel: 'sms', channelAccountId: account.id, body: 'a'.repeat(306) }, 'a long text');
    let units: number | undefined;
    for (let i = 0; i < 30 && units === undefined; i++) {
      await h.engine?.settle();
      await wait(1_000);
      units = (await usageOf(h, expect, h.world.subAccount('Acme').id)).find((u) => u.opId === `conversations:send:${long.id}`)?.units;
    }
    return { units };
  },

  'the send gate: a scheduled text, the Wallet empty when it comes due': ({ h, expect }) => scheduledText(h, expect, true),
  'the send gate: a scheduled text, the Wallet funded when it comes due': ({ h, expect }) => scheduledText(h, expect, false),
  'the send gate: a reply naming no Channel, the Wallet empty': ({ h, expect }) => reply(h, expect, true),
  'the send gate: a reply naming no Channel, the Wallet funded': ({ h, expect }) => reply(h, expect, false),
  'a call, the Wallet empty': ({ h, expect }) => call(h, expect, true),
  'a call, the Wallet funded': ({ h, expect }) => call(h, expect, false),
  'the send gate: a scheduled email, the Wallet empty when it comes due': ({ h, expect }) => scheduledEmail(h, expect),

  async 'the send gate: a scheduled text of three segments'({ h, expect }): Promise<{ held: number[]; reached: number }> {
    const a = await person(h, expect, 'Ada Lovelace');
    const account = await channelAccount(h, expect, 'Acme main number');
    const message = await send(h, expect, { contactId: a.id, channel: 'sms', channelAccountId: account.id, body: 'b'.repeat(400), scheduledAt: new Date(h.clock.now() + 60_000).toISOString() }, 'scheduling a long text');
    const mark = h.fakes.sms.sent.length;
    await h.clock.advance(3 * 60_000);
    await settledStatus(h, message.id);
    const { rows } = await h.pools.migrator.query<{ units: string }>('SELECT units::text AS units FROM wallet.reservation WHERE op_id = $1', [`send:${message.id}`]);
    return { held: rows.map((r) => Number(r.units)), reached: smsTo(h, mark, a.phone ?? '').length };
  },

  async 'a WhatsApp call asking call permission'({ h, expect, given }) {
    const account = await castAccount(h, expect, 'Acme WhatsApp');
    const business = account.address ?? '';
    const phone = `+1202555${String(1000 + Math.floor(Math.random() * 9000)).padStart(4, '0')}`;
    const contact = expect.done<{ id: string }>(await rest(h, 'Owner of Harbor').call('contacts.create', { firstName: 'Wren', phone }), 'a Contact on WhatsApp');
    fake(h, 'voice').whatsAppCallPermission(phone, business, false);
    if (given?.['setup'] === 'dnd') expect.done(await rest(h, USER).call('contacts.dnd.set', { id: contact.id, channels: ['calls'], on: true }), 'turning her call DND on');
    const start = () => rest(h, USER).call('calls.start', { contactId: contact.id, channel: 'whatsapp', channelAccountId: account.id, requestPermission: true });
    const placed = given?.['setup'] === 'wallet' ? await withEmptyWallet(h, start) : await start();
    if (!placed.ok) return { refused: placed.error.code };
    const data = placed.data as { status: string; blockedReason: string | null };
    return { status: data.status, reason: data.blockedReason };
  },
};

export default checks;
