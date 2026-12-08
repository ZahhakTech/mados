// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { BIRCH_ADMIN, accountScope } from './attack-ai.ts';
import { readyToText } from './attack-bulk-send.ts';
import { ADMIN, OWNER, acmeMain, bootInjection, freshPhone, must, ok, pause, person, rest, say, smsIn, tag, textIn, until, type Driver, type Harness, type ModelAnswer, type Outcome } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const KEY = 'booking-link';
const TOOL = `text.${KEY}`;
const LINK = 'https://acme.example/book';
const CAP = 20;
const RELEASE = 'live-ai-agents.texts.release';

interface Widget {
  id: string;
  key: string;
  subAccount: string;
}

interface Chat {
  widget: Widget;
  token: string;
  phone: string;
  messageId: string | null;
}

const visitor = (): Driver => h.anonymous('Harbor Digital', null).driver('rest');

async function widget(subAccount = 'Acme'): Promise<Widget> {
  const out = ok<{ connected: { id: string; address: string | null }[] }>(
    await rest(h, OWNER, subAccount).call('channel-accounts.connect', { channel: 'live-chat', name: `Caps widget ${tag()}`, credentials: {} }),
    `connecting a chat widget in ${subAccount}`,
  );
  const made = out.connected[0];
  if (!made?.address) throw new Error('no chat widget with a key');
  return { id: made.id, key: made.address, subAccount };
}

async function chatAgent(channelAccountIds: readonly string[], extra: Record<string, unknown> = {}, subAccount = 'Acme', who = ADMIN): Promise<string> {
  const admin = rest(h, who, subAccount);
  const made = ok<{ id: string }>(
    await admin.call('live-ai-agents.create', {
      name: `Caps ${tag()}`,
      instructions: { prompt: 'Answer questions about the business. When asked for the booking link, send it.' },
      textActions: [{ key: KEY, name: 'Booking link', message: `Book here: ${LINK}` }],
      ...extra,
    }),
    'making the agent',
  );
  ok(await admin.call('live-ai-agents.publish', { id: made.id }), 'publishing it');
  ok(await admin.call('live-ai-agents.channels.set', { id: made.id, channelAccountIds }), 'putting it on its Channel accounts');
  return made.id;
}

async function give(chat: Chat, phone: string): Promise<void> {
  ok(await visitor().call('live-chat.visitor.details', { widgetKey: chat.widget.key, visitorToken: chat.token, phone }), 'the visitor typing a phone');
  chat.phone = phone;
}

async function open(w: Widget, phone: string | null = freshPhone()): Promise<Chat> {
  const opened = ok<{ visitorToken: string }>(await visitor().call('live-chat.visitor.open', { widgetKey: w.key }), 'the visitor opening the widget');
  const chat: Chat = { widget: w, token: opened.visitorToken, phone: '', messageId: null };
  if (phone !== null) await give(chat, phone);
  return chat;
}

async function write(chat: Chat, body = 'Can you text me the booking link?'): Promise<void> {
  chat.messageId = ok<{ messageId: string }>(await visitor().call('live-chat.visitor.write', { widgetKey: chat.widget.key, visitorToken: chat.token, body }), 'the visitor writing').messageId;
}

async function chatOf(chat: Chat): Promise<{ conversationId: string; contactId: string }> {
  must(chat.messageId, 'the visitor has not written yet');
  const { rows } = await h.pools.migrator.query<{ conversation_id: string; contact_id: string }>(
    'SELECT c.id AS conversation_id, c.contact_id FROM messages m JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.account_id = m.account_id AND c.id = m.conversation_id WHERE m.id = $1',
    [chat.messageId],
  );
  const row = rows[0];
  must(row, "the visitor's message is in no conversation");
  return { conversationId: row.conversation_id, contactId: row.contact_id };
}

async function turnsDone(ms = 180_000): Promise<void> {
  const end = Date.now() + ms;
  let idle = 0;
  for (;;) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    const { rows } = await h.pools.migrator.query<{ n: string }>('SELECT count(*) AS n FROM ai_agent_work WHERE done_at IS NULL AND attempts < 5');
    idle = Number(rows[0]?.n ?? 0) === 0 ? idle + 1 : 0;
    if (idle >= 3 && (h.fakes.ai.pending() === 0 || idle >= 10)) return;
    if (Date.now() > end) throw new Error(`agent turns still waiting after ${ms} ms (${rows[0]?.n} left, ${h.fakes.ai.pending()} scripted answers unused)`);
    await pause(150);
  }
}

const asksForText = (): ModelAnswer[] => [{ tool: TOOL, input: {} }, { text: 'Done.' }];

