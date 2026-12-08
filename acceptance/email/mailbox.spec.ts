// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ATTENTION_TOOLS, CAST_SENDER, E, KIM_MAILBOX, MAILBOX_TOOLS, SAM_MAILBOX, SENDER_TOOLS, attention, connected, imapConnected, kimMailbox, linkState, mailbox, mailboxNow, mailToSam, sender } from '../_support/email.ts';
import { keptSecret } from '../../tests/src/kept-secrets.ts';
import * as PL from '../contracts/platform.ts';
import { fake } from '../_support/fakes.ts';
import { READ_TOOLS, V, conversationsOf, entriesOf, fresh, waitFor, type Message } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, R, ada, approvalOf, call, done, entries, forbidden, loggedBy, mentions, poll, refused, rest, ident } from '../_support/steps.ts';

let n = 0;
const subject = (text: string) => `${text} ${Date.now().toString(36)}${++n}`;
const stamp = () => `${Date.now().toString(36)}${++n}`;
const DAY = 86_400_000;

async function becomes(h: Harness, expect: Expect, who: string, id: string, status: string, what: string, ms = 60_000) {
  return poll(async () => {
    const box = await mailboxNow(h, expect, who, id);
    return box?.status === status ? box : null;
  }, what, ms);
}

async function all(h: Harness, expect: Expect, contactId: string, who: string) {
  const out: Message[] = [];
  for (const c of await conversationsOf(h, expect, contactId, who)) out.push(...(await entriesOf(h, expect, c.id, who)));
  return out;
}

async function seen(h: Harness, expect: Expect, contactId: string, who: string): Promise<string[]> {
  const out: string[] = [];
  for (const c of await conversationsOf(h, expect, contactId, who)) out.push(...(await entriesOf(h, expect, c.id, who)).map((m) => m.subject ?? ''));
  return out;
}

async function fiveFromAda(h: Harness, expect: Expect, contactId: string, from = ident(h, 'ada@example.com')): Promise<string[]> {
  const subjects: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const s = subject(`Ada note ${i}`);
    await mailToSam(h, expect, contactId, from, s);
    subjects.push(s);
  }
  return subjects;
}

const SYNC = [...MAILBOX_TOOLS, ...READ_TOOLS, 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'email.mailbox.connect.ac3': [...MAILBOX_TOOLS],
  'email.mailbox.connect.ac4': [...MAILBOX_TOOLS, ...ATTENTION_TOOLS, 'contacts.create', 'conversations.send'],
  'email.mailbox.connect.ac5': [...SYNC],
  'email.mailbox.connect.ac7': [...MAILBOX_TOOLS],
  'email.mailbox.disconnect.ac1': [...SYNC, 'mailboxes.list'],
  'email.mailbox.disconnect.ac2': [...SYNC, ...SENDER_TOOLS, 'conversations.send'],
  'email.mailbox.disconnect.ac3': [...MAILBOX_TOOLS],
  'email.mailbox.disconnect.ac4': [...MAILBOX_TOOLS],
  'email.mailbox.disconnect.ac5': [...SYNC, 'approvals.get'],
  'email.mailbox.disconnect.ac6': [...MAILBOX_TOOLS, 'mailboxes.sync-status', 'conversations.search'],
  'email.mailbox.connect.ac8': [...MAILBOX_TOOLS],
  'email.mailbox.connect.ac9': [...SYNC, ...ATTENTION_TOOLS, 'conversations.send'],
  'email.mailbox.connect.ac10': [...SYNC, ...ATTENTION_TOOLS],
  'email.mailbox.connect.ac11': [...SYNC, 'mailboxes.sync-status'],
  'email.mailbox.connect.ac12': [...SYNC],
  'email.mailbox.disconnect.ac7': [...SYNC, 'mailboxes.disconnect'],
  'email.mailbox.connect.ac2': [...MAILBOX_TOOLS],
  'email.mailbox.connect.ac13': [...MAILBOX_TOOLS],
  'email.mailbox.connect.ac14': [...SYNC, 'mailboxes.sync-status'],
  'email.mailbox.disconnect.ac8': [...SYNC, 'mailboxes.disconnect'],
};

