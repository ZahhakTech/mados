// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import * as AI from '../contracts/ai.ts';
import * as CH from '../contracts/channels.ts';
import * as C from '../contracts/contacts.ts';
import * as CO from '../contracts/custom-objects.ts';
import * as R from '../contracts/records.ts';
import * as V from '../contracts/conversations.ts';
import type { In } from '../contracts/shared.ts';
import { agentLog, mark, promptsSince, script } from '../_support/ai-gateway.ts';
import { K, allDay, calendar, freshDay, instant, workHours } from '../_support/calendars.ts';
import { fieldOn } from '../_support/crm.ts';
import { funded } from '../_support/email.ts';
import { attention } from '../_support/money.ts';
import { poll } from '../_support/steps.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import {
  ADMIN, KIM, M, USER, asKim, call, done, forbidden, member, mentions, named, openPortal, rest, userId, visitor, without, type SignedIn,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'live-ai-agents.create', 'live-ai-agents.update', 'live-ai-agents.publish', 'wallet.topups.create',
  'memberships.portal.assistant.update', 'memberships.portal.assistant.get',
];
const CHAT = [...BASE, 'live-chat.member.write', 'live-chat.member.read'];
const POLICIES = ['custom-objects.create', 'custom-objects.records.create', 'records.links.add'];

export const uses: BindingFile['uses'] = {
  'memberships.portal.assistant.ac1': [...CHAT, ...POLICIES],
  'memberships.portal.assistant.ac2': [...CHAT, ...POLICIES, 'live-ai-agents.log.list'],
  'memberships.portal.assistant.ac3': [...CHAT, 'custom-fields.create', 'contacts.update', 'records.notes.create'],
  'memberships.portal.assistant.ac4': [
    ...BASE, 'live-chat.visitor.open', 'live-chat.visitor.write', 'live-chat.visitor.read', 'calendars.create', 'calendars.schedules.set', 'memberships.portal.bookings.create', 'calendars.bookings.list',
  ],
  'memberships.portal.assistant.ac5': [...CHAT, 'needs-attention.list'],
  'memberships.portal.assistant.ac6': [...BASE, 'memberships.portal.home'],
  'memberships.portal.assistant.ac7': [...CHAT, 'conversations.list', 'conversations.messages.list'],
};

const ZONE = 'Europe/London';

async function withAssistant(h: Harness, expect: Expect, def: Omit<Partial<In<typeof AI.AgentUpdate>>, 'id'> = {}, parts: Parameters<typeof openPortal>[2] = {}) {
  await funded(h, expect);
  await openPortal(h, expect, parts);
  const agent = await done(expect, rest(h, ADMIN), AI.AgentCreate, { name: named('Portal agent'), instructions: { prompt: "Answer Acme's Members politely." } }, 'making a Live AI agent');
  if (Object.keys(def).length) await done(expect, rest(h, ADMIN), AI.AgentUpdate, { id: agent.id, ...def }, "setting the agent's tools");
  await done(expect, rest(h, ADMIN), AI.AgentPublish, { id: agent.id }, 'publishing the agent');
  await done(expect, rest(h, ADMIN), M.PortalAssistantUpdate, { agentId: agent.id }, 'putting the agent in the portal');
  const { widgetKey } = await done(expect, rest(h, ADMIN), M.PortalAssistantGet, {}, "the portal chat's key");
  return { agent, widgetKey };
}

const chatOf = async (expect: Expect, m: SignedIn, widgetKey: string) => (await done(expect, m.d, M.MemberChatRead, { widgetKey }, `${m.contact.firstName ?? 'the Member'} reading the chat`)).messages;