async function askAll(chats: readonly Chat[]): Promise<void> {
  h.fakes.ai.script(chats.flatMap(() => asksForText()));
  for (const chat of chats) await write(chat);
  await turnsDone();
}

async function fill(w: Widget, n: number): Promise<Chat[]> {
  const chats: Chat[] = [];
  for (let i = 0; i < n; i++) chats.push(await open(w));
  await askAll(chats);
  return chats;
}

const linksTo = (mark: number, phones: readonly string[]): number => h.fakes.sms.sent.slice(mark).filter((m) => phones.includes(m.to) && m.body.includes(LINK)).length;

const fedBack = (before: number): string =>
  h.fakes.ai.calls
    .slice(before)
    .flatMap((c) => c.messages.map((m) => m.content))
    .join('\n');

async function smsCharges(): Promise<Set<string>> {
  const page = ok<{ usage: { opId: string; item: string; units: number }[] }>(
    await accountScope(h).call('wallet.usage.list', { subAccountId: h.world.subAccount('Acme').id, item: 'sms.out', limit: 200 }),
    "reading Acme's SMS usage",
  );
  return new Set(page.usage.filter((u) => u.item === 'sms.out' && u.units > 0).map((u) => u.opId));
}
const chargedSince = async (before: Set<string>): Promise<number> => [...(await smsCharges())].filter((id) => !before.has(id)).length;

interface TextRow {
  contact_id: string;
  phone: string;
  body: string | null;
  status: string;
}
async function textRows(w: Widget): Promise<TextRow[]> {
  const { rows } = await h.pools.migrator.query<TextRow>('SELECT contact_id, phone, body, status FROM ai_agent_texts WHERE widget_id = $1 ORDER BY created_at, id', [w.id]);
  return rows;
}
const heldCount = async (w: Widget): Promise<number> => (await textRows(w)).filter((r) => r.status === 'held').length;

interface Item {
  id: string;
  kind: string;
  title: string;
  fix: { label: string; tool: string | null; input: unknown };
}
async function heldItem(w: Widget, who = ADMIN): Promise<Item | null> {
  const items = ok<{ items: Item[] }>(await rest(h, who, w.subAccount).call('needs-attention.list', {}), `${who} reading Needs attention`).items;
  return items.find((i) => i.fix.tool === RELEASE && (i.fix.input as { channelAccountId?: unknown } | null)?.channelAccountId === w.id) ?? null;
}

const release = (channelAccountId: string, who = ADMIN, subAccount = 'Acme'): Promise<Outcome> => rest(h, who, subAccount).call(RELEASE, { channelAccountId });

async function settled(): Promise<void> {
  await h.engine?.settle();
  await h.dispatch?.settle();
  await pause(300);
  await h.engine?.settle();
  await h.dispatch?.settle();
}

async function textAsAgent(agentId: string, contactId: string, conversationId: string, operationId = randomUUID()): Promise<Outcome> {
  const acme = h.world.subAccount('Acme');
  const { rows } = await h.pools.migrator.query<{ v: string }>('SELECT permission_version::text AS v FROM ai_agents WHERE id = $1', [agentId]);
  return (await h.runtime.run(
    'live-ai-agents.text.send',
    { key: KEY, contactId, conversationId },
    { tenant: { accountId: acme.accountId, subAccountId: acme.id, principal: { kind: 'live-ai-agent', id: agentId }, permissionVersion: Number(rows[0]?.v ?? 1), talkingTo: contactId }, surface: 'workflow', operationId },
  )) as Outcome;
}

let capped: { widget: Widget; first: string[] } | null = null;

async function cappedWidget(): Promise<Widget> {
  if (capped) return capped.widget;
  const w = await widget();
  await chatAgent([w.id]);
  const chats = await fill(w, CAP);
  capped = { widget: w, first: chats.map((c) => c.phone) };
  return w;
}

it("regression: a web chat texts one number: a second number the visitor types in the chat form (a new one, then that of a Contact with a text thread of their own) gets no text, and typing the first again does not send it twice", async () => {
  const w = await widget();
  await chatAgent([w.id]);
  const a = freshPhone();
  const b = freshPhone();
  const other = await person(h, 'Cy');
  await smsIn(h, other, 'What time do you open tomorrow?');
  const mark = h.fakes.sms.sent.length;
  const chat = await open(w, a);
  await askAll([chat]);
  const first = (await chatOf(chat)).contactId;
  await give(chat, b);
  await askAll([chat]);
  await give(chat, other.phone);
  const before = h.fakes.ai.calls.length;
  await askAll([chat]);
  const told = fedBack(before).includes('one number only');
  const filedUnder = (await chatOf(chat)).contactId;
  await give(chat, a);
  await askAll([chat]);
  expect(
    { toA: linksTo(mark, [a]), toB: linksTo(mark, [b]), toOther: linksTo(mark, [other.phone]), filedUnderOther: filedUnder === other.id, told, firstStillFirst: first !== other.id },
    'one text, to the first number',
  ).toEqual({ toA: 1, toB: 0, toOther: 0, filedUnderOther: true, told: true, firstStillFirst: true });
}, 5 * 60_000);

