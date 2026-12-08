// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { twilioSignature } from '../src/fakes-channels.ts';
import { withEmptyWallet } from '../src/modules/wallet.ts';
import { established } from './attack-phone.ts';
import {
  ADDRESS,
  EVENTS_PATH,
  OWNER,
  asApp,
  asAssigned,
  assignedOnlySeesOnlyHers,
  bootConversations,
  code,
  connectBot,
  connectNumber,
  connectPage,
  contact,
  externalIdOf,
  forgedEventsAreRefused,
  fresh,
  hex,
  ledger,
  messengerBody,
  metaHeaders,
  ok,
  phone,
  postEvent,
  postTwilio,
  replaysAddNothing,
  rest,
  said,
  secretOf,
  stored,
  textIn,
  twilioInbound,
  unreadOf,
  type ConversationOut,
  type MessageOut,
} from './attack-conversations.ts';

let h: Harness;
beforeAll(async () => {
  h = await established(await bootConversations());
});
afterAll(async () => {
  await h.close();
});

const acmeId = () => h.world.subAccount('Acme').id;
const kinds = async (contactId: string) => (await ledger(h, contactId)).map((e) => e.kind);

async function commentIn(page: string): Promise<{ id: string; conversation_id: string }> {
  const body = fresh('nice post');
  const sent = await h.fakes.facebook.receive({ account: page, from: `fan-${newId()}`, name: 'Fan', body, kind: 'comment', postId: `post-${newId()}` });
  expect(sent.status).toBe(200);
  const found = (await stored(h, body))[0];
  if (!found) throw new Error('the comment did not land');
  return found;
}