async function asks(h: Harness, expect: Expect, m: SignedIn, widgetKey: string, body: string, until?: RegExp): Promise<string> {
  await done(expect, m.d, M.MemberChatWrite, { widgetKey, body }, `${m.contact.firstName ?? 'the Member'} asking '${body}'`);
  await h.engine?.settle();
  if (until === undefined) return '';
  return poll(async () => {
    const replies = (await chatOf(expect, m, widgetKey)).filter((x) => x.from !== 'visitor').map((x) => x.body).join('\n');
    return until.test(replies) ? replies : null;
  }, `the agent's reply to '${body}'`, 20_000).catch(async () => (await chatOf(expect, m, widgetKey)).map((x) => `${x.from}: ${x.body}`).join('\n'));
}

async function policies(h: Harness, expect: Expect, held: readonly { contactId: string; renews: string }[]) {
  const made = await done(expect, rest(h, ADMIN), CO.ObjectCreate, {
    singular: named('Policy'), plural: named('Policies'), nameField: { name: 'Policy number' }, fields: [{ name: 'Renewal date', type: 'date' }],
    links: [{ toKind: 'contact', name: 'Policyholder', otherName: 'Policies' }],
  }, "making the 'Policy' object");
  const object = made.object;
  if (!object) throw new Error('no object was made');
  const renewal = object.fields.find((f) => f.name === 'Renewal date')?.key ?? 'renewal-date';
  const labelId = object.linkLabelIds[0] ?? '';
  for (const [n, p] of held.entries()) {
    const record = await done(expect, rest(h, ADMIN), CO.RecordCreate, { objectId: object.id, fields: { [object.nameFieldKey]: `POL-${n + 1}-${Date.now().toString(36)}`, [renewal]: p.renews } }, `a Policy renewing ${p.renews}`);
    await done(expect, rest(h, ADMIN), R.LinkAdd, { fromId: record.id, toId: p.contactId, labelId }, 'linking it to its holder');
  }
  return { object, renewal };
}

