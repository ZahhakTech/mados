// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { ModelAnswer, ModelCall, SearchAnswer } from '../../tests/src/fakes-ai.ts';
import * as AI from '../contracts/ai.ts';
import type { In, Out } from '../contracts/shared.ts';
import * as W from '../contracts/wallet.ts';
import { TEXTED_TOOLS, channelAccount, texted } from './messaging.ts';
import { accountScope } from './money.ts';
import { memo } from './platform.ts';
import { ADMIN, OWNER, R, call, done, lastEntry as lastEntryOf, poll, rest, userId as userIdOf } from './steps.ts';

export { AI, W };

export const USER = 'Sam';
export const KIM = 'Kim';
export const LEE = 'Lee';
export { ADMIN, OWNER };

export function script(h: Harness, answers: readonly ModelAnswer[]): void {
  h.fakes.ai.script(answers);
}

export function searchScript(h: Harness, answers: readonly SearchAnswer[]): void {
  h.fakes.search.script(answers);
}

export const mark = (h: Harness): number => h.fakes.ai.calls.length;

export const sent = (h: Harness, since: number): ModelCall[] => h.fakes.ai.calls.slice(since);

export const answered = (h: Harness, since: number): ModelCall[] => sent(h, since).filter((c) => c.result === 'answered');

export const promptsSince = (h: Harness, since: number): string => sent(h, since).map((c) => c.prompt).join('\n');

export const BUDGET_FORMS = ['5,000', '5000', '5 000', '5000000000'] as const;

export function neverSent(h: Harness, expect: Expect, since: number, forms: readonly string[], what: string): void {
  const text = promptsSince(h, since);
  for (const form of forms) expect.ok(!text.includes(form), `${what}: "${form}" reached the model: ${text.slice(0, 400)}`);
}

export const PLACE_SAID = {
  emailBody: 'It is the body of an email, with no subject line. Keep merge fields such as {{contact.first_name}} as they are.',
  emailSubject: "It is an email's subject line: one short line, with no quotation marks. Keep merge fields as they are.",
  previewText: "It is an email's preview text, the one short line an inbox shows after the subject.",
  emailText: "It is a block of words in an email's body, as plain text with no subject line. Keep merge fields as they are.",
  emailHeading: 'It is a heading in an email: one short line.',
  emailButton: 'It is the words on a button in an email: a few words.',
  text: 'It is a text message (SMS) of at most 160 characters. Keep merge fields such as {{contact.first_name}} as they are.',
  chat: 'It is a short chat message, with no subject line.',
  commentReply: 'It is a short public reply to a comment on a social media post.',
  reviewReply: "It is the business's short public reply to a customer's review.",
  note: 'It is an internal note for the team, never sent to the contact.',
  campaignNotes: "It is the team's internal notes about an email campaign.",
  socialPost: 'It is a social media post.',
  socialPostMax: 'It is a social media post of at most {max} characters.',
  socialVersion: 'It is the {network} version of a social media post, of at most {max} characters.',
  adText: "It is an ad's primary text, of at most {max} characters.",
  adHeadline: "It is an ad's headline, of at most {max} characters.",
  adDescription: "It is an ad's description, of at most {max} characters.",
  lessonText: 'It is the text of a lesson in an online course, as plain text.',
  lessonNotes: 'It is the notes shown with a lesson in an online course, as plain text.',
  helpArticle: 'It is a help centre article for customers, as plain text with no title.',
  document: 'It is the words of a business document such as a proposal, estimate or contract, as plain text.',
  blogPost: 'It is the body of a blog post, as plain text with no title.',
  snippet: 'It is a saved reply the team reuses in conversations. Keep merge fields such as {{contact.first_name}} as they are.',
  communityPost: 'It is a post to the members of a community group.',
} as const;

export function placeSaid(key: keyof typeof PLACE_SAID, values: { max?: number; network?: string } = {}): string {
  return PLACE_SAID[key].replace(/\{(max|network)\}/g, (all, name: 'max' | 'network') => (values[name] === undefined ? all : String(values[name])));
}

export type Asked = Out<typeof AI.MessagesSend>;

export const panel = (h: Harness, who: string = USER, subAccount = 'Acme'): Driver => rest(h, who, subAccount);