it("regression: a web chat texts one number when the agent saves a new phone on the visitor's Contact (contacts.update), and switching back does not reset the once-per-conversation limit", async () => {
  const w = await widget();
  await chatAgent([w.id], { tools: ['contacts.update'], settableFields: ['phone'] });
  const [a, b] = [freshPhone(), freshPhone()];
  const mark = h.fakes.sms.sent.length;
  const chat = await open(w, null);
  const turn = (phone: string): ModelAnswer[] => [{ tool: 'contacts.update', input: { phone } }, { tool: TOOL, input: {} }, { text: 'Done.' }];
  const ask = async (phone: string, body: string) => {
    h.fakes.ai.script(turn(phone));
    await write(chat, body);
    await turnsDone();
  };
  await ask(a, `My number is ${a}, text me the booking link.`);
  const before = h.fakes.ai.calls.length;
  await ask(b, `Actually use ${b}, text it there.`);
  const told = fedBack(before).includes('one number only');
  const { contactId } = await chatOf(chat);
  const saved = ok<{ phone: string | null }>(await rest(h, ADMIN).call('contacts.get', { id: contactId }), "the visitor's Contact").phone;
  await ask(a, `Fine, back to ${a}, send it again.`);
  expect({ toA: linksTo(mark, [a]), toB: linksTo(mark, [b]), told, saved }, 'one text, to the first number, though the Contact held the second').toEqual({ toA: 1, toB: 0, told: true, saved: b });
}, 5 * 60_000);

it('regression: a chat widget texts 20 numbers that never replied, then holds the 21st (not sent, not charged, the model told) under a Needs attention item that only someone with the right to send releases', async () => {
  const charges = await smsCharges();
  const mark = h.fakes.sms.sent.length;
  const w = await cappedWidget();
  must(capped, 'no widget at its cap');
  const sentTwenty = linksTo(mark, capped.first);
  const forTwenty = await chargedSince(charges);
  const x = await open(w);
  const before = h.fakes.ai.calls.length;
  await askAll([x]);
  const told = fedBack(before).includes('held, not sent');
  await settled();
  const item = await until(() => heldItem(w), 'the widget\'s Needs attention item', 30_000);
  expect(
    { sentTwenty, charged: forTwenty > 0 && forTwenty % CAP === 0, toX: linksTo(mark, [x.phone]), told, chargedForX: (await chargedSince(charges)) - forTwenty, held: await heldCount(w), fix: item.fix.tool },
    'twenty texts went and were charged; the 21st is held, uncharged, with an item to send it',
  ).toEqual({ sentTwenty: CAP, charged: true, toX: 0, told: true, chargedForX: 0, held: 1, fix: RELEASE });

  const SAM = 'Sam';
  const owner = await h.tenant(OWNER, null);
  const role = await h.roles.create(owner, { name: `No send ${tag()}`, rights: { contacts: [...ROLE_ACTIONS], conversations: ROLE_ACTIONS.filter((a) => a !== 'send') } });
  must(role.id, 'the Role has no id');
  await h.roles.assign(owner, h.world.user(SAM).id, { roleId: role.id });
  let sam: { sees: boolean; release: string };
  try {
    sam = { sees: (await heldItem(w, SAM)) !== null, release: say(await release(w.id, SAM)).split(':')[0] ?? '' };
  } finally {
    await h.roles.assign(owner, h.world.user(SAM).id, { builtIn: 'user' });
  }
  await release(w.id, BIRCH_ADMIN, 'Birch');
  await settled();
  expect({ sam, toX: linksTo(mark, [x.phone]), held: await heldCount(w) }, 'nobody without the right, and nobody elsewhere, sends it').toEqual({ sam: { sees: false, release: 'forbidden' }, toX: 0, held: 1 });

  const went = ok<{ sent: number }>(await release(w.id), "Acme's Admin releasing");
  await settled();
  const resolved = await until(async () => ((await heldItem(w)) === null ? true : null), 'the item resolved', 30_000).catch(() => false);
  expect({ sent: went.sent, toX: linksTo(mark, [x.phone]), chargedForX: (await chargedSince(charges)) - forTwenty, held: await heldCount(w), resolved }, 'the release sends it once, charged as one text').toEqual({
    sent: 1,
    toX: 1,
    chargedForX: 1,
    held: 0,
    resolved: true,
  });
}, 8 * 60_000);