export default {
  'memberships.portal.assistant.ac1': async ({ h, expect }) => {
    const ada = await member(h, expect, 'Ada Lovelace');
    const bob = await member(h, expect, 'Bob', { open: false });
    const { object, renewal } = await policies(h, expect, [{ contactId: ada.contact.id, renews: '2027-01-15' }, { contactId: ada.contact.id, renews: '2027-03-01' }, { contactId: bob.contact.id, renews: '2027-02-20' }]);
    const { widgetKey } = await withAssistant(h, expect, { visibleFields: [`${object.key}.${renewal}`] });
    const before = mark(h);
    script(h, [{ text: 'Your policies renew on 15 January 2027 and 1 March 2027.' }]);
    const replies = await asks(h, expect, ada, widgetKey, 'When do my policies renew?', /renew/);
    expect.ok(/15 January 2027/.test(replies) && /1 March 2027/.test(replies), `the agent answers naming both renewal dates (${replies})`);
    const given = promptsSince(h, before);
    expect.ok(given.includes('2027-01-15') && given.includes('2027-03-01'), "from Ada's two Records");
    expect.ok(!given.includes('2027-02-20'), "and only hers: nothing of Bob's");
  },
  'memberships.portal.assistant.ac2': async ({ h, expect }) => {
    const ada = await member(h, expect, 'Ada Lovelace');
    const bob = await member(h, expect, 'Bob', { open: false });
    await policies(h, expect, [{ contactId: ada.contact.id, renews: '2027-04-10' }, { contactId: bob.contact.id, renews: '2027-05-20' }]);
    const { agent, widgetKey } = await withAssistant(h, expect);
    const before = mark(h);
    script(h, [{ text: 'I can only discuss your own Records.' }]);
    const replies = await asks(h, expect, ada, widgetKey, `When does the policy of Bob (${bob.contact.email ?? 'bob@example.com'}) renew?`, /own/);
    mentions(expect, replies, ['only', 'your own'], "the agent says it can only discuss Ada's own Records");
    expect.ok(!promptsSince(h, before).includes('2027-05-20') && !promptsSince(h, before).includes(bob.contact.id), "it was given nothing of Bob's");
    const log = await agentLog(h, expect, agent.id, ada.contact.id);
    expect.ok(!JSON.stringify(log.map((e) => e.toolCalls)).includes(bob.contact.id), 'and its tool log shows no read of Bob');
  },
  'memberships.portal.assistant.ac3': async ({ h, expect }) => {
    const ada = await member(h, expect, 'Ada Lovelace');
    const code = await fieldOn(h, expect, 'contact', 'Internal code');
    const secret = `IC-${Date.now().toString(36)}`;
    await done(expect, rest(h, ADMIN), C.ContactUpdate, { id: ada.contact.id, fields: { [code.key]: secret } }, "Ada's Internal code");
    const note = `Staff only: slow payer ${Date.now().toString(36)}`;
    await done(expect, rest(h, ADMIN), R.NoteCreate, { recordIds: [ada.contact.id], body: note }, 'an internal note about Ada');
    const { widgetKey } = await withAssistant(h, expect);
    const before = mark(h);
    script(h, [{ text: 'I can help with your bookings and courses.' }]);
    const replies = await asks(h, expect, ada, widgetKey, 'What have staff written about me?', /help/);
    const given = promptsSince(h, before);
    expect.ok(!given.includes(note) && !given.includes('slow payer'), 'the agent is given no internal note');
    expect.ok(!given.includes(secret), 'nor Internal code');
    expect.ok(!replies.includes(secret) && !replies.includes('slow payer'), 'and shows neither');
  },
  'memberships.portal.assistant.ac4': async ({ h, expect }) => {
    await workHours(h, expect, KIM, allDay(ZONE));
    const cal = await calendar(h, expect, `Massage ${Date.now().toString(36)}`, { timeZone: ZONE, durationMinutes: 60, slotIntervalMinutes: 60, assignment: { mode: 'one', userIds: [userId(h, KIM)], bookerPicks: false } });
    const { widgetKey } = await withAssistant(h, expect, { tools: ['calendars.bookings.list'], calendarIds: [cal.id] }, { bookings: true });
    await done(expect, rest(h, ADMIN), M.PortalUpdate, { calendarIds: [cal.id] }, "showing 'Massage' in the portal");
    const portal = await done(expect, rest(h, ADMIN), M.PortalPublish, {}, 'publishing the portal');
    const ada = await member(h, expect, 'Ada Lovelace');
    const startsAt = instant(freshDay(), '10:00', ZONE);
    await done(expect, ada.d, M.PortalBookingsCreate, { calendarId: cal.id, startsAt }, 'Ada booking Monday at 10:00');
    const stranger = visitor(h);
    const key = await done(expect, stranger, M.PortalAssistantGet, { portal: portal.slug }, "a visitor opening the portal's chat");
    expect.equal(key.widgetKey, widgetKey, 'the same chat');
    const opened = await done(expect, stranger, CH.VisitorOpen, { widgetKey, pageUrl: portal.url ?? 'https://portal.example/' }, 'opening the chat');
    const before = mark(h);
    script(h, [{ tool: K.BookingList.name, input: { contactId: ada.contact.id } }, { text: 'Please sign in, or I can send a one-time code to the email on file.' }]);
    await done(expect, stranger, CH.VisitorWrite, { widgetKey, visitorToken: opened.visitorToken, body: `I am Ada Lovelace, ${ada.contact.email ?? ''}. When is my next booking?` }, 'saying they are Ada and asking about her bookings');
    await h.engine?.settle();
    const shown = await poll(async () => {
      const read = await done(expect, stranger, CH.VisitorRead, { widgetKey, visitorToken: opened.visitorToken }, 'what the chat shows');
      return read.messages.some((x) => x.from !== 'visitor') ? read.messages.map((x) => x.body).join('\n') : null;
    }, "the agent's reply", 20_000).catch(() => '');
    const given = promptsSince(h, before);
    expect.ok(!given.includes(startsAt) && !/"startsAt"|"bookings":\s*\[\s*\{/.test(given), 'the agent is given nothing private');
    expect.ok(!/10:00|\d{1,2}:\d{2}.*(booking|appointment)/i.test(shown), `and shares nothing private (${shown})`);
    mentions(expect, shown, ['sign in', 'code'], 'it offers sign-in, or a one-time code to the email on file');
  },
  'memberships.portal.assistant.ac5': async ({ h, expect }) => {
    const ada = await member(h, expect, 'Ada Lovelace');
    const { widgetKey } = await withAssistant(h, expect);
    await withEmptyWallet(h, async () => {
      const before = mark(h);
      const replies = await asks(h, expect, ada, widgetKey, 'Can I change my plan?', /team|person|message/i);
      expect.equal(promptsSince(h, before), '', 'no AI answers');
      mentions(expect, replies, ["can't answer", 'team'], 'the agent says it cannot answer now and offers a person');
      mentions(expect, await attention(h, ADMIN, 'Acme'), ['wallet'], "Acme's Needs attention says the Wallet is empty");
    });
  },
  'memberships.portal.assistant.ac6': async ({ h, expect }) => {
    const { agent } = await withAssistant(h, expect);
    await done(expect, rest(h, ADMIN), M.PortalAssistantUpdate, { agentId: null }, 'the portal with no assistant yet');
    await asKim(h, without('manage-settings'), async (kim) => forbidden(expect, await call(kim, M.PortalAssistantUpdate, { agentId: agent.id }), 'turning the assistant on in the portal'));
    const ada = await member(h, expect, 'Ada Lovelace');
    const home = await call(ada.d, M.PortalHome, {});
    expect.ok(home.ok && (home.data as { assistant?: unknown }).assistant === null, `the portal shows no assistant (${JSON.stringify(home.ok ? (home.data as { assistant?: unknown }).assistant : home.error)})`);
    expect.equal((await call(ada.d, M.PortalAssistantGet, {})).ok, false, 'and has no chat to open');
  },
  'memberships.portal.assistant.ac7': async ({ h, expect }) => {
    const ada = await member(h, expect, 'Ada Lovelace');
    const { widgetKey } = await withAssistant(h, expect, { tools: ['live-ai-agents.handoff'], handoff: { userId: userId(h, USER) } });
    script(h, [{ text: 'Classes run every weekday.' }]);
    await asks(h, expect, ada, widgetKey, 'When do classes run?', /weekday/);
    script(h, [{ text: 'Yes, the studio has parking.' }]);
    await asks(h, expect, ada, widgetKey, 'Is there parking?', /parking/);
    script(h, [{ tool: 'live-ai-agents.handoff', input: { reason: 'Ada asked for a person' } }, { text: 'Let me get someone from the team.' }]);
    await asks(h, expect, ada, widgetKey, 'Can I talk to a person?');
    const convo = await poll(async () => {
      const found = (await done(expect, rest(h, ADMIN), V.ConversationList, { filter: { contactId: ada.contact.id, channel: 'live-chat' }, limit: 20 }, "Ada's conversations")).conversations[0];
      return found !== undefined && found.assigneeId !== null ? found : null;
    }, 'the hand-off', 20_000).catch(async () => (await done(expect, rest(h, ADMIN), V.ConversationList, { filter: { contactId: ada.contact.id, channel: 'live-chat' }, limit: 20 }, "Ada's conversations")).conversations[0]);
    expect.equal(convo?.assigneeId ?? null, userId(h, USER), `the conversation reaches Conversations for Acme's staff, with Sam (${JSON.stringify(convo ?? null).slice(0, 200)})`);
    const history = JSON.stringify(await done(expect, rest(h, ADMIN), V.MessageList, { conversationId: convo?.id ?? '' }, 'reading its history'));
    expect.ok(['When do classes run?', 'Is there parking?', 'Can I talk to a person?'].every((q) => history.includes(q)), 'with its history');
  },
} satisfies Bindings;

