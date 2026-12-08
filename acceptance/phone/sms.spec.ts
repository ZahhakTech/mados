// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as CS from '../contracts/consent.ts';
import { fake, since } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, USER, channelAccount, fresh, sms, smsTo, texted, waitMessage, without } from '../_support/messaging.ts';
import { P } from '../_support/phone.ts';
import { ada, bob, call, done, forbidden, mentions, poll, rest, withRole, ident } from '../_support/steps.ts';
import * as V from '../contracts/conversations.ts';
import * as W from '../contracts/workflows.ts';
import { person } from '../conversations/people.ts';

const SEND = [...ACCOUNT_TOOLS, 'contacts.create'];

function namesDay(text: string, at: string): boolean {
  const day = new Date(at);
  const month = day.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  return text.includes(at.slice(0, 10)) || (new RegExp(`\\b${day.getUTCDate()}\\b`).test(text) && text.includes(month));
}

async function carrierBlocked(h: Parameters<typeof sms>[0], expect: Parameters<typeof sms>[1], contactId: string) {
  const first = await sms(h, expect, contactId, 'Your order shipped');
  const providerId = h.fakes.sms.sent.at(-1)?.id ?? '';
  await fake(h, 'sms').report(providerId, 'failed', { errorCode: '21610' });
  await waitMessage(h, expect, first.id, (m) => m.status === 'failed', 'the carrier block to be recorded');
}

export const uses: BindingFile['uses'] = {
  'phone.sms.ac1': SEND,
  'phone.sms.ac2': SEND,
  'phone.sms.ac3': [...SEND, 'conversations.messages.get', 'consent.record'],
  'phone.sms.ac4': [...SEND, ...READ_TOOLS, 'conversations.messages.get'],
  'phone.sms.ac5': SEND,
  'phone.sms.ac6': [...SEND, 'conversations.messages.get'],
  'phone.sms.ac7': [...SEND, 'conversations.texting-volume.get', 'workflows.send-windows.get'],
};