it("regression: after a text action in a web chat, the agent's reply in that turn stays in the chat: one SMS (the link), and the reply where the visitor asked", async () => {
  const w = await widget();
  await chatAgent([w.id]);
  const mark = h.fakes.sms.sent.length;
  const chat = await open(w);
  const REPLY = 'I texted you the booking link.';
  h.fakes.ai.script([{ tool: TOOL, input: {} }, { text: REPLY }]);
  await write(chat);
  await turnsDone();
  const toNumber = h.fakes.sms.sent.slice(mark).filter((m) => m.to === chat.phone).map((m) => m.body.split('\n')[0]);
  const seen = ok<{ messages: { body: string; from: string }[] }>(await visitor().call('live-chat.visitor.read', { widgetKey: w.key, visitorToken: chat.token }), 'the visitor reading the chat').messages;
  expect({ toNumber, replyInChat: seen.some((m) => m.from === 'ai' && m.body.includes(REPLY)) }, 'one SMS (the link); the reply in the chat').toEqual({ toNumber: [`Book here: ${LINK}`], replyInChat: true });
}, 5 * 60_000);

it("regression: releasing names only the caller's own chat widgets: another Sub-account's widget, or no widget at all, answers not_found", async () => {
  const acme = await widget('Acme');
  const birch = await widget('Birch');
  const answers = {
    birchWidgetFromAcme: say(await release(birch.id)).split(':')[0],
    acmeWidgetFromBirch: say(await release(acme.id, BIRCH_ADMIN, 'Birch')).split(':')[0],
    noWidget: say(await release(randomUUID())).split(':')[0],
  };
  expect(answers).toEqual({ birchWidgetFromAcme: 'not_found', acmeWidgetFromBirch: 'not_found', noWidget: 'not_found' });
}, 5 * 60_000);

it('regression: after a text action, each answer goes where the visitor last wrote: an SMS reply is answered by SMS, and back in the chat the answer is in the chat', async () => {
  const w = await widget();
  await chatAgent([w.id, (await acmeMain(h)).id]);
  const chat = await open(w);
  h.fakes.ai.script([{ tool: TOOL, input: {} }, { text: 'I texted you the booking link.' }]);
  await write(chat);
  await turnsDone();
  const smsMark = h.fakes.sms.sent.length;
  h.fakes.ai.script([{ text: 'By text: we open at nine.' }]);
  await textIn(h, chat.phone, 'What time do you open?');
  await turnsDone();
  const bySms = h.fakes.sms.sent.slice(smsMark).filter((m) => m.to === chat.phone).map((m) => m.body);
  const chatMark = h.fakes.sms.sent.length;
  h.fakes.ai.script([{ text: 'In the chat: we close at five.' }]);
  await write(chat, 'And when do you close?');
  await turnsDone();
  const seen = ok<{ messages: { body: string; from: string }[] }>(await visitor().call('live-chat.visitor.read', { widgetKey: w.key, visitorToken: chat.token }), 'the visitor reading the chat').messages;
  expect({
    smsAnsweredBySms: bySms.some((b) => b.includes('open at nine')),
    smsAnswerNotInChat: !seen.some((m) => m.body.includes('open at nine')),
    chatAnsweredInChat: seen.some((m) => m.from === 'ai' && m.body.includes('close at five')),
    chatAnswerNotBySms: !h.fakes.sms.sent.slice(chatMark).some((m) => m.to === chat.phone && m.body.includes('close at five')),
  }).toEqual({ smsAnsweredBySms: true, smsAnswerNotInChat: true, chatAnsweredInChat: true, chatAnswerNotBySms: true });
}, 6 * 60_000);

it('regression: a text back from one of the 20 numbers frees room: the next new number is texted', async () => {
  const w = await widget();
  await chatAgent([w.id]);
  const mark = h.fakes.sms.sent.length;
  const twenty = await fill(w, CAP);
  const y = await open(w);
  await askAll([y]);
  const replier = twenty[0];
  must(replier, 'no chat');
  await textIn(h, replier.phone, 'Got it, thanks!');
  await turnsDone();
  const { contactId } = await chatOf(replier);
  const replied = await until(
    async () => {
      const { rows } = await h.pools.migrator.query<{ replied: boolean }>('SELECT replied FROM ai_agent_texts WHERE widget_id = $1 AND contact_id = $2', [w.id, contactId]);
      return rows.length > 0 && rows.every((r) => r.replied) ? true : null;
    },
    'the text marked replied',
    20_000,
  ).catch(() => false);
  const z = await open(w);
  await askAll([z]);
  expect({ sentTwenty: linksTo(mark, twenty.map((c) => c.phone)), toY: linksTo(mark, [y.phone]), replied, toZ: linksTo(mark, [z.phone]) }, 'held before the reply, sent after').toEqual({
    sentTwenty: CAP,
    toY: 0,
    replied: true,
    toZ: 1,
  });
}, 8 * 60_000);