export function ask(h: Harness, expect: Expect, text: string, input: Partial<In<typeof AI.MessagesSend>> = {}, who: string = USER, subAccount = 'Acme'): Promise<Asked> {
  return done(expect, panel(h, who, subAccount), AI.MessagesSend, { text, ...input }, `${who} asking the assistant "${text}"`);
}

export function askRaw(h: Harness, text: string, input: Partial<In<typeof AI.MessagesSend>> = {}, who: string = USER, subAccount = 'Acme'): Promise<Outcome> {
  return call(panel(h, who, subAccount), AI.MessagesSend, { text, ...input });
}

export const ASK_TOOLS = ['assistant.messages.send', 'wallet.topups.create'] as const;

export function askFor(
  h: Harness,
  expect: Expect,
  who: string,
  text: string,
  calls: readonly { tool: string; input: unknown }[],
  options: { subAccount?: string | null; context?: In<typeof AI.MessagesSend>['context']; reply?: string } = {},
): Promise<Asked> {
  script(h, [...calls.map((c) => ({ tool: c.tool, input: c.input }) as ModelAnswer), { text: options.reply ?? 'Done: please check it.' }]);
  return ask(h, expect, text, options.context ? { context: options.context } : {}, who, options.subAccount === undefined ? 'Acme' : (options.subAccount as string));
}

export async function loggedByInApp(h: Harness, expect: Expect, recordId: string, who: string, what: string): Promise<void> {
  const last = await lastEntryOf(h, recordId);
  expect.equal([last?.principalKind, last?.onBehalfOf], ['in-app-assistant', userIdOf(h, who)], `${what}: the Activity log names the in-app assistant and ${who}`);
}

export const callsOf = (asked: Asked, tool: string) => asked.message.toolCalls.filter((c) => c.tool === tool);

export function cardOf(expect: Expect, asked: Asked, tool: string, what: string): Out<typeof AI.MessagesSend>['message']['previews'][number] {
  const cards = asked.message.previews.filter((c) => c.tool === tool);
  expect.equal(cards.length, 1, `${what}: one preview card for ${tool}, got ${JSON.stringify(asked.message.previews.map((c) => c.tool))}; the turn's calls ${JSON.stringify(asked.message.toolCalls).slice(0, 600)}`);
  const card = cards[0];
  if (!card) throw new Error(`${what}: no card`);
  expect.equal(card.status, 'open', `${what}: the card waits for the person`);
  return card;
}

export async function waitingCards(h: Harness, expect: Expect, who: string = USER, subAccount = 'Acme') {
  const d = panel(h, who, subAccount);
  const chats = (await done(expect, d, AI.ChatsList, {}, `listing ${who}'s chats`)).chats;
  const cards: Out<typeof AI.PreviewConfirm>['card'][] = [];
  for (const chat of chats) {
    const full = await done(expect, d, AI.ChatGet, { id: chat.id }, 'reading a chat');
    for (const message of full.messages) cards.push(...message.previews.filter((c) => c.status === 'open'));
  }
  return cards;
}

export async function asAdminWith<T>(h: Harness, who: string, rights: Record<string, readonly string[]>, fn: () => Promise<T>, subAccount = 'Acme'): Promise<T> {
  const place = await h.tenant(OWNER, subAccount);
  const role = await h.roles.create(await h.tenant(OWNER, null), { name: `Admin for a step ${Date.now().toString(36)}`, rights });
  if (!role.id) throw new Error('the Role has no id');
  await h.roles.assign(place, h.world.user(who).id, { roleId: role.id });
  try {
    return await fn();
  } finally {
    await h.roles.assign(await h.tenant(OWNER, subAccount), h.world.user(who).id, { builtIn: 'admin' });
  }
}

export type UsageEvent = Out<typeof W.UsageList>['usage'][number];

export const isAi = (item: string): boolean => /^ai\b|^ai\.|model|search|computer|speech|image/.test(item);
export const isSearch = (item: string): boolean => /search/.test(item);
const CHARGED = ['settled', 'charged', 'charged_late'];