export default {
  'phone.sms.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, 'Acme main number');
    const body = 'x'.repeat(190) + ' thank you';
    const box = await done(expect, rest(h, USER), P.SmsEstimate, { body, contactId: a.id, channelAccountId: main.id }, 'the message box estimates the text');
    expect.equal(box.segments, 2, 'the box shows 2 segments');
    expect.ok(box.cost.amountMicros > 0, 'and their cost');
    const mark = h.fakes.sms.sent.length;
    await sms(h, expect, a.id, body);
    const got = smsTo(h, mark, ident(h, '+12025550143'));
    expect.equal(got.length, 1, 'the fake SMS provider receives one text');
    const text = got[0]?.body ?? '';
    expect.ok(text.startsWith(body) && text.length > body.length, 'the first text carries a footer after the message');
    expect.ok(/stop|opt out/i.test(text.slice(body.length)), 'which says how to opt out');
    expect.equal(got[0]?.from, '+12025550100', 'from Acme main number');
  },
  'phone.sms.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const body = `${'y'.repeat(99)}🙂`;
    const box = await done(expect, rest(h, USER), P.SmsEstimate, { body, contactId: a.id }, 'the box estimates a text with an emoji');
    expect.equal({ segments: box.segments, encoding: box.encoding }, { segments: 2, encoding: 'ucs-2' }, 'the emoji shortens each segment, so 2 segments');
  },
  'phone.sms.ac3': async ({ h, expect }) => {
    const a = await person(h, expect);
    await carrierBlocked(h, expect, a.id);
    await done(
      expect,
      rest(h, USER),
      CS.ConsentRecord,
      {
        contactId: a.id,
        destination: { phone: a.phone ?? '' },
        channel: 'sms',
        purpose: 'marketing',
        source: 'web-form',
        wording: 'Yes, text me offers from Acme.',
      },
      'Ada gives consent again on a web form',
    );
    const mark = h.fakes.sms.sent.length;
    const blocked = await sms(h, expect, a.id, 'Big sale today');
    expect.equal(blocked.status, 'blocked', 'the send is blocked before the carrier');
    expect.equal(since(h.fakes.sms.sent, mark).length, 0, 'nothing reaches the carrier');
    mentions(expect, blocked.statusDetail ?? '', ['START'], 'the message says Ada must text START');
  },
  'phone.sms.ac4': async ({ h, expect }) => {
    const a = await person(h, expect);
    await carrierBlocked(h, expect, a.id);
    await texted(h, expect, a, 'START');
    const mark = h.fakes.sms.sent.length;
    const sent = await sms(h, expect, a.id, 'Welcome back');
    expect.ok(sent.status !== 'blocked', 'the block is lifted');
    expect.ok(smsTo(h, mark, a.phone ?? '').some((m) => m.body.startsWith('Welcome back')), 'and the text goes');
  },
  'phone.sms.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, 'Acme main number');
    const mark = h.fakes.sms.sent.length;
    await withRole(h, USER, without('conversations', ['send']), async () => {
      forbidden(expect, await call(rest(h, USER), V.Send, { contactId: a.id, channel: 'sms', channelAccountId: main.id, body: 'Hi' }), 'texting without send in Conversations');
    });
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing is sent');
  },
  'phone.sms.ac6': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    h.fakes.sms.failNext({ code: '30007', message: 'Message filtered by the carrier as likely spam.' });
    const message = await sms(h, expect, b.id, 'Claim your prize now');
    const failed = await waitMessage(h, expect, message.id, (m) => m.status === 'failed', 'the message to show as failed');
    mentions(expect, failed.statusDetail ?? '', ['spam'], 'it says the carrier filtered it as likely spam');
    expect.ok((failed.statusDetail ?? '').length > 40, 'with guidance');
    const mark = h.fakes.sms.sent.length;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect.equal(smsTo(h, mark, ident(h, '+12025550199')).length, 0, 'it is not retried');
  },
  'phone.sms.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect, { timeZone: 'UTC' });
    const volume = () => done(expect, rest(h, USER), V.TextingVolumeGet, {}, "reading Acme's texting volume");
    const start = await volume();
    expect.ok(start.newAccount, "Acme's Account is new, so its daily texting volume ramps up");
    const perDay = Math.max(start.dueToday, 50);
    await h.pools.admin.query(
      `INSERT INTO conversations_text_ramps (account_id, per_day, note) VALUES ($1, $2, $3)
       ON CONFLICT (account_id) DO UPDATE SET per_day = EXCLUDED.per_day, note = EXCLUDED.note`,
      [h.world.account('Harbor').id, [perDay], 'phone.sms.ac7: a new Account at its daily volume'],
    );
    for (let i = start.dueToday; i < perDay; i++) await sms(h, expect, a.id, fresh("Today's update"));
    const full = await volume();
    expect.equal({ perDay: full.perDay, dueToday: full.dueToday }, { perDay, dueToday: perDay }, "Acme's Account has reached today's texting volume");
    const nextDay = full.nextDayAt ?? '';
    expect.ok(nextDay !== '', 'the volume says when the next day starts');
    const windows = await done(expect, rest(h, USER), W.SendWindowsGet, {}, "reading Acme's send windows");
    const opens = windows.windows.find((w) => w.purpose === 'informational:conversation')?.window?.opens ?? '09:00';
    const [hours = 0, minutes = 0] = opens.split(':').map(Number);
    const opening = new Date(Date.parse(nextDay) + (hours * 60 + minutes) * 60_000).toISOString();
    const mark = h.fakes.sms.sent.length;
    const tag = fresh('Tomorrow');
    const waiting: Awaited<ReturnType<typeof sms>>[] = [];
    for (let i = 1; i <= 50; i++) waiting.push(await sms(h, expect, a.id, `${tag} #${i}`));
    expect.equal(waiting.filter((m) => m.status === 'scheduled').length, 50, 'the 50 texts wait');
    expect.equal(waiting.filter((m) => m.scheduledFor !== null && Date.parse(m.scheduledFor) === Date.parse(opening)).length, 50, `for the next day's opening (${opening})`);
    const unsaid = waiting.filter((m) => !namesDay(m.statusDetail ?? '', opening));
    expect.equal(unsaid.length, 0, `the message box says when they will go (${opening}), got: ${unsaid[0]?.statusDetail ?? ''}`);
    expect.equal(smsTo(h, mark, a.phone ?? '').filter((m) => m.body.startsWith(tag)).length, 0, 'none reaches the carrier today');
    expect.equal((await volume()).dueToday, perDay, "and today's count stays at the volume");
    if (Date.parse(opening) > Date.parse(nextDay) + 60_000) {
      await h.clock.advance(Date.parse(nextDay) - h.clock.now() + 60_000);
      await h.engine?.settle();
      expect.equal(smsTo(h, mark, a.phone ?? '').filter((m) => m.body.startsWith(tag)).length, 0, 'none reaches the carrier at the start of the next day, before its opening');
    }
    await h.clock.advance(Date.parse(opening) - h.clock.now() + 60_000);
    await poll(async () => (smsTo(h, mark, a.phone ?? '').filter((m) => m.body.startsWith(tag)).length === 50 ? true : null), "the 50 texts to reach the fake SMS provider at the next day's opening");
  },
} satisfies Bindings;