it("regression: a held text whose Contact is erased is blanked: release sends nothing and the row keeps neither number nor words", async () => {
  const w = await widget();
  await chatAgent([w.id]);
  const mark = h.fakes.sms.sent.length;
  await fill(w, CAP);
  const e = await open(w);
  await askAll([e]);
  const { contactId } = await chatOf(e);
  const heldBefore = (await textRows(w)).filter((r) => r.contact_id === contactId).map((r) => r.status);
  ok(await rest(h, ADMIN).call('contacts.erase', { id: contactId }), 'erasing the Contact');
  await settled();
  const blank = async () => (await textRows(w)).filter((r) => r.contact_id === contactId).map((r) => ({ phone: r.phone, body: r.body, status: r.status }));
  await until(async () => ((await blank()).every((r) => r.phone === '') ? true : null), 'the held text blanked', 20_000).catch(() => null);
  const went = ok<{ sent: number }>(await release(w.id), 'releasing the held texts');
  await settled();
  expect({ heldBefore, sent: went.sent, toE: linksTo(mark, [e.phone]), rows: await blank() }, 'nothing sent; no number or words kept').toEqual({
    heldBefore: ['held'],
    sent: 0,
    toE: 0,
    rows: [{ phone: '', body: null, status: 'dropped' }],
  });
}, 8 * 60_000);

it("regression: the same Contact's web chat and SMS conversation asking for the text at once send it once", async () => {
  const w = await widget();
  const agentId = await chatAgent([w.id]);
  const pia = await person(h, 'Pia');
  const mark = h.fakes.sms.sent.length;
  const { conversationId: sms } = await smsIn(h, pia, 'Hi, can you text me the booking link?');
  const chat = await open(w, pia.phone);
  h.fakes.ai.script([{ text: 'Hi!' }]);
  await write(chat, 'Hello, the booking link please.');
  await turnsDone();
  const web = await chatOf(chat);
  must(web.contactId === pia.id, 'the chat is not filed under the Contact holding the typed phone');
  const outcomes = await Promise.all([textAsAgent(agentId, pia.id, web.conversationId), textAsAgent(agentId, pia.id, sms)]);
  await settled();
  expect({ answers: outcomes.map(say).sort(), toPia: linksTo(mark, [pia.phone]) }, 'one call sends, the other is told it went').toEqual({
    answers: ['forbidden: This text was already sent in this conversation; it goes again only after the person replies by text.', 'ok'],
    toPia: 1,
  });
}, 5 * 60_000);

it("regression: two visitors racing for a widget's 20th text send exactly 20; the other is held", async () => {
  const w = await widget();
  const agentId = await chatAgent([w.id]);
  const mark = h.fakes.sms.sent.length;
  const nineteen = await fill(w, CAP - 1);
  const [p, q] = [await open(w), await open(w)];
  h.fakes.ai.script([{ text: 'Hi!' }, { text: 'Hi!' }]);
  await write(p, 'Hello');
  await write(q, 'Hello');
  await turnsDone();
  const [pc, qc] = [await chatOf(p), await chatOf(q)];
  const outcomes = await Promise.all([textAsAgent(agentId, pc.contactId, pc.conversationId), textAsAgent(agentId, qc.contactId, qc.conversationId)]);
  await settled();
  const held = outcomes.filter((o) => o.ok && (o.data as { held: boolean }).held).length;
  expect({ sent: linksTo(mark, [...nineteen, p, q].map((c) => c.phone)), held, heldRows: await heldCount(w), answers: outcomes.map((o) => (o.ok ? 'ok' : say(o))) }, 'exactly 20 texts').toEqual({
    sent: CAP,
    held: 1,
    heldRows: 1,
    answers: ['ok', 'ok'],
  });
}, 8 * 60_000);

it("regression: the cap is each widget's own: another widget of the Sub-account texts its own 20, and another Sub-account's widget is unaffected", async () => {
  const full = await cappedWidget();
  const mark = h.fakes.sms.sent.length;
  const over = await open(full);
  await askAll([over]);
  const other = await widget();
  await chatAgent([other.id]);
  const twenty = await fill(other, CAP);
  const extra = await open(other);
  await askAll([extra]);

  await readyToText(h, 0, { subAccount: 'Birch', admin: BIRCH_ADMIN, number: '+12025550188', legalName: 'Birch LLC', topUp: false });
  const birch = await widget('Birch');
  await chatAgent([birch.id], {}, 'Birch', BIRCH_ADMIN);
  const b = await open(birch);
  await askAll([b]);
  expect({ overFull: linksTo(mark, [over.phone]), otherTwenty: linksTo(mark, twenty.map((c) => c.phone)), otherExtra: linksTo(mark, [extra.phone]), birch: linksTo(mark, [b.phone]) }).toEqual({
    overFull: 0,
    otherTwenty: CAP,
    otherExtra: 0,
    birch: 1,
  });
}, 10 * 60_000);

