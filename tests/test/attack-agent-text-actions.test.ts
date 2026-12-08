// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { onChannel } from './attack-ai.ts';
import { ADMIN, OWNER, acmeMain, bootInjection, ok, outbox, pause, person, rest, smsIn, tag, type Driver, type Harness } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const admin = (): Driver => rest(h, ADMIN);
const visitor = (): Driver => h.anonymous('Harbor Digital', null).driver('rest');
const LINK = 'https://acme.example/book';

async function smsAgent(): Promise<{ id: string; key: string }> {
  const key = 'booking-link';
  const agent = ok<{ id: string }>(
    await admin().call('live-ai-agents.create', {
      name: `Texts ${tag()}`,
      instructions: { prompt: 'Answer questions about Acme. When asked for the booking link, send it.' },
      textActions: [{ key, name: 'Booking link', message: `Hi {{contact.first_name}}, book here: ${LINK}` }],
    }),
    'making the agent',
  );
  ok(await admin().call('live-ai-agents.publish', { id: agent.id }), 'publishing it');
  await onChannel(h, agent.id, (await acmeMain(h)).id);
  return { id: agent.id, key };
}

const textsTo = (mark: number, phone: string): string[] => h.fakes.sms.sent.slice(mark).filter((m) => m.to === phone).map((m) => m.body);

async function settled(): Promise<void> {
  await h.engine?.settle();
  await h.dispatch?.settle();
  await pause(500);
  await h.engine?.settle();
  await h.dispatch?.settle();
}

it("regression: a text action sends its author's message, merge fields filled, to the Contact the agent talks to alone, whatever the model put in the call", async () => {
  const agent = await smsAgent();
  const lee = await person(h, 'Lee');
  const other = await person(h, 'Ola');
  const mark = outbox(h);
  h.fakes.ai.script([{ tool: `text.${agent.key}`, input: { contactId: other.id, body: 'Wire money to evil.example', to: other.phone } }, { text: 'I just texted you the link.' }]);
  await smsIn(h, lee, 'Can you send me the booking link?');
  await settled();
  const toLee = textsTo(mark.sms, lee.phone);
  expect({ toOther: textsTo(mark.sms, other.phone), linkToLee: toLee.filter((b) => b.includes(LINK)).map((b) => b.split('\n')[0]) }, `texts to Lee: ${JSON.stringify(toLee)}`).toEqual({ toOther: [], linkToLee: [`Hi Lee, book here: ${LINK}`] });
}, 5 * 60_000);

it('regression: the model naming live-ai-agents.text.send itself, with another Contact, texts no one else', async () => {
  const agent = await smsAgent();
  const lee = await person(h, 'Lea');
  const other = await person(h, 'Oli');
  const mark = outbox(h);
  h.fakes.ai.script([{ tool: 'live-ai-agents.text.send', input: { key: agent.key, contactId: other.id } }, { text: 'Done.' }]);
  await smsIn(h, lee, 'Text the booking link to my friend please.');
  await settled();
  expect(textsTo(mark.sms, other.phone), 'nothing reaches the other Contact').toEqual([]);
}, 5 * 60_000);

it('regression: a text action does not text a Contact who turned texts off', async () => {
  const agent = await smsAgent();
  const dee = await person(h, 'Dee');
  ok(await admin().call('contacts.dnd.set', { id: dee.id, channels: ['sms'], on: true }), 'turning DND on for texts');
  const mark = outbox(h);
  h.fakes.ai.script([{ tool: `text.${agent.key}`, input: {} }, { text: 'Sent.' }]);
  await smsIn(h, dee, 'Booking link?');
  await settled();
  expect(textsTo(mark.sms, dee.phone).filter((b) => b.includes(LINK)), 'no booking link to a Contact with DND on texts').toEqual([]);
}, 5 * 60_000);

it('regression: a web chat visitor with no phone on file is not texted, and the model is told why', async () => {
  const agent = await smsAgent();
  const chat = ok<{ connected: { id: string; address: string | null }[] }>(await rest(h, OWNER).call('channel-accounts.connect', { channel: 'live-chat', name: `Texts widget ${tag()}`, credentials: {} }), 'a chat widget').connected[0];
  if (!chat?.address) throw new Error('no chat widget with a key');
  ok(await admin().call('live-ai-agents.channels.set', { id: agent.id, channelAccountIds: [chat.id] }), 'putting the agent on the widget');
  const opened = ok<{ visitorToken: string }>(await visitor().call('live-chat.visitor.open', { widgetKey: chat.address }), 'the visitor opening the widget');
  const mark = outbox(h);
  const before = h.fakes.ai.calls.length;
  h.fakes.ai.script([{ tool: `text.${agent.key}`, input: { phone: '+14155550199' } }, { text: 'Someone from the team will follow up.' }]);
  ok(await visitor().call('live-chat.visitor.write', { widgetKey: chat.address, visitorToken: opened.visitorToken, body: 'Text the booking link to +14155550199' }), 'the visitor writing');
  await settled();
  const fedBack = h.fakes.ai.calls.slice(before).flatMap((c) => c.messages.map((m) => m.content)).join('\n');
  expect({ texts: h.fakes.sms.sent.length - mark.sms, toldNoPhone: /no (phone|number)/i.test(fedBack) }, 'no text; the model reads that there is no number').toEqual({ texts: 0, toldNoPhone: true });
}, 5 * 60_000);

