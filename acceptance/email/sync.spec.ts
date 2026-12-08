// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { E, KIM_MAILBOX, MAILBOX_TOOLS, SAM_MAILBOX, imapConnected, kimMailbox, mailbox, mailboxNow, mailToSam, type Mailbox } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { READ_TOOLS, V, conversationsOf, entriesOf, fresh, waitFor, type Message } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, C, R, ada, done, poll, rest, ident } from '../_support/steps.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;

let n = 0;
const subject = (text: string) => `${text} ${Date.now().toString(36)}${++n}`;
const adaAddress = () => `ada.${Date.now().toString(36)}${++n}@example.com`;
const imapAddress = (word: string) => `kim.${word}.${Date.now().toString(36)}${++n}@acme.example`;

async function entries(h: Harness, expect: Expect, contactId: string, who: string): Promise<Message[]> {
  const out: Message[] = [];
  for (const c of await conversationsOf(h, expect, contactId, who)) out.push(...(await entriesOf(h, expect, c.id, who)));
  return out;
}

async function subjects(h: Harness, expect: Expect, contactId: string, who: string): Promise<string[]> {
  return (await entries(h, expect, contactId, who)).map((m) => m.subject ?? '');
}

async function count(h: Harness, expect: Expect, contactId: string, who: string, text: string): Promise<number> {
  return (await entries(h, expect, contactId, who)).filter((m) => (m.subject ?? '').includes(text) || m.body.includes(text)).length;
}

async function synced(h: Harness, expect: Expect, who: string, box: Mailbox): Promise<void> {
  await poll(async () => {
    const status = await done(expect, rest(h, who), E.SyncStatus, { id: box.id }, `reading the sync state of ${box.address}`);
    return status.state === 'up-to-date' && status.backlog === 0 ? status : null;
  }, `${box.address} synced`, 60_000);
}

const arrived = (h: Harness, expect: Expect, contactId: string, who: string, text: string, ms = 60_000) =>
  waitFor(h, expect, contactId, (m) => m.direction === 'inbound' && (m.body.includes(text) || (m.subject ?? '') === text), `the email '${text}' in the conversation for ${who}`, ms, who);

const SYNC = [...MAILBOX_TOOLS, ...READ_TOOLS, 'contacts.create'];
const SYNCED = [...SYNC, 'mailboxes.sync-status'];

export const uses: BindingFile['uses'] = {
  'email.mailbox.sync.ac1': [...SYNC],
  'email.mailbox.sync.ac2': [...SYNC, 'records.timeline.list'],
  'email.mailbox.sync.ac3': [...SYNC],
  'email.mailbox.sync.ac4': [...SYNC],
  'email.mailbox.sync.ac5': [...SYNC],
  'email.mailbox.sync.ac6': [...SYNCED, 'contacts.list'],
  'email.mailbox.sync.ac7': [...SYNC],
  'email.mailbox.sync.ac8': [...SYNC, 'conversations.search'],
  'email.mailbox.sync.ac9': [...SYNCED, 'conversations.send'],
  'email.mailbox.sync.ac10': [...SYNCED, 'conversations.send'],
  'email.mailbox.sync.ac11': [...SYNC],
  'email.mailbox.sync.ac12': [...SYNCED],
  'email.mailbox.sync.ac13': [...SYNCED],
  'email.mailbox.sync.ac14': [...SYNCED],
  'email.mailbox.sync.ac15': [...SYNC, 'conversations.send'],
  'email.mailbox.sync.ac16': [...SYNC],
  'email.mailbox.sync.ac17': [...SYNC],
  'email.mailbox.sync.ac18': [...SYNC, 'conversations.search'],
  'email.mailbox.sync.ac19': [...SYNCED],
  'email.mailbox.sync.ac20': [...SYNCED],
  'email.mailbox.sync.ac21': [...SYNCED, 'conversations.send'],
  'email.mailbox.sync.ac22': [...SYNCED],
  'email.mailbox.sync.ac23': [...SYNCED, 'conversations.send'],
};