export default {
  'email.mailbox.connect.ac1': async ({ h, expect }) => {
    const code = fake(h, 'outlook').consent(KIM_MAILBOX);
    const box = await done(expect, rest(h, 'Kim'), E.MailboxConnect, { provider: 'outlook', credentials: { code, state: await linkState(h, expect, 'Kim', 'outlook') } }, 'Kim connects her Outlook mailbox');
    expect.equal({ status: box.status, visibility: box.visibility, address: box.address }, { status: 'connected', visibility: 'private', address: 'kim@acme.example' }, 'it is connected and private');
    expect.ok((await done(expect, rest(h, 'Kim'), E.MailboxList, {}, "Kim's mailbox list")).mailboxes.some((m) => m.id === box.id), 'Kim sees it');
    expect.ok(!(await done(expect, rest(h, 'Sam'), E.MailboxList, {}, "Sam's mailbox list")).mailboxes.some((m) => m.id === box.id), 'and only Kim');
  },
  'email.mailbox.connect.ac2': async ({ h, expect }) => {
    const address = 'kim.imap@acme.example';
    const before = (await done(expect, rest(h, 'Kim'), E.MailboxList, {}, "Kim's mailboxes")).mailboxes.length;
    const server = await fake(h, 'imap').account(address);
    const failed = fake(h, 'imap').logins(address).failed;
    const message = refused(expect, await call(rest(h, 'Kim'), E.MailboxConnect, { provider: 'imap', credentials: { ...server, password: 'wrong' } }), 'invalid_input', 'connecting IMAP with a wrong password', 'credentials');
    expect.ok(fake(h, 'imap').logins(address).failed > failed, 'the sign-in reached the IMAP server, which refused the password');
    mentions(expect, message, ['refused'], 'the error says the server refused the sign-in');
    expect.equal((await done(expect, rest(h, 'Kim'), E.MailboxList, {}, "Kim's mailboxes")).mailboxes.length, before, 'nothing is stored');
  },
  'email.mailbox.connect.ac3': async ({ h, expect }) => {
    const box = await mailbox(h, expect);
    forbidden(expect, await call(rest(h, ADMIN), E.MailboxUpdate, { id: box.id, visibility: 'shared' }), "the Admin makes Sam's mailbox shared");
    const still = (await done(expect, rest(h, 'Sam'), E.MailboxList, {}, "Sam's mailboxes")).mailboxes.find((m) => m.id === box.id);
    expect.equal(still?.visibility, 'private', 'it stays private');
  },
  'email.mailbox.connect.ac4': async ({ h, expect }) => {
    const box = await mailbox(h, expect);
    const a = await ada(h, expect);
    await fake(h, 'gmail').revoke(SAM_MAILBOX);
    await becomes(h, expect, 'Sam', box.id, 'needs-reconnect', "the mail-sync service finds Sam's access revoked");
    const outcome = await call(rest(h, 'Sam'), V.Send, { contactId: a.id, channel: 'email', from: SAM_MAILBOX, subject: 'Re: your order', body: 'On its way' });
    const message = refused(expect, outcome, 'invalid_input', "Sam replies to Ada through his revoked mailbox");
    mentions(expect, message, ['reconnect'], 'the reply is refused, saying the mailbox needs reconnecting');
    mentions(expect, message, ['our sending'], 'with the option to send through our sending instead');
    await attention(h, expect, 'Sam', [SAM_MAILBOX, 'reconnect'], 'Needs attention has the item for Sam');
  },
  'email.mailbox.connect.ac5': async ({ h, expect }) => {
    const box = await mailbox(h, expect);
    const a = await ada(h, expect);
    const s = subject('Shared mailbox mail');
    await mailToSam(h, expect, a.id, ident(h, 'ada@example.com'), s);
    expect.ok(!(await seen(h, expect, a.id, 'Kim')).includes(s), 'Kim does not see it while private');
    const shared = await done(expect, rest(h, 'Sam'), E.MailboxUpdate, { id: box.id, visibility: 'shared' }, 'Sam makes it shared');
    try {
      expect.equal(shared.visibility, 'shared', 'it is shared');
      expect.ok((await seen(h, expect, a.id, 'Kim')).includes(s), 'Kim sees the synced conversations with Contacts');
      await loggedBy(h, expect, box.id, 'Sam', 'sharing the mailbox');
    } finally {
      await done(expect, rest(h, 'Sam'), E.MailboxUpdate, { id: box.id, visibility: 'private' }, 'making it private again');
    }
  },
  'email.mailbox.connect.ac6': async ({ h, expect }) => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const code = fake(h, 'outlook').consent('sam.outlook@acme.example');
    const message = refused(expect, await call(assistant, E.MailboxConnect, { provider: 'outlook', credentials: { code } }), 'forbidden', 'the assistant connects a mailbox for Sam');
    mentions(expect, message, ['sign in'], 'a person must sign in to the mailbox provider');
  },
  'email.mailbox.connect.ac7': async ({ h, expect }) => {
    const box = await mailbox(h, expect);
    const list = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), E.MailboxList, {}, 'the Admin of Birch lists mailboxes');
    expect.ok(!list.mailboxes.some((m) => m.id === box.id), "Sam's mailbox does not show");
  },
  'email.mailbox.disconnect.ac1': async ({ h, expect }) => {
    const box = await mailbox(h, expect);
    const a = await ada(h, expect);
    const subjects = await fiveFromAda(h, expect, a.id);
    const out = await done(expect, rest(h, 'Sam'), E.MailboxDisconnect, { id: box.id }, 'Sam disconnects it and keeps the default');
    expect.equal(out.kept >= 5, true, 'the 5 emails are kept');
    const forSam = await seen(h, expect, a.id, 'Sam');
    const forKim = await seen(h, expect, a.id, 'Kim');
    expect.ok(subjects.every((s) => forSam.includes(s)), "the 5 emails stay in Ada's conversation");
    expect.ok(subjects.every((s) => forKim.includes(s)), 'and Kim can now see them');
  },
  'email.mailbox.disconnect.ac2': async ({ h, expect }) => {
    await sender(h, expect);
    const box = await mailbox(h, expect);
    const address = `ada.${stamp()}@example.com`;
    const a = await ada(h, expect, { email: address });
    const synced = await fiveFromAda(h, expect, a.id, address);
    const fromInbox: string[] = [];
    for (const i of [1, 2]) {
      const s = subject(`Sam from the inbox ${i}`);
      await done(expect, rest(h, 'Sam'), V.Send, { contactId: a.id, channel: 'email', from: i === 1 ? SAM_MAILBOX : CAST_SENDER, subject: s, body: 'From the inbox' }, `Sam sends email ${i} from the inbox`);
      fromInbox.push(s);
    }
    const out = await done(expect, rest(h, ADMIN), E.MailboxDisconnect, { id: box.id, syncedMail: 'delete' }, "the Admin disconnects Sam's mailbox and chooses delete");
    expect.ok(out.deleted >= 5, 'the synced emails are deleted');
    const left = await seen(h, expect, a.id, ADMIN);
    expect.ok(synced.every((s) => !left.includes(s)), 'the 5 synced emails are gone');
    expect.ok(fromInbox.every((s) => left.includes(s)), 'the 2 sent from the inbox stay');
    await loggedBy(h, expect, box.id, ADMIN, 'the disconnect');
  },
  'email.mailbox.disconnect.ac3': async ({ h, expect }) => {
    const box = await mailbox(h, expect);
    forbidden(expect, await call(rest(h, 'Kim'), E.MailboxDisconnect, { id: box.id }), "Kim disconnects Sam's mailbox");
    expect.ok((await done(expect, rest(h, 'Sam'), E.MailboxList, {}, "Sam's mailboxes")).mailboxes.some((m) => m.id === box.id && m.status === 'connected'), 'it stays connected');
  },
  'email.mailbox.disconnect.ac4': async ({ h, expect }) => {
    const box = await mailbox(h, expect);
    await done(expect, rest(h, 'Sam'), E.MailboxDisconnect, { id: box.id }, 'Sam disconnects it');
    await done(expect, rest(h, 'Sam'), E.MailboxDisconnect, { id: box.id }, 'disconnecting it again');
  },
  'email.mailbox.disconnect.ac5': async ({ h, expect }) => {
    const box = await mailbox(h, expect);
    const address = `ada.${stamp()}@example.com`;
    const a = await ada(h, expect, { email: address });
    await fiveFromAda(h, expect, a.id, address);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, E.MailboxDisconnect, { id: box.id, syncedMail: 'delete' }), 'the assistant disconnects with delete');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling the approval')).status, 'waiting', 'it waits in the Approvals list');
    expect.ok((await done(expect, rest(h, 'Sam'), E.MailboxList, {}, "Sam's mailboxes")).mailboxes.some((m) => m.id === box.id && m.status === 'connected'), 'nothing changes until he approves');
  },
  'email.mailbox.disconnect.ac6': async ({ h, expect }) => {
    const box = await mailbox(h, expect);
    const s = subject('Your dentist appointment');
    await fake(h, 'gmail').deliver(SAM_MAILBOX, { from: 'reception@dentist.example', subject: s, text: 'See you on Tuesday' });
    await poll(async () => {
      const status = await done(expect, rest(h, 'Sam'), E.SyncStatus, { id: box.id }, 'reading the sync state');
      return status.state === 'up-to-date' && status.backlog === 0 ? status : null;
    }, 'the dentist email synced', 60_000);
    const out = await done(expect, rest(h, 'Sam'), E.MailboxDisconnect, { id: box.id }, 'Sam disconnects and keeps the default');
    expect.ok(out.deleted >= 1, 'mail with someone who is not a Contact is deleted');
    const hits = await done(expect, rest(h, 'Sam'), V.Search, { q: s }, 'searching for the dentist email');
    expect.equal(hits.count, 0, 'that email is gone from our side');
  },
  'email.mailbox.connect.ac8': async ({ h, expect }) => {
    const address = 'sam.partial@acme.example';
    const code = fake(h, 'gmail').consent(address, { without: ['read'] });
    const message = refused(expect, await call(rest(h, 'Sam'), E.MailboxConnect, { provider: 'gmail', credentials: { code, state: await linkState(h, expect, 'Sam', 'gmail') } }), 'invalid_input', 'connecting a Gmail mailbox that may not read mail', 'credentials');
    mentions(expect, message, ['read', 'send'], 'the error says the mailbox must allow reading and sending mail');
    expect.ok(!(await done(expect, rest(h, 'Sam'), E.MailboxList, {}, "Sam's mailboxes")).mailboxes.some((m) => m.address === address), 'nothing is stored');
  },
  'email.mailbox.connect.ac9': async ({ h, expect }) => {
    const box = await kimMailbox(h, expect);
    const address = `ada.${stamp()}@example.com`;
    const a = await ada(h, expect, { email: address });
    await fake(h, 'outlook').revoke(KIM_MAILBOX);
    await fake(h, 'outlook').deliver(KIM_MAILBOX, { from: address, subject: subject('After the revoke'), text: 'Sent once Microsoft withdrew access' });
    await becomes(h, expect, 'Kim', box.id, 'needs-reconnect', 'within 1 minute the mailbox shows as needing reconnecting');
    await attention(h, expect, 'Kim', [KIM_MAILBOX, 'reconnect'], 'Needs attention has the item for Kim');
    const outcome = await call(rest(h, 'Kim'), V.Send, { contactId: a.id, channel: 'email', from: KIM_MAILBOX, subject: 'Re: your quote', body: 'Here it is' });
    const message = refused(expect, outcome, 'invalid_input', 'Kim replies to Ada through her revoked mailbox');
    mentions(expect, message, ['reconnect'], 'the reply is refused, saying the mailbox needs reconnecting');
  },
  'email.mailbox.connect.ac10': async ({ h, expect }) => {
    const box = await mailbox(h, expect);
    const address = `ada.${stamp()}@example.com`;
    const a = await ada(h, expect, { email: address });
    await fake(h, 'gmail').revoke(SAM_MAILBOX);
    await becomes(h, expect, 'Sam', box.id, 'needs-reconnect', "the mail-sync service finds Sam's access revoked");
    await attention(h, expect, 'Sam', [SAM_MAILBOX, 'reconnect'], 'Needs attention has the item for Sam');
    const text = fresh('Sent while the access was revoked');
    await fake(h, 'gmail').deliver(SAM_MAILBOX, { from: address, subject: subject('While revoked'), text });
    const code = fake(h, 'gmail').consent(SAM_MAILBOX);
    const again = await done(expect, rest(h, 'Sam'), E.MailboxConnect, { provider: 'gmail', credentials: { code, state: await linkState(h, expect, 'Sam', 'gmail') } }, 'Sam signs in to Gmail again');
    expect.equal(again.status, 'connected', 'the mailbox shows as connected');
    await waitFor(h, expect, a.id, (m) => m.direction === 'inbound' && m.body.includes(text), "within 1 minute Ada's email shows in her conversation", 60_000);
    expect.equal((await all(h, expect, a.id, 'Sam')).filter((m) => m.body.includes(text)).length, 1, 'once');
    await poll(async () => {
      const items = JSON.stringify(await done(expect, rest(h, 'Sam'), PL.NeedsAttentionList, {}, 'reading Needs attention')).toLowerCase();
      return items.includes(SAM_MAILBOX) && items.includes('reconnect') ? null : true;
    }, 'the Needs attention item is gone', 10_000);
  },
  'email.mailbox.connect.ac11': async ({ h, expect }) => {
    const address = `kim.archive.${stamp()}@acme.example`;
    const adaAt = `ada.${stamp()}@example.com`;
    const a = await ada(h, expect, { email: adaAt });
    const recent = subject('Ten days ago');
    const old = subject('Forty-five days ago');
    const tenDays = h.clock.now() - 10 * DAY;
    await fake(h, 'gmail').deliver(address, { from: adaAt, subject: recent, text: 'From ten days ago', at: tenDays }, { push: false });
    await fake(h, 'gmail').deliver(address, { from: adaAt, subject: old, text: 'From forty-five days ago', at: h.clock.now() - 45 * DAY }, { push: false });
    const box = await connected(h, expect, 'Kim', 'gmail', address);
    const { message } = await waitFor(h, expect, a.id, (m) => m.subject === recent, "within 1 minute the 10-day-old email in Ada's conversation", 60_000, 'Kim');
    expect.ok(Math.abs(Date.parse(message.at) - tenDays) < 60_000, `with its original date (${message.at})`);
    await poll(async () => {
      const status = await done(expect, rest(h, 'Kim'), E.SyncStatus, { id: box.id }, 'reading the sync state');
      return status.state === 'up-to-date' && status.backlog === 0 ? status : null;
    }, 'the past mail is in', 60_000);
    expect.ok(!(await all(h, expect, a.id, 'Kim')).some((m) => m.subject === old), 'the 45-day-old email never comes in');
  },
  'email.mailbox.connect.ac12': async ({ h, expect }) => {
    const address = `kim.backfill.${stamp()}@acme.example`;
    const adaAt = `ada.${stamp()}@example.com`;
    const a = await ada(h, expect, { email: adaAt });
    const base = subject('Backfill');
    const total = 120;
    for (let i = 0; i < total; i++) {
      await fake(h, 'outlook').deliver(address, { from: adaAt, subject: `${base} #${i}`, text: `Email ${i} of ${total}`, at: h.clock.now() - (i % 29) * DAY - (i + 1) * 60_000 }, { push: false });
    }
    await connected(h, expect, 'Kim', 'outlook', address);
    const seen = await poll(async () => {
      const list = (await all(h, expect, a.id, 'Kim')).filter((m) => (m.subject ?? '').startsWith(`${base} #`));
      return list.length >= total ? list : null;
    }, `within 2 minutes all ${total} emails in Ada's conversation`, 120_000);
    expect.equal(seen.length, total, `each of the ${total} shows exactly once (${seen.length} entries)`);
    expect.equal(new Set(seen.map((m) => m.subject)).size, total, 'no email is missing or doubled');
  },
  'email.mailbox.connect.ac13': async ({ h, expect }) => {
    const address = 'kim.imap@acme.example';
    const server = await fake(h, 'imap').account(address);
    const box = await done(expect, rest(h, 'Kim'), E.MailboxConnect, { provider: 'imap', credentials: server }, 'Kim connects her IMAP mailbox with its server details');
    expect.equal({ provider: box.provider, status: box.status, visibility: box.visibility, address: box.address }, { provider: 'imap', status: 'connected', visibility: 'private', address }, 'it is connected and private');
    const hers = await done(expect, rest(h, 'Kim'), E.MailboxList, {}, "Kim's mailbox list");
    expect.ok(hers.mailboxes.some((m) => m.id === box.id), 'Kim sees it');
    expect.ok(!(await done(expect, rest(h, 'Sam'), E.MailboxList, {}, "Sam's mailbox list")).mailboxes.some((m) => m.id === box.id), 'and only Kim');
    expect.ok(!JSON.stringify([box, hers]).includes(server.password), 'no answer holds the password');
    expect.ok(!JSON.stringify(await entries(h, box.id)).includes(server.password), 'no Activity log line holds it');
  },
  'email.mailbox.connect.ac14': async ({ h, expect }) => {
    const address = `kim.archive.imap.${stamp()}@acme.example`;
    const adaAt = `ada.${stamp()}@example.com`;
    const a = await ada(h, expect, { email: adaAt });
    const recent = subject('Ten days ago, over IMAP');
    const old = subject('Forty-five days ago, over IMAP');
    const tenDays = h.clock.now() - 10 * DAY;
    const imap = fake(h, 'imap');
    await imap.account(address);
    await imap.deliver(address, { from: adaAt, subject: recent, text: 'From ten days ago', at: tenDays });
    await imap.deliver(address, { from: adaAt, subject: old, text: 'From forty-five days ago', at: h.clock.now() - 45 * DAY });
    const box = await imapConnected(h, expect, 'Kim', address);
    const { message } = await waitFor(h, expect, a.id, (m) => m.subject === recent, "within 1 minute the 10-day-old email in Ada's conversation", 60_000, 'Kim');
    expect.ok(Math.abs(Date.parse(message.at) - tenDays) < 60_000, `with its original date (${message.at})`);
    await poll(async () => {
      const status = await done(expect, rest(h, 'Kim'), E.SyncStatus, { id: box.id }, 'reading the sync state');
      return status.state === 'up-to-date' && status.backlog === 0 ? status : null;
    }, 'the past mail is in', 60_000);
    expect.ok(!(await all(h, expect, a.id, 'Kim')).some((m) => m.subject === old), 'the 45-day-old email never comes in');
  },
  'email.mailbox.disconnect.ac8': async ({ h, expect }) => {
    const address = `kim.leaving.${stamp()}@acme.example`;
    const imap = fake(h, 'imap');
    const server = await imap.account(address);
    const box = await imapConnected(h, expect, 'Kim', address);
    const kept = await keptSecret(h, 'Acme', server.password);
    expect.ok(kept.sealed > 0 && kept.plain === 0, `while connected, the password is kept sealed in the secrets store alone (${JSON.stringify(kept)})`);
    await done(expect, rest(h, 'Kim'), E.MailboxDisconnect, { id: box.id }, 'Kim disconnects it');
    await poll(async () => {
      const left = await keptSecret(h, 'Acme', server.password);
      return left.sealed === 0 && left.plain === 0 && imap.sessions(address).length === 0 ? true : null;
    }, 'within 1 minute no copy of the password on our side, and no connection of ours at the IMAP server', 60_000);
    const adaAt = `ada.${stamp()}@example.com`;
    const a = await ada(h, expect, { email: adaAt });
    const s = subject('After the IMAP disconnect');
    await imap.deliver(address, { from: adaAt, subject: s, text: 'To Kim, after she disconnected' });
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    for (const who of ['Kim', ADMIN]) expect.ok(!(await all(h, expect, a.id, who)).some((m) => m.subject === s), `mail Ada sends afterwards never shows, for ${who}`);
  },
  'email.mailbox.disconnect.ac7': async ({ h, expect }) => {
    const sam = await mailbox(h, expect);
    const kim = await kimMailbox(h, expect);
    await done(expect, rest(h, 'Sam'), E.MailboxDisconnect, { id: sam.id }, 'Sam disconnects his Gmail mailbox');
    await done(expect, rest(h, 'Kim'), E.MailboxDisconnect, { id: kim.id }, 'Kim disconnects her Outlook mailbox');
    const gmail = fake(h, 'gmail');
    const outlook = fake(h, 'outlook');
    await poll(async () => (!gmail.watching(SAM_MAILBOX) && gmail.grants(SAM_MAILBOX) === 0 && !outlook.watching(KIM_MAILBOX) ? true : null), 'the providers no longer hold our watch, sign-in or subscription', 30_000);
    const address = `ada.${stamp()}@example.com`;
    const a = await ada(h, expect, { email: address });
    const s = subject('After the disconnect');
    await gmail.deliver(SAM_MAILBOX, { from: address, subject: s, text: 'To Sam, after he disconnected' });
    await outlook.deliver(KIM_MAILBOX, { from: address, subject: s, text: 'To Kim, after she disconnected' });
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    for (const who of ['Sam', 'Kim', ADMIN]) expect.ok(!(await all(h, expect, a.id, who)).some((m) => m.subject === s), `mail Ada sends afterwards never shows, for ${who}`);
  },
} satisfies Bindings;