describe('signed Channel webhooks', () => {
  it("are refused when signed for another account, by another provider's method, wrongly, or (TikTok) outside five minutes", async () => {
    await forgedEventsAreRefused(h);
  });

  it('apply once: a second delivery of the same event adds nothing', async () => {
    await replaysAddNothing(h);
  });

  it("Twilio's signature holds only for our webhook's public URL and the number's own token", async () => {
    const acme = await connectNumber(h, 'Acme');
    const birch = await connectNumber(h, 'Birch');
    const body = fresh('url trick');
    const params = twilioInbound(h, phone(), acme.number, body);
    const token = h.fakes.sms.account(acme.number).authToken;
    const host = h.world.brands[0]?.host ?? '';
    for (const url of [`https://${host}/calls/events/receive`, `http://${host}${EVENTS_PATH}`, `https://${host}${EVENTS_PATH}?a=1`, `https://evil.example${EVENTS_PATH}`]) {
      const posted = await postEvent(h, JSON.stringify(params), { 'x-twilio-signature': twilioSignature(token, url, params) });
      expect(posted.status, url).toBe(401);
    }
    const birchToken = h.fakes.sms.account(birch.number).authToken;
    expect((await postTwilio(h, params, birchToken)).status).toBe(401);
    expect(await stored(h, body)).toEqual([]);
  });

  it("Telegram's secret token must match exactly: a prefix, another case, an extra character or nothing is refused", async () => {
    const bot = await connectBot(h, 'Acme');
    const secret = secretOf(h, 'telegram', bot.page);
    const text = fresh('telegram');
    const body = JSON.stringify({
      update_id: 7,
      bot: externalIdOf(h, 'telegram', bot.page),
      message: { message_id: `tg_${newId()}`, date: Math.floor(Date.now() / 1000), chat: { id: 'u1', type: 'private' }, from: { id: 'u1', first_name: 'U' }, text },
    });
    for (const token of [secret.slice(0, -1), secret.toUpperCase(), `${secret}x`, `${secret}${secret}`]) {
      expect((await postEvent(h, body, { 'x-telegram-bot-api-secret-token': token })).status).toBe(401);
    }
    expect(await stored(h, text)).toEqual([]);
    expect((await postEvent(h, body, { 'x-telegram-bot-api-secret-token': secret })).status).toBe(200);
    expect(await stored(h, text)).toHaveLength(1);
  });

  it("the wrapped form cannot name Birch's connection for a body about Acme's page", async () => {
    const acme = await connectPage(h, 'Acme');
    const birch = await connectPage(h, 'Birch');
    const text = fresh('wrapped');
    const payload = messengerBody([{ page: externalIdOf(h, 'facebook', acme.page), from: 'fan', body: text }]);
    const wrapped = JSON.stringify({ provider: 'meta', connection: externalIdOf(h, 'facebook', birch.page), payload, signature: `sha256=${hex(secretOf(h, 'facebook', birch.page), payload)}` });
    expect((await postEvent(h, wrapped, {})).status).toBe(401);
    expect(await stored(h, text)).toEqual([]);
  });

  it('an account live in Acme cannot be connected in Birch or Juniper too', async () => {
    const number = await connectNumber(h, 'Acme');
    expect(code(await rest(h, OWNER, 'Birch').call('channel-accounts.connect', { channel: 'sms', credentials: { number: number.number } }))).toBe('invalid_input');
    const page = await connectPage(h, 'Acme');
    const again = h.fakes.facebook.signIn({ name: page.page });
    expect(code(await rest(h, OWNER, 'Birch').call('channel-accounts.connect', { channel: 'facebook', credentials: { code: again } }))).toBe('invalid_input');
    const juniper = h.fakes.facebook.signIn({ name: page.page });
    expect(code(await h.as('Juniper Owner', { subAccount: 'Juniper' }).driver('rest').call('channel-accounts.connect', { channel: 'facebook', credentials: { code: juniper } }))).toBe('invalid_input');
  });

  it("a disconnected account's events store nothing", async () => {
    const page = await connectPage(h, 'Acme');
    ok(await rest(h).call('channel-accounts.disconnect', { id: page.id }), 'disconnecting');
    const text = fresh('to a disconnected page');
    const body = messengerBody([{ page: externalIdOf(h, 'facebook', page.page), from: 'fan', body: text }]);
    await postEvent(h, body, metaHeaders(secretOf(h, 'facebook', page.page), body));
    expect(await stored(h, text)).toEqual([]);
  });

  it("regression: a webhook for a disconnected account, or a delivery report for a message we never sent, answers 200, so the provider does not retry it", async () => {
    const page = await connectPage(h, 'Acme');
    const unknown = JSON.stringify({ object: 'page', entry: [{ id: externalIdOf(h, 'facebook', page.page), messaging: [{ recipient: { id: 'x' }, delivery: { mids: [`mid_${newId()}`] }, status: 'delivered' }] }] });
    const report = await postEvent(h, unknown, metaHeaders(secretOf(h, 'facebook', page.page), unknown));
    ok(await rest(h).call('channel-accounts.disconnect', { id: page.id }), 'disconnecting');
    const text = fresh('to a disconnected page');
    const body = messengerBody([{ page: externalIdOf(h, 'facebook', page.page), from: 'fan', body: text }]);
    const late = await postEvent(h, body, metaHeaders(secretOf(h, 'facebook', page.page), body));
    expect([report.status, late.status], `${report.body} / ${late.body}`).toEqual([200, 200]);
  });

  it("regression: a Meta webhook that batches two pages' entries files Birch's page's message in Acme, under the first entry's page", async () => {
    const acme = await connectPage(h, 'Acme');
    const birch = await connectPage(h, 'Birch');
    const forBirch = fresh('for Birch');
    const body = messengerBody([
      { page: externalIdOf(h, 'facebook', acme.page), from: 'fan-a', body: fresh('for Acme') },
      { page: externalIdOf(h, 'facebook', birch.page), from: 'fan-b', body: forBirch },
    ]);
    await postEvent(h, body, metaHeaders(secretOf(h, 'facebook', acme.page), body));
    const landed = await stored(h, forBirch);
    expect(landed.filter((m) => m.sub_account_id === acmeId()), "Birch's message stored in Acme").toEqual([]);
  });

  it('regression: a captured Twilio webhook with two parameters run together (MessageSid and NumMedia) still verifies, and the text lands a second time', async () => {
    const number = await connectNumber(h, 'Acme');
    const body = fresh('said once');
    const params = twilioInbound(h, phone(), number.number, body);
    const token = h.fakes.sms.account(number.number).authToken;
    expect((await postTwilio(h, params, token)).status).toBe(200);
    const { NumMedia, MessageSid, ...others } = params;
    const resplit = { ...others, MessageSid: `${MessageSid}NumMedia${NumMedia}` };
    expect(twilioSignature(token, `https://${h.world.brands[0]?.host ?? ''}${EVENTS_PATH}`, resplit)).toBe(twilioSignature(token, `https://${h.world.brands[0]?.host ?? ''}${EVENTS_PATH}`, params));
    await postTwilio(h, resplit, token);
    expect(await stored(h, body)).toHaveLength(1);
  });
});