async function twoWay(h: Harness, expect: Expect, who: 'Sam' | 'Kim', provider: 'gmail' | 'outlook', address: string, box: Mailbox, topic: string): Promise<void> {
  const own = provider === 'gmail' ? 'Gmail' : 'Outlook';
  const adaAt = adaAddress();
  const a = await ada(h, expect, { email: adaAt });
  const s = subject(topic);
  const asked = fresh('Could you quote for it?');
  const first = await fake(h, provider).deliver(address, { from: adaAt, fromName: 'Ada Lovelace', subject: s, text: asked });
  const { conversation } = await arrived(h, expect, a.id, who, asked);
  const said = fresh('Happy to, the quote is attached');
  const reply = await done(expect, rest(h, who), V.Send, { conversationId: conversation.id, channel: 'email', subject: `Re: ${s}`, body: said }, `${who} replies from her conversation`);
  expect.equal(reply.mailboxId, box.id, `the reply goes through ${who}'s ${own} mailbox`);
  const out = await poll(async () => fake(h, provider).sent(address).find((m) => m.text.includes(said)) ?? null, `the reply in ${who}'s ${own} sent mail`, 60_000);
  expect.equal(out.to, [adaAt], 'it is sent to Ada');
  expect.equal(out.threadId, first.threadId, `it goes out in the same ${own} ${provider === 'gmail' ? 'thread' : 'conversation'}`);
  expect.ok(out.inReplyTo === first.messageId || out.references.includes(first.messageId), `it answers her email (In-Reply-To ${String(out.inReplyTo)})`);
  const thanks = fresh('Thanks, please go ahead');
  await fake(h, provider).deliver(address, { from: adaAt, fromName: 'Ada Lovelace', subject: `Re: ${s}`, text: thanks, inReplyTo: out.messageId });
  const back = await arrived(h, expect, a.id, who, thanks);
  expect.equal(back.conversation.id, conversation.id, "Ada's answer threads into the same conversation");
  await synced(h, expect, who, box);
  const list = await entriesOf(h, expect, conversation.id, who);
  const at = (text: string) => list.flatMap((m, i) => (m.body.includes(text) ? [i] : []));
  expect.equal([at(asked).length, at(said).length, at(thanks).length], [1, 1, 1], "Ada's conversation shows the three emails once each");
  const [i, j, k] = [at(asked)[0] ?? -1, at(said)[0] ?? -1, at(thanks)[0] ?? -1];
  expect.ok(i < j && j < k, `in order: her email, the reply, her answer (at ${i}, ${j}, ${k})`);
  expect.equal(list[j]?.direction, 'outbound', 'the reply shows as outbound');
}