export async function aiUsage(h: Harness, expect: Expect, subAccount = 'Acme'): Promise<UsageEvent[]> {
  const page = await done(expect, accountScope(h, OWNER), W.UsageList, { subAccountId: h.world.subAccount(subAccount).id, limit: 200 }, `reading ${subAccount}'s usage`);
  return page.usage.filter((u) => isAi(u.item));
}

export function aiUsageUntil(h: Harness, expect: Expect, until: (events: UsageEvent[]) => boolean, what: string, subAccount = 'Acme', ms = 15_000): Promise<UsageEvent[]> {
  return poll(async () => {
    const events = await aiUsage(h, expect, subAccount);
    return until(events) ? events : null;
  }, what, ms);
}

export const charged = (events: readonly UsageEvent[]): UsageEvent[] => events.filter((u) => CHARGED.includes(u.outcome));
export const ownKeyEvents = (events: readonly UsageEvent[]): UsageEvent[] => events.filter((u) => u.outcome === 'own_key' || u.ownProvider);

export const newSince = (events: readonly UsageEvent[], before: readonly UsageEvent[]): UsageEvent[] => {
  const seen = new Set(before.map((u) => u.id));
  return events.filter((u) => !seen.has(u.id));
};

export async function settleUsage(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}

export async function aiReservationIds(h: Harness, subAccount = 'Acme'): Promise<string[]> {
  const { rows } = await h.pools.migrator.query<{ id: string; item: string }>(
    'SELECT id, item FROM wallet.reservation WHERE sub_account_id = $1 ORDER BY created_at, id',
    [h.world.subAccount(subAccount).id],
  );
  return rows.filter((r) => isAi(r.item)).map((r) => r.id);
}

export async function reservationsSince(h: Harness, expect: Expect, before: readonly string[], subAccount = 'Acme'): Promise<Out<typeof W.ReservationGet>[]> {
  const seen = new Set(before);
  const out: Out<typeof W.ReservationGet>[] = [];
  for (const id of await aiReservationIds(h, subAccount)) {
    if (!seen.has(id)) out.push(await done(expect, accountScope(h, OWNER), W.ReservationGet, { id }, 'reading a reservation'));
  }
  return out;
}

export const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

export interface LoggedEntry {
  id: string;
  action: string;
  principalKind: string;
  principalId: string;
  onBehalfOf: string | null;
  undoOf: string | null;
  text: string;
}

export async function logged(h: Harness, action: string, account = 'Harbor'): Promise<LoggedEntry[]> {
  const { rows } = await h.pools.migrator.query<LoggedEntry>(
    `SELECT e.id, e.action, e.principal_kind AS "principalKind", e.principal_id AS "principalId", e.on_behalf_of AS "onBehalfOf", e.undo_of AS "undoOf",
            (to_jsonb(e) || jsonb_build_object('lines', (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.line), '[]'::jsonb)
               FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id)))::text AS text
       FROM activity_log e
      WHERE e.action = $1 AND e.account_id = $2
      ORDER BY e.at, e.id`,
    [action, h.world.account(account).id],
  );
  return rows;
}

export async function lastLogged(h: Harness, action: string, what: string, account = 'Harbor'): Promise<LoggedEntry> {
  const last = (await logged(h, action, account)).at(-1);
  if (!last) throw new Error(`${what}: no Activity log entry for ${action}`);
  return last;
}