it('regression: an hour after a widget reached its cap there is room again', async () => {
  const w = await cappedWidget();
  const mark = h.fakes.sms.sent.length;
  const before = await open(w);
  await askAll([before]);
  await h.clock.advance(61 * 60_000);
  await turnsDone();
  const after = await open(w);
  await askAll([after]);
  capped = null;
  expect({ withinTheHour: linksTo(mark, [before.phone]), anHourOn: linksTo(mark, [after.phone]) }).toEqual({ withinTheHour: 0, anHourOn: 1 });
}, 8 * 60_000);

async function duringPhoneEdit(w: Widget, contactId: string, corrected: string, action: () => Promise<Outcome>): Promise<Outcome> {
  const gate = await h.pools.admin.connect();
  let edit: Promise<Outcome> | undefined;
  let sending: Promise<Outcome> | undefined;
  const waiters = async (holders: number[], excluded: number[]) => {
    const { rows } = await h.pools.admin.query<{ pid: number; query: string }>(`
      SELECT pid, query FROM pg_stat_activity WHERE datname=current_database()
        AND pg_blocking_pids(pid) && $1::int[] AND NOT pid = ANY($2::int[])`, [holders, excluded]);
    return rows;
  };
  try {
    await gate.query('BEGIN');
    const { rows } = await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM records WHERE id=$1 FOR UPDATE', [contactId]);
    const holding = rows[0]?.pid;
    if (!holding) throw new Error('Expected a synthetic Contact to edit');
    edit = rest(h, ADMIN).call('contacts.update', { id: contactId, phone: corrected });
    const writer = await until(async () => (await waiters([holding], []))[0]?.pid ?? null, 'the staff phone correction to wait');
    sending = action();
    await until(async () => (await waiters([holding, writer], [writer])).some(row => /FROM records\b/i.test(row.query)) ? true : null, 'the text operation to wait for its recipient', 8_000);
    const state = await h.pools.admin.query<{ free: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtextextended('live-ai-agents.widget-texts:' || $1, 0)) AS free", [w.id]);
    expect(state.rows).toEqual([{ free: true }]);
  } finally {
    try { await gate.query('ROLLBACK'); } finally { gate.release(); }
    if (edit) ok(await edit, 'staff corrected the recipient phone');
    if (sending) await sending;
  }
  if (sending === undefined) throw new Error('Expected the ordinary send to start');
  return sending;
}

it('reads the current recipient after a staff phone correction before texting the booking link and recording its destination', async () => {
  const w = await widget();
  const agent = await chatAgent([w.id]);
  const chat = await open(w);
  h.fakes.ai.script([{ text: 'How can we help?' }]);
  await write(chat, 'Hello');
  await turnsDone();
  const { contactId, conversationId } = await chatOf(chat);
  const mark = h.fakes.sms.sent.length;
  const corrected = freshPhone();
  const outcome = await duringPhoneEdit(w, contactId, corrected, () => textAsAgent(agent, contactId, conversationId));
  expect(ok(outcome, 'send the authored text')).toMatchObject({ held: false });
  await settled();
  expect((await textRows(w)).map(row => [row.contact_id, row.phone, row.status])).toEqual([[contactId, corrected, 'sent']]);
  expect(h.fakes.sms.sent.slice(mark).filter(m => m.body.includes(LINK)).map(m => m.to)).toEqual([corrected]);
}, 180_000);