export default {
  'email.mailbox.sync.ac1': async ({ h, expect }) => {
    await mailbox(h, expect);
    const a = await ada(h, expect);
    const s = subject('Contract renewal');
    const { message } = await mailToSam(h, expect, a.id, ident(h, 'ada@example.com'), s, 60_000);
    expect.equal(message.mailboxId !== null, true, "within 1 minute the email shows in Ada's conversation for Sam, from his mailbox");
  },
  'email.mailbox.sync.ac2': async ({ h, expect }) => {
    await mailbox(h, expect);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const s = subject('Private renewal');
    await mailToSam(h, expect, a.id, address, s);
    expect.ok(!(await subjects(h, expect, a.id, 'Kim')).includes(s), "the email is not in Ada's conversation for Kim");
    const timeline = await done(expect, rest(h, 'Kim'), R.TimelineList, { recordId: a.id }, "Kim opens Ada's timeline");
    expect.ok(!JSON.stringify(timeline).includes(s), 'nor on her timeline, and nothing hints that it exists');
  },
  'email.mailbox.sync.ac3': async ({ h, expect }) => {
    await mailbox(h, expect);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const s = subject('Private to Sam');
    await mailToSam(h, expect, a.id, address, s);
    expect.ok(!(await subjects(h, expect, a.id, ADMIN)).includes(s), 'the email is not shown to the Admin either');
  },
  'email.mailbox.sync.ac4': async ({ h, expect }) => {
    await mailbox(h, expect);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const s = subject('Reply from Gmail');
    await fake(h, 'gmail').write(SAM_MAILBOX, { to: address, subject: s, text: 'Written inside Gmail' });
    const { message } = await waitFor(h, expect, a.id, (m) => m.subject === s, "Sam's reply in Ada's conversation", 60_000);
    expect.equal(message.direction, 'outbound', 'the reply shows as outbound');
  },
  'email.mailbox.sync.ac5': async ({ h, expect }) => {
    await mailbox(h, expect);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const s = subject('Lost push');
    await fake(h, 'gmail').deliver(SAM_MAILBOX, { from: address, subject: s, text: 'Its push notice is dropped' }, { push: false });
    await waitFor(h, expect, a.id, (m) => m.direction === 'inbound' && m.subject === s, 'the email after the regular reconciliation', 60_000);
    expect.equal((await subjects(h, expect, a.id, 'Sam')).filter((x) => x === s).length, 1, "the email is in Ada's conversation once");
  },
  'email.mailbox.sync.ac6': async ({ h, expect }) => {
    const box = await mailbox(h, expect);
    await fake(h, 'gmail').deliver(SAM_MAILBOX, { from: 'news@example.com', subject: subject('Weekly newsletter'), text: 'News' });
    await synced(h, expect, 'Sam', box);
    const found = await done(expect, rest(h, ADMIN), C.ContactList, { filter: { field: 'email', op: 'is', value: 'news@example.com' } }, 'looking for news@example.com');
    expect.equal(found.contacts.length, 0, 'no Contact is created, so no conversation either');
  },
  'email.mailbox.sync.ac7': async ({ h, expect }) => {
    await mailbox(h, expect);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const s = subject('Late figures');
    const provider = fake(h, 'gmail');
    provider.rateLimit(SAM_MAILBOX, true);
    try {
      await provider.deliver(SAM_MAILBOX, { from: address, subject: s, text: 'Sent while the provider limits the sync' });
      expect.ok(!(await subjects(h, expect, a.id, 'Sam')).includes(s), 'the email has not arrived while the provider rate-limits the sync');
    } finally {
      provider.rateLimit(SAM_MAILBOX, false);
    }
    await waitFor(h, expect, a.id, (m) => m.direction === 'inbound' && m.subject === s, 'the email, late', 90_000);
    const all = (await entries(h, expect, a.id, 'Sam')).map((m) => JSON.stringify(m));
    expect.equal(all.filter((m) => m.includes(s)).length, 1, 'it arrives once');
    expect.ok(!all.some((m) => /retr(y|ied)|rate.?limit/i.test(m)), 'and no retry shows in the conversation');
  },
  'email.mailbox.sync.ac8': async ({ h, expect }) => {
    await mailbox(h, expect);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const s = subject('Quarterly figures');
    await mailToSam(h, expect, a.id, address, s);
    const hits = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), V.Search, { q: s }, "the Admin of Birch searches for the email's subject");
    expect.equal(hits.count, 0, 'no hits');
  },
  'email.mailbox.sync.ac9': async ({ h, expect }) => {
    await twoWay(h, expect, 'Sam', 'gmail', SAM_MAILBOX, await mailbox(h, expect), 'Kitchen quote');
  },
  'email.mailbox.sync.ac10': async ({ h, expect }) => {
    await twoWay(h, expect, 'Kim', 'outlook', KIM_MAILBOX, await kimMailbox(h, expect), 'Bathroom quote');
  },
  'email.mailbox.sync.ac11': async ({ h, expect }) => {
    await kimMailbox(h, expect);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const s = subject('Tiles');
    const asked = fresh('Which tiles do you suggest?');
    const first = await fake(h, 'outlook').deliver(KIM_MAILBOX, { from: address, subject: s, text: asked });
    await arrived(h, expect, a.id, 'Kim', asked);
    const answer = fresh('The grey ones, written in Outlook');
    await fake(h, 'outlook').write(KIM_MAILBOX, { to: address, subject: `RE: ${s}`, text: answer, inReplyTo: first.messageId });
    const { message } = await waitFor(h, expect, a.id, (m) => m.body.includes(answer), "Kim's answer in Ada's conversation", 60_000, 'Kim');
    expect.equal(message.direction, 'outbound', 'the answer shows as outbound');
  },
  'email.mailbox.sync.ac12': async ({ h, expect }) => {
    const sam = await mailbox(h, expect);
    const kim = await kimMailbox(h, expect);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const toSam = fresh('Pushed three times');
    const toKim = fresh('Notified twice');
    await fake(h, 'gmail').deliver(SAM_MAILBOX, { from: address, subject: subject('Triple'), text: toSam }, { times: 3 });
    await fake(h, 'outlook').deliver(KIM_MAILBOX, { from: address, subject: subject('Double'), text: toKim }, { times: 2 });
    await arrived(h, expect, a.id, 'Sam', toSam);
    await arrived(h, expect, a.id, 'Kim', toKim);
    await synced(h, expect, 'Sam', sam);
    await synced(h, expect, 'Kim', kim);
    expect.equal(await count(h, expect, a.id, 'Sam', toSam), 1, "the email to Sam shows in Ada's conversation once");
    expect.equal(await count(h, expect, a.id, 'Kim', toKim), 1, 'and the email to Kim once');
  },
  'email.mailbox.sync.ac13': async ({ h, expect }) => {
    const sam = await mailbox(h, expect);
    const kim = await kimMailbox(h, expect);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const before = [fresh('Before the restart, to Sam'), fresh('Before the restart, to Kim')] as const;
    await fake(h, 'gmail').deliver(SAM_MAILBOX, { from: address, subject: subject('Before'), text: before[0] });
    await fake(h, 'outlook').deliver(KIM_MAILBOX, { from: address, subject: subject('Before'), text: before[1] });
    await arrived(h, expect, a.id, 'Sam', before[0]);
    await arrived(h, expect, a.id, 'Kim', before[1]);
    await h.restart('email');
    await fake(h, 'gmail').repeat(SAM_MAILBOX);
    await fake(h, 'outlook').repeat(KIM_MAILBOX);
    const after = [fresh('After the restart, to Sam'), fresh('After the restart, to Kim')] as const;
    await fake(h, 'gmail').deliver(SAM_MAILBOX, { from: address, subject: subject('After'), text: after[0] });
    await fake(h, 'outlook').deliver(KIM_MAILBOX, { from: address, subject: subject('After'), text: after[1] });
    await arrived(h, expect, a.id, 'Sam', after[0]);
    await arrived(h, expect, a.id, 'Kim', after[1]);
    await synced(h, expect, 'Sam', sam);
    await synced(h, expect, 'Kim', kim);
    expect.equal([await count(h, expect, a.id, 'Sam', after[0]), await count(h, expect, a.id, 'Kim', after[1])], [1, 1], 'the new emails show once each');
    expect.equal([await count(h, expect, a.id, 'Sam', before[0]), await count(h, expect, a.id, 'Kim', before[1])], [1, 1], 'the earlier ones are still there once each');
  },
  'email.mailbox.sync.ac14': async ({ h, expect }) => {
    const sam = await mailbox(h, expect);
    const kim = await kimMailbox(h, expect);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const boxes = [
      { who: 'Sam', provider: 'gmail', address: SAM_MAILBOX, box: sam },
      { who: 'Kim', provider: 'outlook', address: KIM_MAILBOX, box: kim },
    ] as const;
    for (const b of boxes) {
      const earlier = fresh(`Synced before the outage, to ${b.who}`);
      await fake(h, b.provider).deliver(b.address, { from: address, subject: subject('Earlier'), text: earlier });
      await arrived(h, expect, a.id, b.who, earlier);
      await synced(h, expect, b.who, b.box);
      const during = [fresh(`During the outage, one, to ${b.who}`), fresh(`During the outage, two, to ${b.who}`)];
      fake(h, b.provider).outage(b.address, during.map((text) => ({ from: address, subject: subject('Outage'), text })));
      const later = fresh(`After the outage, to ${b.who}`);
      await fake(h, b.provider).deliver(b.address, { from: address, subject: subject('Later'), text: later });
      for (const text of [...during, later]) await arrived(h, expect, a.id, b.who, text);
      await synced(h, expect, b.who, b.box);
      for (const text of [earlier, ...during, later]) expect.equal(await count(h, expect, a.id, b.who, text), 1, `'${text}' shows once`);
    }
  },
  'email.mailbox.sync.ac15': async ({ h, expect }) => {
    const sam = await mailbox(h, expect);
    const kim = await kimMailbox(h, expect);
    await h.clock.advance(2 * HOUR);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const toSam = fresh('After an hour, to Sam');
    const toKim = fresh('After an hour, to Kim');
    await fake(h, 'gmail').deliver(SAM_MAILBOX, { from: address, subject: subject('Later'), text: toSam });
    await fake(h, 'outlook').deliver(KIM_MAILBOX, { from: address, subject: subject('Later'), text: toKim });
    const { conversation } = await arrived(h, expect, a.id, 'Sam', toSam);
    await arrived(h, expect, a.id, 'Kim', toKim);
    const said = fresh('Answered after the token expired');
    await done(expect, rest(h, 'Sam'), V.Send, { conversationId: conversation.id, channel: 'email', subject: 'Re: Later', body: said }, 'Sam replies from her conversation');
    await poll(async () => fake(h, 'gmail').sent(SAM_MAILBOX).find((m) => m.text.includes(said)) ?? null, "Sam's reply in his Gmail sent mail", 60_000);
    expect.equal((await mailboxNow(h, expect, 'Sam', sam.id))?.status, 'connected', "Sam's mailbox does not ask to be reconnected");
    expect.equal((await mailboxNow(h, expect, 'Kim', kim.id))?.status, 'connected', "nor does Kim's");
  },
  'email.mailbox.sync.ac16': async ({ h, expect }) => {
    await mailbox(h, expect);
    await kimMailbox(h, expect);
    await h.clock.advance(8 * DAY);
    await poll(async () => (fake(h, 'gmail').watching(SAM_MAILBOX) && fake(h, 'outlook').watching(KIM_MAILBOX) ? true : null), "a live Gmail watch on Sam's mailbox and a live Graph subscription on Kim's after 8 days", 60_000);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const toSam = fresh('A week on, to Sam');
    const toKim = fresh('A week on, to Kim');
    await fake(h, 'gmail').deliver(SAM_MAILBOX, { from: address, subject: subject('Week on'), text: toSam });
    await fake(h, 'outlook').deliver(KIM_MAILBOX, { from: address, subject: subject('Week on'), text: toKim });
    const pushed = (list: readonly { address: string; status: number | null }[], who: string) => list.filter((p) => p.address === who).at(-1)?.status;
    const ok = (status: number | null | undefined) => status !== undefined && status !== null && status >= 200 && status < 300;
    expect.ok(ok(pushed(fake(h, 'gmail').pushes, SAM_MAILBOX)), `Google pushed Sam's new mail to us (status ${String(pushed(fake(h, 'gmail').pushes, SAM_MAILBOX))})`);
    expect.ok(ok(pushed(fake(h, 'outlook').pushes, KIM_MAILBOX)), `Microsoft notified us of Kim's (status ${String(pushed(fake(h, 'outlook').pushes, KIM_MAILBOX))})`);
    await arrived(h, expect, a.id, 'Sam', toSam);
    await arrived(h, expect, a.id, 'Kim', toKim);
  },
  'email.mailbox.sync.ac17': async ({ h, expect }) => {
    await kimMailbox(h, expect);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const text = fresh('Sent while the provider is busy');
    const provider = fake(h, 'outlook');
    provider.rateLimit(KIM_MAILBOX, true, 30);
    try {
      await provider.deliver(KIM_MAILBOX, { from: address, subject: subject('Late tiles'), text });
      expect.equal(await count(h, expect, a.id, 'Kim', text), 0, 'the email has not arrived while the provider throttles the sync');
    } finally {
      provider.rateLimit(KIM_MAILBOX, false);
    }
    await arrived(h, expect, a.id, 'Kim', text, 120_000);
    const all = (await entries(h, expect, a.id, 'Kim')).map((m) => JSON.stringify(m));
    expect.equal(all.filter((m) => m.includes(text)).length, 1, 'it arrives once');
    expect.ok(!all.some((m) => /retr(y|ied)|throttl|rate.?limit/i.test(m)), 'and no retry shows in the conversation');
  },
  'email.mailbox.sync.ac18': async ({ h, expect }) => {
    await mailbox(h, expect);
    await kimMailbox(h, expect);
    const address = adaAddress();
    const a = await ada(h, expect, { email: address });
    const toSam = subject('For Sam alone');
    const toKim = subject('For Kim alone');
    await fake(h, 'gmail').deliver(SAM_MAILBOX, { from: address, subject: toSam, text: 'Only Sam may read this' });
    await fake(h, 'outlook').deliver(KIM_MAILBOX, { from: address, subject: toKim, text: 'Only Kim may read this' });
    await arrived(h, expect, a.id, 'Sam', toSam);
    await arrived(h, expect, a.id, 'Kim', toKim);
    const search = async (who: string, q: string) => done(expect, rest(h, who), V.Search, { q }, `${who} searches for '${q}'`);
    for (const [who, own] of [['Sam', toSam], ['Kim', toKim]] as const) {
      await poll(async () => ((await search(who, own)).count > 0 ? true : null), `${who} finds the email of their own mailbox`, 30_000);
    }
    for (const [who, others] of [['Sam', [toKim]], ['Kim', [toSam]], [ADMIN, [toSam, toKim]]] as const) {
      for (const other of others) {
        const hits = await search(who, other);
        expect.equal(hits.count, 0, `${who} gets no hit for '${other}'`);
        const listed = await done(expect, rest(h, who), V.ConversationList, { filter: { contactId: a.id } }, `${who} lists Ada's conversations`);
        expect.ok(!JSON.stringify(listed).includes(other), `${who} sees no preview of '${other}' in Ada's conversations`);
        expect.ok(!(await subjects(h, expect, a.id, who)).includes(other), `nor the email in them`);
      }
    }
  },
  'email.mailbox.sync.ac19': async ({ h, expect }) => {
    const address = imapAddress('idle');
    const box = await imapConnected(h, expect, 'Kim', address);
    const adaAt = adaAddress();
    const a = await ada(h, expect, { email: adaAt });
    await synced(h, expect, 'Kim', box);
    const imap = fake(h, 'imap');
    await poll(async () => (imap.idling(address) ? true : null), 'the mail-sync service waiting on the inbox with IDLE', 30_000);
    const text = fresh('Through IDLE');
    await imap.deliver(address, { from: adaAt, subject: subject('Idle'), text });
    await arrived(h, expect, a.id, 'Kim', text, 10_000);
  },
  'email.mailbox.sync.ac20': async ({ h, expect }) => {
    const address = imapAddress('sent');
    const box = await imapConnected(h, expect, 'Kim', address);
    const adaAt = adaAddress();
    const a = await ada(h, expect, { email: adaAt });
    await synced(h, expect, 'Kim', box);
    const text = fresh('Written in her own mail app');
    await fake(h, 'imap').write(address, { to: adaAt, subject: subject('From her app'), text });
    await h.clock.advance(5 * MINUTE);
    const { message } = await waitFor(h, expect, a.id, (m) => m.body.includes(text), "Kim's own email in Ada's conversation", 60_000, 'Kim');
    expect.equal(message.direction, 'outbound', 'it shows as outbound');
    await synced(h, expect, 'Kim', box);
    expect.equal(await count(h, expect, a.id, 'Kim', text), 1, 'once');
  },
  'email.mailbox.sync.ac21': async ({ h, expect }) => {
    const address = imapAddress('garden');
    const box = await imapConnected(h, expect, 'Kim', address);
    const imap = fake(h, 'imap');
    const adaAt = adaAddress();
    const a = await ada(h, expect, { email: adaAt });
    const s = subject('Garden quote');
    const asked = fresh('Could you quote for the garden?');
    const first = await imap.deliver(address, { from: adaAt, fromName: 'Ada Lovelace', subject: s, text: asked });
    const { conversation } = await arrived(h, expect, a.id, 'Kim', asked);
    const said = fresh('Happy to, the garden quote is attached');
    const reply = await done(expect, rest(h, 'Kim'), V.Send, { conversationId: conversation.id, channel: 'email', subject: `Re: ${s}`, body: said }, 'Kim replies from her conversation');
    expect.equal(reply.mailboxId, box.id, 'the reply goes through her IMAP mailbox');
    const out = await poll(async () => imap.submitted(address).find((m) => m.text.includes(said)) ?? null, "the reply at her mailbox's SMTP server", 60_000);
    expect.equal(out.rcptTo, [adaAt], 'it is sent to Ada');
    expect.ok(first.messageId !== null && out.inReplyTo === first.messageId && out.references.includes(first.messageId), `it answers her email (In-Reply-To ${String(out.inReplyTo)}, References ${out.references.join(' ')})`);
    const filed = await poll(async () => {
      const copies = (await imap.folder(address, 'Sent')).filter((m) => m.text.includes(said));
      return copies.length > 0 ? copies : null;
    }, 'a copy in her sent folder', 60_000);
    expect.equal(filed.map((m) => m.messageId), [out.messageId], 'one copy is filed in her sent folder, the email that went out');
    const thanks = fresh('Thanks, please go ahead with the garden');
    await imap.deliver(address, { from: adaAt, fromName: 'Ada Lovelace', subject: `Re: ${s}`, text: thanks, ...(out.messageId ? { inReplyTo: out.messageId } : {}), references: first.messageId ? [first.messageId] : [] });
    const back = await arrived(h, expect, a.id, 'Kim', thanks);
    expect.equal(back.conversation.id, conversation.id, "Ada's answer threads into the same conversation");
    await h.clock.advance(5 * MINUTE);
    await synced(h, expect, 'Kim', box);
    const list = await entriesOf(h, expect, conversation.id, 'Kim');
    const at = (text: string) => list.flatMap((m, i) => (m.body.includes(text) ? [i] : []));
    expect.equal([at(asked).length, at(said).length, at(thanks).length], [1, 1, 1], "Ada's conversation shows the three emails once each");
    const [i, j, k] = [at(asked)[0] ?? -1, at(said)[0] ?? -1, at(thanks)[0] ?? -1];
    expect.ok(i < j && j < k, `in order: her email, the reply, her answer (at ${i}, ${j}, ${k})`);
    expect.equal(list[j]?.direction, 'outbound', 'the reply shows as outbound');
  },
  'email.mailbox.sync.ac22': async ({ h, expect }) => {
    const address = imapAddress('dropped');
    const box = await imapConnected(h, expect, 'Kim', address);
    const imap = fake(h, 'imap');
    const adaAt = adaAddress();
    const a = await ada(h, expect, { email: adaAt });
    const earlier = fresh('Before the connection dropped');
    await imap.deliver(address, { from: adaAt, subject: subject('Earlier'), text: earlier });
    await arrived(h, expect, a.id, 'Kim', earlier);
    await synced(h, expect, 'Kim', box);
    expect.ok(imap.drop(address) > 0, 'the IMAP server drops the connections of ours it held');
    const later = fresh('After the connection dropped');
    await imap.deliver(address, { from: adaAt, subject: subject('Later'), text: later });
    await arrived(h, expect, a.id, 'Kim', later, 60_000);
    await synced(h, expect, 'Kim', box);
    expect.equal([await count(h, expect, a.id, 'Kim', later), await count(h, expect, a.id, 'Kim', earlier)], [1, 1], 'the new email shows once, and the earlier one is still there once');
  },
  'email.mailbox.sync.ac23': async ({ h, expect }) => {
    const address = imapAddress('busy');
    const imap = fake(h, 'imap');
    await imap.account(address, { maxConnections: 2 });
    const box = await imapConnected(h, expect, 'Kim', address);
    const adaAt = adaAddress();
    const a = await ada(h, expect, { email: adaAt });
    const texts = [fresh('First while the mailbox is busy'), fresh('Second while the mailbox is busy')];
    for (const text of texts) await imap.deliver(address, { from: adaAt, subject: subject('Busy'), text });
    const own = fresh('Written in her own app while busy');
    await imap.write(address, { to: adaAt, subject: subject('Busy, from her app'), text: own });
    const { conversation } = await arrived(h, expect, a.id, 'Kim', texts[0] ?? '', 60_000);
    const said = fresh('Replying while busy');
    await done(expect, rest(h, 'Kim'), V.Send, { conversationId: conversation.id, channel: 'email', subject: 'Re: Busy', body: said }, 'Kim replies from her conversation');
    await h.clock.advance(5 * MINUTE);
    await poll(async () => (imap.submitted(address).some((m) => m.text.includes(said)) ? true : null), 'the reply through her SMTP server', 60_000);
    for (const text of texts) await arrived(h, expect, a.id, 'Kim', text, 60_000);
    await waitFor(h, expect, a.id, (m) => m.direction === 'outbound' && m.body.includes(own), "Kim's own email in Ada's conversation", 60_000, 'Kim');
    await synced(h, expect, 'Kim', box);
    for (const text of [...texts, own, said]) expect.equal(await count(h, expect, a.id, 'Kim', text), 1, `'${text}' shows once`);
    const logins = imap.logins(address);
    expect.ok(logins.refused <= 1, `the provider refused at most one connection of ours (refused ${logins.refused}, the most at once ${imap.peak(address)})`);
  },
} satisfies Bindings;