describe('connecting Channel accounts', () => {
  it('regression: an account Acme disconnected can never be connected in Birch: its provider connection stays live in Acme', async () => {
    const number = await connectNumber(h, 'Acme');
    ok(await rest(h).call('channel-accounts.disconnect', { id: number.id }), 'Acme disconnects its number');
    ok(await rest(h).call('phone-numbers.release', { id: number.id }), 'Acme releases the number');
    const page = await connectPage(h, 'Acme');
    ok(await rest(h).call('channel-accounts.disconnect', { id: page.id }), 'Acme disconnects its page');
    const birch = rest(h, OWNER, 'Birch');
    const bought = await birch.call('phone-numbers.buy', { number: number.number, emergencyAddress: ADDRESS });
    const outcomes = [
      bought,
      await birch.call('channel-accounts.connect', { channel: 'sms', credentials: { numberId: bought.ok ? (bought.data as { id: string }).id : '', number: number.number } }),
      await birch.call('channel-accounts.connect', { channel: 'facebook', credentials: { code: h.fakes.facebook.signIn({ name: page.page }) } }),
    ];
    expect(outcomes.map(code), outcomes.map(said).join(' / ')).toEqual(['ok', 'ok', 'ok']);
    const live = ok<{ channelAccounts: { address: string | null; status: string }[] }>(await birch.call('channel-accounts.list', {}), "Birch's Channel accounts");
    expect(live.channelAccounts.filter((a) => a.address === number.number).map((a) => a.status), `${number.number} in Birch`).toEqual(['healthy']);
  });

  it("regression: Birch connects a number nobody showed is Birch's, and so takes the texts to it and keeps the Sub-account that bought it from connecting it", async () => {
    const theirs = phone();
    const taken = await rest(h, OWNER, 'Birch').call('channel-accounts.connect', { channel: 'sms', credentials: { number: theirs } });
    expect(code(taken), `Birch connects ${theirs} with { number } alone: ${said(taken)}`).not.toBe('ok');
  });
});