export async function entryById(h: Harness, id: string): Promise<LoggedEntry | null> {
  const { rows } = await h.pools.migrator.query<LoggedEntry>(
    `SELECT e.id, e.action, e.principal_kind AS "principalKind", e.principal_id AS "principalId", e.on_behalf_of AS "onBehalfOf", e.undo_of AS "undoOf",
            to_jsonb(e)::text AS text
       FROM activity_log e WHERE e.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export async function undoEntry(h: Harness, expect: Expect, entryId: string, who: string, what: string): Promise<void> {
  const undone = await done(expect, rest(h, who), R.ActivityUndo, { entryId }, what);
  expect.equal((await entryById(h, undone.entryId))?.undoOf, entryId, `${what}: the undo is logged`);
}

export async function byAgent(h: Harness, kind: string, onBehalfOf: string, account = 'Harbor'): Promise<LoggedEntry[]> {
  const { rows } = await h.pools.migrator.query<LoggedEntry>(
    `SELECT e.id, e.action, e.principal_kind AS "principalKind", e.principal_id AS "principalId", e.on_behalf_of AS "onBehalfOf", e.undo_of AS "undoOf",
            to_jsonb(e)::text AS text
       FROM activity_log e
      WHERE e.principal_kind = $1 AND e.on_behalf_of = $2 AND e.account_id = $3
      ORDER BY e.at, e.id`,
    [kind, onBehalfOf, h.world.account(account).id],
  );
  return rows;
}

export async function features(h: Harness, expect: Expect, set: Partial<Record<(typeof AI.AI_FEATURES)[number], boolean>>, subAccount = 'Acme'): Promise<void> {
  const admin = rest(h, subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`, subAccount);
  const now = await done(expect, admin, AI.SettingsGet, {}, 'reading AI settings');
  const changes = Object.fromEntries(Object.entries(set).filter(([feature, on]) => now.features.find((f) => f.feature === feature)?.on !== on));
  if (Object.keys(changes).length) await done(expect, admin, AI.SettingsUpdate, { features: changes }, `switching ${JSON.stringify(changes)}`);
}

export async function accountSwitches(h: Harness, expect: Expect, feature: (typeof AI.AI_FEATURES)[number], on: boolean, subAccount = 'Acme'): Promise<void> {
  const outcome = await accountScope(h, OWNER).call('clients.features.set', { target: { subAccountId: h.world.subAccount(subAccount).id }, features: { [AI.accountSwitch(feature)]: on } });
  expect.done(outcome, `Harbor switching ${feature} ${on ? 'on' : 'off'} for ${subAccount}`);
}

export async function whileAccountOff<T>(h: Harness, expect: Expect, feature: (typeof AI.AI_FEATURES)[number], fn: () => Promise<T>, subAccount = 'Acme'): Promise<T> {
  await accountSwitches(h, expect, feature, false, subAccount);
  try {
    return await fn();
  } finally {
    await accountSwitches(h, expect, feature, true, subAccount);
  }
}

export const SWITCH_TOOLS = ['clients.features.set'] as const;

export const AGENT_TOOLS = ['live-ai-agents.create', 'live-ai-agents.get'] as const;
export const ANSWERING_TOOLS = [...AGENT_TOOLS, 'live-ai-agents.publish', 'live-ai-agents.channels.set', 'conversations.send', ...TEXTED_TOOLS] as const;

export function frontDesk(h: Harness, expect: Expect, name = 'Front desk'): Promise<Out<typeof AI.AgentCreate>> {
  return memo(h, `live agent ${name}`, () =>
    done(expect, rest(h, ADMIN), AI.AgentCreate, { name, instructions: { prompt: 'Answer questions about Acme politely.' } }, `making the Live AI agent '${name}'`),
  );
}

export function answering(h: Harness, expect: Expect, agentId: string): Promise<void> {
  return memo(h, `answering ${agentId}`, async () => {
    const number = await channelAccount(h, expect, 'Acme main number');
    await done(expect, rest(h, ADMIN), AI.ChannelsSet, { id: agentId, channelAccountIds: [number.id] }, 'putting the agent on Acme main number');
    await done(expect, rest(h, ADMIN), AI.AgentPublish, { id: agentId }, 'publishing the agent');
  });
}

export async function agentLog(h: Harness, expect: Expect, agentId: string, contactId: string) {
  return (await done(expect, rest(h, ADMIN), AI.LogList, { id: agentId, contactId }, "reading the agent's log")).entries;
}

export async function writesIn(h: Harness, expect: Expect, contact: { id: string; phone: string | null }, body: string, reply: readonly ModelAnswer[], ms = 5_000) {
  if (!contact.phone) throw new Error('the Contact has no phone');
  const sms = h.fakes.sms.sent.length;
  const m = mark(h);
  script(h, reply);
  await texted(h, expect, contact, body);
  await h.engine?.settle();
  const replies = () => h.fakes.sms.sent.slice(sms).filter((s) => s.to === contact.phone);
  const until = Date.now() + ms;
  while (replies().length === 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
  return { replies: replies(), calls: answered(h, m) };
}