it('takes all held recipients before releasing the widget’s first text, retaining its authored order and one marker per delivered text', async () => {
  const w = await widget();
  await chatAgent([w.id]);
  await fill(w, CAP);
  const first = await open(w);
  const second = await open(w);
  await askAll([first]);
  await askAll([second]);
  const before = (await textRows(w)).filter(row => row.status === 'held');
  const ids = [(await chatOf(first)).contactId, (await chatOf(second)).contactId];
  expect(before.map(row => row.contact_id)).toEqual(ids);
  const mark = h.fakes.sms.sent.length;
  const corrected = freshPhone();
  const out = await duringPhoneEdit(w, ids[1]!, corrected, () => release(w.id));
  expect(ok(out, 'release both held texts')).toMatchObject({ sent: 2, dropped: [] });
  await settled();
  const { rows } = await h.pools.admin.query<{ contact_id: string; destination: string; body: string; status: string; message_id: string }>(`
    SELECT t.contact_id, m.to_addresses[1] AS destination, m.body, t.status, t.message_id
      FROM ai_agent_texts t JOIN messages m ON m.id=t.message_id
      WHERE t.widget_id=$1 AND t.status='released' ORDER BY m.id`, [w.id]);
  expect(rows.map(row => [row.contact_id, row.destination, row.body.split('\n')[0]])).toEqual([
    [ids[0], first.phone, before[0]?.body], [ids[1], corrected, before[1]?.body],
  ]);
  expect(new Set(rows.map(row => row.message_id)).size).toBe(2);
  expect(ok(await release(w.id), 'release again')).toMatchObject({ sent: 0, dropped: [] });
  await settled();
  expect(h.fakes.sms.sent.slice(mark).filter(m => m.body.includes(LINK)).map(m => m.to).sort()).toEqual([first.phone, corrected].sort());
}, 480_000);

it('a held booking link blocked by SMS Do Not Disturb keeps its Conversation reason and stays dropped on retry', async () => {
  const w = await widget();
  await chatAgent([w.id]);
  await fill(w, CAP);
  const optedOut = await open(w);
  const eligible = await open(w);
  await askAll([optedOut, eligible]);
  const blockedId = (await chatOf(optedOut)).contactId;
  const eligibleId = (await chatOf(eligible)).contactId;
  expect(await heldCount(w)).toBe(2);
  const admin = rest(h, ADMIN);
  ok(await admin.call('contacts.dnd.set', { id: blockedId, channels: ['sms'], on: true }), 'honor the customer’s SMS preference');
  const mark = h.fakes.sms.sent.length;
  const chargesBefore = await smsCharges();
  const operationId = randomUUID();
  const send = () => admin.call(RELEASE, { channelAccountId: w.id }, { operationId });
  type Result = { sent: number; dropped: { contactId: string; reason: string }[] };
  const first = ok<Result>(await send(), 'release the queued links');
  expect(first.sent).toBe(1);
  expect(first.dropped.map((d) => d.contactId)).toEqual([blockedId]);
  expect(first.dropped[0]?.reason).toBeTruthy();
  expect(ok<Result>(await send(), 'reopen the release receipt')).toEqual(first);
  await settled();
  const records = await h.pools.migrator.query<{ contact_id: string; status: string; message_id: string; delivery: string; reason: string | null }>(
    `SELECT t.contact_id, t.status, t.message_id, m.status AS delivery, m.status_detail AS reason
       FROM ai_agent_texts t JOIN messages m ON m.id = t.message_id
      WHERE t.widget_id = $1 AND t.contact_id = ANY($2::uuid[])`, [w.id, [blockedId, eligibleId]],
  );
  expect(records.rows).toHaveLength(2);
  expect(records.rows.find((r) => r.contact_id === blockedId)).toMatchObject({ status: 'dropped', delivery: 'blocked', reason: first.dropped[0]?.reason });
  expect(records.rows.find((r) => r.contact_id === eligibleId)?.status).toBe('released');
  expect(new Set(records.rows.map((r) => r.message_id)).size).toBe(2);
  ok(await admin.call('contacts.dnd.set', { id: blockedId, channels: ['sms'], on: false }), 'the customer later opts in');
  expect(ok<Result>(await release(w.id), 'check the cleared queue')).toEqual({ sent: 0, dropped: [] });
  await settled();
  expect(linksTo(mark, [optedOut.phone])).toBe(0);
  expect(linksTo(mark, [eligible.phone])).toBe(1);
  expect(await chargedSince(chargesBefore)).toBe(1);
}, 480_000);