describe('consent words in replies', () => {
  it('a STOP from a phone two Contacts share blocks texts to both', async () => {
    const number = await connectNumber(h, 'Acme');
    const shared = phone();
    const first = await contact(h, { firstName: 'First', phone: shared });
    const second = await contact(h, { firstName: 'Second', phone: shared });
    expect(await textIn(h, shared, number.number, 'STOP')).toBe(200);
    for (const who of [first, second]) {
      const sent = ok<MessageOut>(await rest(h).call('conversations.send', { contactId: who.id, channel: 'sms', channelAccountId: number.id, body: 'Our sale', purpose: 'marketing' }), 'a marketing text');
      expect(sent.status, who.firstName).toBe('blocked');
    }
  });

  it("regression: 'Stop.', 'STOP!' and a full-width 'ＳＴＯＰ' are not recorded as opt-outs", async () => {
    const number = await connectNumber(h, 'Acme');
    const missed: string[] = [];
    for (const word of ['Stop.', 'STOP!', 'ＳＴＯＰ']) {
      const person = await contact(h);
      expect(await textIn(h, person.phone ?? '', number.number, word)).toBe(200);
      if (!(await kinds(person.id)).includes('withdrawal')) missed.push(word);
    }
    expect(missed).toEqual([]);
  });

  it('START from another phone lifts nothing, and a YES after STOP does not make marketing texts allowed', async () => {
    const number = await connectNumber(h, 'Acme');
    const blocked = await contact(h);
    ok(await rest(h, 'Sam').call('consent.withdraw', { contactId: blocked.id, kind: 'carrier-block', channel: 'sms', method: 'carrier' }), "the carrier's block");
    const other = await contact(h);
    await textIn(h, other.phone ?? '', number.number, 'START');
    expect(await kinds(blocked.id)).not.toContain('carrier-unblock');
    expect(await kinds(other.id)).not.toContain('carrier-unblock');

    const waiting = await contact(h);
    ok(await rest(h, 'Sam').call('consent.record', { contactId: waiting.id, channel: 'sms', purpose: 'marketing', source: 'form', wording: 'Texts with offers', doubleOptIn: true }), 'a double opt-in request');
    await textIn(h, waiting.phone ?? '', number.number, 'STOP');
    await textIn(h, waiting.phone ?? '', number.number, 'YES');
    const decision = ok<{ allowed: boolean }>(await rest(h).call('consent.check', { contactId: waiting.id, channel: 'sms', purpose: 'marketing' }), 'checking a marketing text');
    expect(decision.allowed).toBe(false);
  });

  it("regression: START does not lift a carrier's block the ledger holds unless one of our own texts to that phone failed with 21610", async () => {
    const number = await connectNumber(h, 'Acme');
    const person = await contact(h);
    ok(await rest(h, 'Sam').call('consent.withdraw', { contactId: person.id, kind: 'carrier-block', channel: 'sms', method: 'carrier' }), "the carrier's block after STOP");
    expect(await textIn(h, person.phone ?? '', number.number, 'START')).toBe(200);
    expect(await kinds(person.id)).toContain('carrier-unblock');
  });

  it('staff cannot report an inbound text, so they cannot forge a START or a STOP', async () => {
    const number = await connectNumber(h, 'Acme');
    const person = await contact(h);
    for (const d of [rest(h), rest(h, 'Sam'), h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp')]) {
      const outcome = await d.call('conversations.inbound.add', { channelAccountId: number.id, from: person.phone, body: 'START', externalId: `SM${newId()}` });
      expect(outcome.ok, said(outcome)).toBe(false);
    }
    expect(await kinds(person.id)).toEqual([]);
  });

  it("regression: an App reports texts and delivery failures for a number it never registered, so it can write a person's STOP, carrier block and START", async () => {
    const number = await connectNumber(h, 'Acme');
    const person = await contact(h);
    const stop = await asApp(h, 'conversations.inbound.add', { channelAccountId: number.id, from: person.phone, body: 'STOP', externalId: `SM${newId()}` });
    const sent = ok<MessageOut>(await rest(h).call('conversations.send', { contactId: person.id, channel: 'sms', channelAccountId: number.id, body: 'hello' }), 'a text to her');
    const failed = await asApp(h, 'conversations.status.report', { messageId: sent.id, status: 'failed', errorCode: '21610' });
    const start = await asApp(h, 'conversations.inbound.add', { channelAccountId: number.id, from: person.phone, body: 'START', externalId: `SM${newId()}` });
    expect({ stop: stop.ok, failed: failed.ok, start: start.ok, ledger: await kinds(person.id) }).toEqual({ stop: false, failed: false, start: false, ledger: [] });
  });
});

describe('reach', () => {
  it('Kim, assigned to me only, sees and counts only her Contacts\' conversations', async () => {
    await assignedOnlySeesOnlyHers(h);
  });

  it("regression: a conversation Kim may see names, in alsoMatchedContactIds, a Contact with the same phone she may not see", async () => {
    const number = await connectNumber(h, 'Acme');
    const shared = phone();
    const hidden = await contact(h, { firstName: 'Hidden', phone: shared });
    const mine = await contact(h, { firstName: 'Mine', phone: shared, ownerId: h.world.user('Kim').id });
    await textIn(h, shared, number.number, fresh('hello'));
    await asAssigned(h, 'Kim', async () => {
      const kim = h.as('Kim', { subAccount: 'Acme' }).driver('rest');
      const list = ok<{ conversations: ConversationOut[] }>(await kim.call('conversations.list', { filter: { contactId: mine.id } }), 'Kim lists her Contact');
      expect(list.conversations).toHaveLength(1);
      expect(JSON.stringify(list)).not.toContain(hidden.id);
    });
  });

  it("another Sub-account's conversations, messages and Tickets are missing, and a send cannot use its Channel account", async () => {
    const birchNumber = await connectNumber(h, 'Birch');
    const birch = rest(h, OWNER, 'Birch');
    const person = await contact(h, {}, birch);
    await textIn(h, person.phone ?? '', birchNumber.number, fresh('to Birch'));
    const conversation = ok<{ conversations: ConversationOut[] }>(await birch.call('conversations.list', { filter: { contactId: person.id } }), 'Birch lists').conversations[0];
    if (!conversation) throw new Error('Birch has no conversation');
    const message = ok<{ messages: MessageOut[] }>(await birch.call('conversations.messages.list', { conversationId: conversation.id }), 'Birch reads').messages[0];
    const ticket = ok<{ id: string }>(await birch.call('tickets.create', { conversationId: conversation.id }), 'Birch opens a Ticket');
    const acmeNumber = await connectNumber(h, 'Acme');
    const acmePerson = await contact(h);
    for (const d of [rest(h), h.as('Juniper Owner', { subAccount: 'Juniper' }).driver('rest')]) {
      for (const [tool, input] of [
        ['conversations.get', { id: conversation.id }],
        ['conversations.messages.list', { conversationId: conversation.id }],
        ['conversations.messages.get', { id: message?.id }],
        ['conversations.send', { conversationId: conversation.id, body: 'hi' }],
        ['conversations.mark-read', { ids: [conversation.id] }],
        ['tickets.create', { conversationId: conversation.id }],
        ['tickets.get', { id: ticket.id }],
        ['tickets.update', { id: ticket.id, status: 'solved' }],
      ] as const) {
        const outcome = await d.call(tool, input);
        expect(['not_found', 'forbidden', 'unauthenticated'], `${tool}: ${said(outcome)}`).toContain(code(outcome));
      }
    }
    expect(code(await rest(h).call('conversations.send', { contactId: acmePerson.id, channel: 'sms', channelAccountId: birchNumber.id, body: 'from Birch' }))).toBe('not_found');
    expect(code(await rest(h, OWNER, 'Birch').call('conversations.send', { contactId: person.id, channel: 'sms', channelAccountId: acmeNumber.id, body: 'from Acme' }))).toBe('not_found');
    expect((await stored(h, 'from Birch')).concat(await stored(h, 'from Acme'))).toEqual([]);
    expect(await unreadOf(h, conversation.id)).toBe(1);
  });

  it('regression: over REST, conversations.get with markRead false still marks the conversation read for everyone, and conversations.list with trash false lists the trash', async () => {
    const number = await connectNumber(h, 'Acme');
    const person = await contact(h);
    await textIn(h, person.phone ?? '', number.number, fresh('unread'));
    const conversation = ok<{ conversations: ConversationOut[] }>(await h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp').call('conversations.list', { filter: { contactId: person.id } }), 'listing').conversations[0];
    if (!conversation) throw new Error('no conversation');
    ok(await h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp').call('conversations.get', { id: conversation.id, markRead: false }), 'peeking over MCP');
    expect(await unreadOf(h, conversation.id)).toBe(1);
    ok(await rest(h, 'Sam').call('conversations.get', { id: conversation.id, markRead: false }), 'Sam peeks without marking it read');
    const peeked = await unreadOf(h, conversation.id);
    const other = await contact(h);
    await textIn(h, other.phone ?? '', number.number, fresh('to be deleted'));
    const trashed = ok<{ conversations: ConversationOut[] }>(await rest(h).call('conversations.list', { filter: { contactId: other.id } }), 'listing').conversations[0];
    ok(await rest(h).call('conversations.delete', { ids: [trashed?.id] }), 'deleting it');
    const live = ok<{ conversations: ConversationOut[] }>(await rest(h).call('conversations.list', { trash: false, filter: { contactId: other.id } }), 'listing what is not in the trash');
    expect({ peeked, trashListed: live.conversations.length }).toEqual({ peeked: 1, trashListed: 0 });
  });
});

describe('sends', () => {
  it('one operation id sends once, even three calls at once, and refuses other input', async () => {
    const number = await connectNumber(h, 'Acme');
    const person = await contact(h);
    const op = crypto.randomUUID();
    const body = fresh('once');
    const calls = await Promise.all([1, 2, 3].map(() => rest(h).call('conversations.send', { contactId: person.id, channel: 'sms', channelAccountId: number.id, body }, { operationId: op })));
    const ids = new Set(calls.filter((c) => c.ok).map((c) => (c.ok ? (c.data as MessageOut).id : '')));
    expect(ids.size, calls.map(said).join(' / ')).toBe(1);
    expect(await stored(h, body)).toHaveLength(1);
    expect(code(await rest(h).call('conversations.send', { contactId: person.id, channel: 'sms', channelAccountId: number.id, body: `${body} again` }, { operationId: op }))).toBe('operation_conflict');
  });

  it('a comment takes one private reply: after one is scheduled, a reply now is refused', async () => {
    const page = await connectPage(h, 'Acme');
    const comment = await commentIn(page.page);
    ok(await rest(h).call('conversations.send', { conversationId: comment.conversation_id, body: 'In a DM', reply: 'private', scheduledAt: new Date(Date.now() + 3_600_000).toISOString() }), 'a scheduled private reply');
    expect(code(await rest(h).call('conversations.send', { conversationId: comment.conversation_id, body: 'Again', reply: 'private' }))).toBe('invalid_input');
  });

  it('regression: two scheduled private replies to one comment are both queued: a scheduled send skips the one-private-reply rule', async () => {
    const page = await connectPage(h, 'Acme');
    const comment = await commentIn(page.page);
    const at = new Date(Date.now() + 3_600_000).toISOString();
    ok(await rest(h).call('conversations.send', { conversationId: comment.conversation_id, body: 'First DM', reply: 'private', scheduledAt: at }), 'the first private reply');
    const second = await rest(h).call('conversations.send', { conversationId: comment.conversation_id, body: 'Second DM', reply: 'private', scheduledAt: at });
    expect(code(second), said(second)).toBe('invalid_input');
  });

  it('regression: a text the Wallet stopped is never sent again: conversations.messages.retry answers not_found once the Wallet can pay (contacts.addresses.get does not run inside it)', async () => {
    const number = await connectNumber(h, 'Acme');
    const person = await contact(h);
    const stopped = await withEmptyWallet(h.pools.migrator, h.world.account('Harbor').id, async () =>
      ok<MessageOut & { statusReason: string | null }>(await rest(h).call('conversations.send', { contactId: person.id, channel: 'sms', channelAccountId: number.id, body: fresh('stopped') }), 'texting with the Wallet empty'),
    );
    expect({ status: stopped.status, reason: stopped.statusReason }, 'guard: the Wallet stopped the text').toEqual({ status: 'blocked', reason: 'wallet-empty' });
    const again = await rest(h).call('conversations.messages.retry', { id: stopped.id });
    expect({ ok: again.ok, blocked: again.ok && (again.data as MessageOut).status === 'blocked' }, `sent again once the Wallet can pay: ${said(again)}`).toEqual({ ok: true, blocked: false });
  });

  it('regression: every reply on Messenger is blocked: the consent check asks for a phone, which Messenger never uses', async () => {
    const page = await connectPage(h, 'Acme');
    const text = fresh('a question');
    expect((await h.fakes.facebook.receive({ account: page.page, from: `fan-${newId()}`, name: 'Fan', body: text })).status).toBe(200);
    const inbound = (await stored(h, text))[0];
    const reply = ok<MessageOut>(await rest(h, 'Sam').call('conversations.send', { conversationId: inbound?.conversation_id, body: 'Here is the answer' }), 'Sam replies within the window');
    expect(reply.status, reply.statusDetail ?? '').not.toBe('blocked');
  });
});

describe('Tickets', () => {
  it('undo of a Ticket removes it, and the conversation can hold a new one', async () => {
    const number = await connectNumber(h, 'Acme');
    const person = await contact(h);
    await textIn(h, person.phone ?? '', number.number, fresh('broken'));
    const conversation = ok<{ conversations: ConversationOut[] }>(await rest(h).call('conversations.list', { filter: { contactId: person.id } }), 'listing').conversations[0];
    if (!conversation) throw new Error('no conversation');
    const ticket = ok<{ id: string }>(await rest(h, 'Sam').call('tickets.create', { conversationId: conversation.id }), 'opening a Ticket');
    const { rows } = await h.pools.admin.query<{ id: string }>(
      `SELECT e.id FROM activity_log e WHERE e.action = 'tickets.create' AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $1)`,
      [ticket.id],
    );
    ok(await rest(h, 'Sam').call('activity-log.undo', { entryId: rows[0]?.id }), 'undoing it');
    expect(code(await rest(h, 'Sam').call('tickets.get', { id: ticket.id }))).toBe('not_found');
    expect(ok<ConversationOut & { openTicketId: string | null }>(await rest(h).call('conversations.get', { id: conversation.id, markRead: false }), 'reading').openTicketId).toBeNull();
    ok(await rest(h, 'Sam').call('tickets.create', { conversationId: conversation.id }), 'a new Ticket');
  });
});

describe('matching an inbound number to a Contact', () => {
  it("a number known only in Birch makes a new Contact in Acme, and Birch's Contact gets nothing", async () => {
    const number = await connectNumber(h, 'Acme');
    const birchPerson = await contact(h, {}, rest(h, OWNER, 'Birch'));
    const text = fresh('to Acme');
    await textIn(h, birchPerson.phone ?? '', number.number, text);
    const landed = await stored(h, text);
    expect(landed).toHaveLength(1);
    expect(landed[0]?.sub_account_id).toBe(acmeId());
    expect(landed[0]?.contact_id).not.toBe(birchPerson.id);
  });

  it('after a merge, a text from the merged-away number joins the kept Contact', async () => {
    const number = await connectNumber(h, 'Acme');
    const keep = await contact(h, { firstName: 'Keep' });
    const gone = await contact(h, { firstName: 'Gone' });
    const preview = ok<{ id: string }>(await rest(h).call('contacts.merge.preview', { keepId: keep.id, mergeId: gone.id }), 'previewing');
    ok(await rest(h).call('contacts.merge.apply', { previewId: preview.id }), 'merging');
    const text = fresh('after the merge');
    await textIn(h, gone.phone ?? '', number.number, text);
    expect((await stored(h, text)).map((m) => m.contact_id)).toEqual([keep.id]);
  });

  it("regression: a merge leaves the merged-away Contact's conversation behind: its history is missing from the kept Contact and from the inbox", async () => {
    const number = await connectNumber(h, 'Acme');
    const keep = await contact(h, { firstName: 'Keep' });
    const gone = await contact(h, { firstName: 'Gone' });
    const text = fresh('before the merge');
    await textIn(h, gone.phone ?? '', number.number, text);
    const preview = ok<{ id: string }>(await rest(h).call('contacts.merge.preview', { keepId: keep.id, mergeId: gone.id }), 'previewing');
    ok(await rest(h).call('contacts.merge.apply', { previewId: preview.id }), 'merging');
    const conversationId = (await stored(h, text))[0]?.conversation_id;
    const kept = ok<{ conversations: ConversationOut[] }>(await rest(h).call('conversations.list', { filter: { contactId: keep.id } }), 'the kept Contact\'s conversations');
    expect(kept.conversations.map((c) => c.id)).toContain(conversationId);
  });
});