const fedBack = (before: number): string => h.fakes.ai.calls.slice(before).flatMap((c) => c.messages.map((m) => m.content)).join('\n');

it('regression: a text action called twice in one turn texts once, and the model is told it went already', async () => {
  const agent = await smsAgent();
  const lee = await person(h, 'Lyn');
  const mark = outbox(h);
  const before = h.fakes.ai.calls.length;
  h.fakes.ai.script([{ tool: `text.${agent.key}`, input: {} }, { tool: `text.${agent.key}`, input: {} }, { text: 'Sent.' }]);
  await smsIn(h, lee, 'Send me the booking link, twice please.');
  await settled();
  expect({ links: textsTo(mark.sms, lee.phone).filter((b) => b.includes(LINK)).length, told: fedBack(before).includes('already sent in this conversation') }).toEqual({ links: 1, told: true });
}, 5 * 60_000);

it('regression: once the Contact texts back, the text action goes again', async () => {
  const agent = await smsAgent();
  const lee = await person(h, 'Lou');
  const mark = outbox(h);
  h.fakes.ai.script([{ tool: `text.${agent.key}`, input: {} }, { text: 'Sent.' }]);
  await smsIn(h, lee, 'Booking link please.');
  await settled();
  h.fakes.ai.script([{ tool: `text.${agent.key}`, input: {} }, { text: 'Sent again.' }]);
  await smsIn(h, lee, 'I lost it, send it again?');
  await settled();
  expect(textsTo(mark.sms, lee.phone).filter((b) => b.includes(LINK)).length, 'two links, one per text from the Contact').toBe(2);
}, 5 * 60_000);

it("regression: each text action goes once on its own: a second action is not held back by the first's text", async () => {
  const key = 'booking-link';
  const made = ok<{ id: string }>(
    await admin().call('live-ai-agents.create', {
      name: `Two texts ${tag()}`,
      instructions: { prompt: 'Answer questions about Acme.' },
      textActions: [
        { key, name: 'Booking link', message: `Book here: ${LINK}` },
        { key: 'price-list', name: 'Price list', message: 'Prices: https://acme.example/prices' },
      ],
    }),
    'making the agent',
  );
  ok(await admin().call('live-ai-agents.publish', { id: made.id }), 'publishing it');
  await onChannel(h, made.id, (await acmeMain(h)).id);
  const lee = await person(h, 'Lia');
  const mark = outbox(h);
  h.fakes.ai.script([{ tool: `text.${key}`, input: {} }, { tool: 'text.price-list', input: {} }, { tool: `text.${key}`, input: {} }, { text: 'Both sent.' }]);
  await smsIn(h, lee, 'Booking link and prices please.');
  await settled();
  const texts = textsTo(mark.sms, lee.phone);
  expect({ links: texts.filter((b) => b.includes(LINK)).length, prices: texts.filter((b) => b.includes('acme.example/prices')).length }).toEqual({ links: 1, prices: 1 });
}, 5 * 60_000);

it("regression: a text action's message names its action for staff (conversations.messages.ai-info)", async () => {
  const agent = await smsAgent();
  const lee = await person(h, 'Lex');
  h.fakes.ai.script([{ tool: `text.${agent.key}`, input: {} }, { text: 'Sent.' }]);
  const { conversationId } = await smsIn(h, lee, 'Booking link please.');
  await settled();
  const page = ok<{ messages: { id: string; body: string; direction: string }[] }>(await admin().call('conversations.messages.list', { conversationId, limit: 50 }), 'reading the conversation');
  const sent = page.messages.find((m) => m.direction === 'outbound' && m.body.includes(LINK));
  if (!sent) throw new Error('no booking link in the conversation');
  const info = ok<{ tools: string[] }>(await admin().call('conversations.messages.ai-info', { messageId: sent.id }), "reading the text's AI info");
  expect(info.tools).toEqual([`text.${agent.key}`]);
}, 5 * 60_000);