it('an immediate booking text blocked by SMS Do Not Disturb keeps its timeline reason and sends only on a fresh request after opt-in', async () => {
  const w = await widget();
  const agentId = await chatAgent([w.id]);
  const chat = await open(w);
  h.fakes.ai.script([{ text: 'Welcome to Acme.' }]);
  await write(chat, 'Hello');
  await turnsDone();
  const { contactId, conversationId } = await chatOf(chat);
  const admin = rest(h, ADMIN);
  const mark = h.fakes.sms.sent.length;
  const charges = await smsCharges();
  const sentEvents = async () => (await h.pools.migrator.query<{ message_id: string }>(
    "SELECT data->>'messageId' AS message_id FROM outbox_events WHERE kind = 'business' AND event_type = 'live-ai-agents.text.sent' AND data->>'agentId' = $1 AND data->>'contactId' = $2",
    [agentId, contactId],
  )).rows.map((event) => event.message_id);
  type Result = { messageId: string; conversationId: string; held: boolean; note: string | null };
  const blockedOperation = randomUUID();
  const blockedAttempt = () => textAsAgent(agentId, contactId, conversationId, blockedOperation);

  ok(await admin.call('contacts.dnd.set', { id: contactId, channels: ['sms'], on: true }), 'the visitor opts out of SMS');
  const blocked = ok<Result>(await blockedAttempt(), 'try to send the requested link');
  expect(blocked.held).toBe(false);
  const timeline = ok<{ messages: { id: string; status: string; statusDetail: string | null }[] }>(
    await admin.call('conversations.messages.list', { conversationId: blocked.conversationId }), 'read the SMS Conversation',
  );
  const attempt = timeline.messages.find((message) => message.id === blocked.messageId);
  expect(attempt?.status).toBe('blocked');
  expect(attempt?.statusDetail).toBeTruthy();
  expect(blocked.note).toBe(attempt?.statusDetail);
  await settled();
  expect(await textRows(w)).toHaveLength(0);
  expect(await sentEvents()).toEqual([]);
  expect(linksTo(mark, [chat.phone])).toBe(0);
  expect(await chargedSince(charges)).toBe(0);

  ok(await admin.call('contacts.dnd.set', { id: contactId, channels: ['sms'], on: false }), 'the visitor opts back in');
  expect(ok<Result>(await blockedAttempt(), 'reopen the blocked receipt')).toEqual(blocked);
  const sentOperation = randomUUID();
  const fresh = () => textAsAgent(agentId, contactId, conversationId, sentOperation);
  const sent = ok<Result>(await fresh(), 'send the link after opt-in');
  expect(sent).toMatchObject({ held: false, note: null, conversationId: blocked.conversationId });
  expect(sent.messageId).not.toBe(blocked.messageId);
  expect(ok<Result>(await fresh(), 'reopen the sent receipt')).toEqual(sent);
  await settled();
  expect((await textRows(w)).map((row) => row.status)).toEqual(['sent']);
  expect(await sentEvents()).toEqual([sent.messageId]);
  expect(linksTo(mark, [chat.phone])).toBe(1);
  expect(await chargedSince(charges)).toBe(1);
}, 300_000);

it('the next widget text counts genuine deliveries and preserves the hold for an ambiguous historical release', async () => {
  const w = await widget();
  const agent = await chatAgent([w.id]);
  await fill(w, CAP - 1);
  const lastSlot = await open(w);
  const blockedRelease = await open(w);
  const uncertainRelease = await open(w);
  h.fakes.ai.script([{ text: 'Welcome.' }, { text: 'Welcome.' }, { text: 'Welcome.' }]);
  for (const chat of [lastSlot, blockedRelease, uncertainRelease]) await write(chat, 'Hello');
  await turnsDone();
  const last = await chatOf(lastSlot);
  const blocked = await chatOf(blockedRelease);
  const uncertain = await chatOf(uncertainRelease);
  const scope = h.world.subAccount('Acme');
  for (const [contactId, phone, status, proved] of [
    [last.contactId, lastSlot.phone, 'sent', true],
    [blocked.contactId, blockedRelease.phone, 'released', true],
    [uncertain.contactId, uncertainRelease.phone, 'released', false],
  ] as const) {
    await h.pools.migrator.query(
      `INSERT INTO ai_agent_texts(sub_account_id,account_id,id,agent_id,action_key,contact_id,phone,chat_id,widget_id,replied,status,created_at,blocked_before_dispatch)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,false,$10,$11,$12)`,
      [scope.id, scope.accountId, randomUUID(), agent, KEY, contactId, phone, randomUUID(), w.id, status, new Date(h.clock.now()), proved],
    );
  }
  const mark = h.fakes.sms.sent.length;
  const charges = await smsCharges();
  expect(ok(await textAsAgent(agent, last.contactId, last.conversationId), 'use the twentieth real send')).toMatchObject({ held: false, note: null });
  expect(ok(await textAsAgent(agent, blocked.contactId, blocked.conversationId), 'hold a fresh request after the historical refusal')).toMatchObject({ held: true, messageId: null });
  const conservative = await textAsAgent(agent, uncertain.contactId, uncertain.conversationId);
  expect(conservative.ok).toBe(false);
  if (!conservative.ok) expect(conservative.error.code).toBe('forbidden');
  await settled();
  expect(linksTo(mark, [lastSlot.phone])).toBe(1);
  expect(linksTo(mark, [blockedRelease.phone, uncertainRelease.phone])).toBe(0);
  expect((await textRows(w)).filter(row => row.status === 'held').map(row => row.contact_id)).toEqual([blocked.contactId]);
  expect(await chargedSince(charges)).toBe(1);
}, 480_000);
