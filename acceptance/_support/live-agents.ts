// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { ModelAnswer, ModelCall } from '../../tests/src/fakes-ai.ts';
import type { FakeRoom } from '../../tests/src/fakes-rooms.ts';
import type { FakeSite, FixturePage } from '../../tests/src/fakes-sites.ts';
import * as A from '../contracts/ai.ts';
import type { In, Out } from '../contracts/shared.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, TEXTED_TOOLS, V, channelAccount, conversationsOf, entriesOf, numberOf, textIn, type Message } from './messaging.ts';
import { ringIn } from './phone.ts';
import { mailTo, sender, sent } from './email.ts';
import { fake } from './fakes.ts';
import { ADMIN, OWNER, call, done, ident, lastEntry, poll, rest, type RoleSpec } from './steps.ts';

export { A, ADMIN, OWNER };

export type Agent = Out<typeof A.AgentGet>;
export type AgentInput = Omit<In<typeof A.AgentCreate>, 'name'>;
export type LogEntry = Out<typeof A.LogGet>;
export type KnowledgeBase = Out<typeof A.KnowledgeGet>;
export type Passage = Out<typeof A.KnowledgeSearch>['passages'][number];

export const USER = 'Sam';
export const FRONT_DESK = 'Front desk';

const uniq = (...lists: (readonly string[])[]): string[] => [...new Set(lists.flat())];

const EVERY = ['view', 'create', 'edit', 'delete', 'export', 'send', 'publish', 'manage-settings'] as const;
const OTHERS = ['contacts', 'notes', 'tasks', 'conversations', 'calendars', 'workflows', 'phone', 'email', 'payments'] as const;

export function aiRole(ai: readonly string[]): RoleSpec {
  const rights: Record<string, readonly string[]> = {};
  for (const module of OTHERS) rights[module] = EVERY;
  rights['ai'] = ai;
  return { rights };
}
export const AI_NO_CREATE = aiRole(EVERY.filter((a) => a !== 'create'));
export const AI_VIEW_ONLY = aiRole(['view']);
export const AI_NO_VIEW = aiRole(EVERY.filter((a) => a !== 'view'));
export const NO_SEND: RoleSpec = { rights: { ...aiRole(EVERY).rights, conversations: EVERY.filter((a) => a !== 'send') } };

export const AGENT_TOOLS = ['live-ai-agents.create', 'live-ai-agents.update', 'live-ai-agents.get', 'live-ai-agents.list'] as const;
export const PUBLISH_TOOLS = uniq(AGENT_TOOLS, ['live-ai-agents.publish']);
export const SMS_TOOLS = uniq(PUBLISH_TOOLS, ['live-ai-agents.channels.set'], ACCOUNT_TOOLS, TEXTED_TOOLS);
export const LOG_TOOLS = ['live-ai-agents.log.list', 'live-ai-agents.log.get'] as const;

export function adminOf(h: Harness, subAccount = 'Acme'): Driver {
  return rest(h, subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`, subAccount);
}

export async function draftAgent(h: Harness, expect: Expect, definition: AgentInput = {}, name = FRONT_DESK, d: Driver = adminOf(h)): Promise<Agent> {
  return done(expect, d, A.AgentCreate, { name, ...definition }, `creating the draft '${name}'`);
}

export async function getAgent(h: Harness, expect: Expect, id: string, d: Driver = adminOf(h)): Promise<Agent> {
  return done(expect, d, A.AgentGet, { id }, 'reading the agent');
}

export async function updateAgent(h: Harness, expect: Expect, id: string, change: Omit<In<typeof A.AgentUpdate>, 'id'>, what: string, d: Driver = adminOf(h)): Promise<Agent> {
  return done(expect, d, A.AgentUpdate, { id, ...change }, what);
}

export async function publish(h: Harness, expect: Expect, id: string, d: Driver = adminOf(h), version?: number): Promise<Out<typeof A.AgentPublish>> {
  return done(expect, d, A.AgentPublish, { id, ...(version === undefined ? {} : { version }) }, version === undefined ? 'publishing the agent' : `publishing version ${version} again`);
}

export async function liveAgent(h: Harness, expect: Expect, definition: AgentInput = {}, name = FRONT_DESK, d: Driver = adminOf(h)): Promise<Agent> {
  const draft = await draftAgent(h, expect, definition, name, d);
  return (await publish(h, expect, draft.id, d)).agent;
}

export async function agents(h: Harness, expect: Expect, d: Driver = adminOf(h), trash = false): Promise<Agent[]> {
  const out: Agent[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await done(expect, d, A.AgentList, { limit: 200, ...(trash ? { trash: true } : {}), ...(cursor ? { cursor } : {}) }, 'listing the agents');
    out.push(...page.agents);
    if (!page.cursor) return out;
    cursor = page.cursor;
  }
}

export async function onChannel(h: Harness, expect: Expect, agentId: string, channelAccountId: string, d: Driver = adminOf(h)): Promise<Agent> {
  for (const other of await agents(h, expect, d)) {
    if (other.id === agentId || !other.channelAccountIds.includes(channelAccountId)) continue;
    await done(expect, d, A.ChannelsSet, { id: other.id, channelAccountIds: other.channelAccountIds.filter((c) => c !== channelAccountId) }, `taking '${other.name}' off the Channel account`);
  }
  const mine = await getAgent(h, expect, agentId, d);
  return done(expect, d, A.ChannelsSet, { id: agentId, channelAccountIds: uniq(mine.channelAccountIds, [channelAccountId]) }, 'putting the agent on the Channel account');
}

export async function withAgent<T>(h: Harness, expect: Expect, definition: AgentInput, fn: (agent: Agent) => Promise<T>, channelAccountId?: string, name = FRONT_DESK): Promise<T> {
  const made = await liveAgent(h, expect, definition, name);
  const agent = await onChannel(h, expect, made.id, channelAccountId ?? (await acmeNumber(h, expect)).id);
  try {
    return await fn(agent);
  } finally {
    await call(adminOf(h), A.ChannelsSet, { id: agent.id, channelAccountIds: [] });
  }
}

export async function modelAsked(h: Harness, mark: number, what: string, n = 1, ms = 20_000): Promise<void> {
  await poll(async () => (modelCallsSince(h, mark).length >= n ? true : null), what, ms);
}

export async function acmeNumber(h: Harness, expect: Expect): Promise<{ id: string; number: string }> {
  const account = await channelAccount(h, expect, 'Acme main number');
  return { id: account.id, number: numberOf('Acme main number') };
}

export async function smsAgent(h: Harness, expect: Expect, definition: AgentInput = {}, name = FRONT_DESK): Promise<Agent> {
  const agent = await liveAgent(h, expect, definition, name);
  return onChannel(h, expect, agent.id, (await acmeNumber(h, expect)).id);
}

export function script(h: Harness, answers: readonly ModelAnswer[]): number {
  h.fakes.ai.script(answers);
  return h.fakes.ai.calls.length;
}

export function modelCallsSince(h: Harness, mark: number): ModelCall[] {
  return h.fakes.ai.calls.slice(mark);
}

export function promptsSince(h: Harness, mark: number): string {
  return modelCallsSince(h, mark)
    .filter((c) => c.kind !== 'embed')
    .map((c) => c.prompt)
    .join('\n');
}

export async function aiMessages(h: Harness, expect: Expect, contactId: string, who = ADMIN): Promise<Message[]> {
  const out: Message[] = [];
  for (const conversation of await conversationsOf(h, expect, contactId, who)) {
    out.push(...(await entriesOf(h, expect, conversation.id, who)).filter((m) => m.direction === 'outbound' && m.writtenByAi));
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

export async function nextAiReply(h: Harness, expect: Expect, contactId: string, seen: ReadonlySet<string>, what: string, ms = 20_000): Promise<Message> {
  return poll(async () => (await aiMessages(h, expect, contactId)).find((m) => !seen.has(m.id)) ?? null, what, ms);
}

export async function noAiReply(h: Harness, expect: Expect, contactId: string, seen: ReadonlySet<string>, what: string, ms = 4_000): Promise<void> {
  await h.engine?.settle();
  await new Promise((resolve) => setTimeout(resolve, ms));
  await h.engine?.settle();
  const extra = (await aiMessages(h, expect, contactId)).filter((m) => !seen.has(m.id));
  expect.equal(extra.map((m) => m.body), [], what);
}

export async function aiSeen(h: Harness, expect: Expect, contactId: string): Promise<Set<string>> {
  return new Set((await aiMessages(h, expect, contactId)).map((m) => m.id));
}

export async function textAgent(
  h: Harness,
  expect: Expect,
  contact: { id: string; phone: string | null },
  body: string,
  answers: readonly ModelAnswer[],
  what: string,
  to = 'Acme main number',
  media?: Parameters<typeof textIn>[2]['media'],
): Promise<{ reply: Message; mark: number; conversationId: string }> {
  if (!contact.phone) throw new Error('the Contact has no phone to text from');
  await channelAccount(h, expect, to);
  const seen = await aiSeen(h, expect, contact.id);
  const mark = script(h, answers);
  await textIn(h, expect, { from: contact.phone, to: numberOf(to), body, ...(media ? { media } : {}) }, what);
  const reply = await nextAiReply(h, expect, contact.id, seen, `${what}: the agent's reply`);
  return { reply, mark, conversationId: reply.conversationId };
}

export async function textUnanswered(h: Harness, expect: Expect, contact: { id: string; phone: string | null }, body: string, what: string, to = 'Acme main number'): Promise<{ mark: number }> {
  if (!contact.phone) throw new Error('the Contact has no phone to text from');
  await channelAccount(h, expect, to);
  const seen = await aiSeen(h, expect, contact.id);
  const mark = script(h, [{ text: 'This reply must never be sent.' }]);
  await textIn(h, expect, { from: contact.phone, to: numberOf(to), body }, what);
  await poll(async () => {
    for (const c of await conversationsOf(h, expect, contact.id, ADMIN)) if ((await entriesOf(h, expect, c.id, ADMIN)).some((m) => m.direction === 'inbound' && m.body === body)) return true;
    return null;
  }, `${what}: the text in the inbox`);
  await noAiReply(h, expect, contact.id, seen, `${what}: no AI reply`);
  return { mark };
}

export async function emailAccount(h: Harness, expect: Expect) {
  await sender(h, expect);
  const list = await done(expect, adminOf(h), V.ChannelAccountList, { channel: 'email' }, "Acme's email Channel accounts");
  const account = list.channelAccounts.find((a) => a.status !== 'disconnected');
  if (!account) throw new Error('Acme has no email Channel account an agent could answer');
  return account;
}

export async function emailThread(h: Harness, expect: Expect, contact: { id: string; email: string | null }) {
  const address = contact.email ?? '';
  const mark = fake(h, 'email').sent.length;
  await sent(h, expect, contact.id, address, ADMIN, { subject: `Your booking ${Date.now().toString(36)}` });
  const mail = await poll(async () => mailTo(h, mark, address).at(-1) ?? null, 'the email to Ada');
  return mail.replyTo ?? '';
}

export async function emailAgent(h: Harness, expect: Expect, contact: { id: string; email: string | null }, replyTo: string, body: string, answers: Parameters<typeof script>[1], what: string) {
  const seen = await aiSeen(h, expect, contact.id);
  const mark = script(h, answers);
  const result = await fake(h, 'email').receive({ from: contact.email ?? '', to: [replyTo], subject: 'Re: my booking', text: body });
  expect.ok(result.status >= 200 && result.status < 300, `${what}: the receiver took Ada's email (status ${result.status})`);
  const reply = await nextAiReply(h, expect, contact.id, seen, `${what}: the agent's reply`);
  return { reply, mark };
}

export const CODE = /\b(\d{6})\b/;

export async function lastInbound(h: Harness, expect: Expect, contactId: string): Promise<Message> {
  for (const conversation of await conversationsOf(h, expect, contactId, ADMIN)) {
    const found = (await entriesOf(h, expect, conversation.id, ADMIN)).filter((m) => m.direction === 'inbound').at(-1);
    if (found) return found;
  }
  throw new Error('the Contact wrote nothing');
}

export async function agentActions(h: Harness, agentId: string, action: string): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: string }>("SELECT count(*) AS n FROM activity_log WHERE principal_kind = 'live-ai-agent' AND principal_id = $1 AND action = $2", [agentId, action]);
  return Number(rows[0]?.n ?? 0);
}

export async function entryReason(h: Harness, entryId: string): Promise<string> {
  const { rows } = await h.pools.migrator.query<{ reason: string | null }>('SELECT reason FROM activity_log WHERE id = $1', [entryId]);
  return rows[0]?.reason ?? '';
}

export async function loggedByAgent(h: Harness, expect: Expect, recordId: string, agentId: string, what: string): Promise<void> {
  const last = await lastEntry(h, recordId);
  expect.equal({ kind: last.principalKind, id: last.principalId }, { kind: 'live-ai-agent', id: agentId }, `${what}: the Activity log names the Live AI agent`);
}

export async function logEntries(h: Harness, expect: Expect, agentId: string, filter: { contactId?: string; test?: boolean } = {}, d: Driver = adminOf(h)): Promise<Out<typeof A.LogList>> {
  return done(expect, d, A.LogList, { id: agentId, limit: 200, ...filter }, "reading the agent's log");
}

export async function entryFor(h: Harness, expect: Expect, agentId: string, contactId: string, until: (e: LogEntry) => boolean = () => true, what = 'the log entry', ms = 20_000): Promise<LogEntry> {
  return poll(async () => (await logEntries(h, expect, agentId, { contactId })).entries.find(until) ?? null, what, ms);
}

export function toolCalls(entry: LogEntry, tool: string): LogEntry['toolCalls'] {
  return entry.toolCalls.filter((c) => c.tool === tool);
}

export const KB_TOOLS = ['knowledge-bases.create', 'knowledge-bases.get', 'knowledge-bases.search'] as const;

export const qa = (question: string, answer: string) => ({ kind: 'qa' as const, question, answer });
export const text = (name: string, body: string) => ({ kind: 'text' as const, name, text: body });

export function pdf(fileName: string, lines: readonly string[]) {
  return { kind: 'document' as const, fileName, contentType: 'application/pdf', contentBase64: pdfBytes(lines).toString('base64') };
}

export function pdfBytes(lines: readonly string[]): Buffer {
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = `BT /F1 12 Tf 72 720 Td ${lines.map((l, i) => `${i ? '0 -16 Td ' : ''}(${esc(l)}) Tj`).join(' ')} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

export const PRICE_LIST = () => pdf('price-list.pdf', ['Price list', 'Deep clean: 120 USD', 'Window clean: 45 USD']);
export const SUNDAY = qa('Do you work Sundays?', 'No');

export async function knowledgeBase(h: Harness, expect: Expect, name = 'FAQ', sources: In<typeof A.KnowledgeCreate>['sources'] = [], d: Driver = adminOf(h)): Promise<KnowledgeBase> {
  return done(expect, d, A.KnowledgeCreate, { name, ...(sources && sources.length ? { sources } : {}) }, `creating the knowledge base '${name}'`);
}

export async function search(h: Harness, expect: Expect, ids: readonly string[], query: string, d: Driver = adminOf(h)): Promise<Passage[]> {
  return (await done(expect, d, A.KnowledgeSearch, { ids: [...ids], query }, `the retrieval tester for '${query}'`)).passages;
}

export async function searchUntil(h: Harness, expect: Expect, ids: readonly string[], query: string, match: (p: Passage) => boolean, what: string, ms = 60_000): Promise<Passage> {
  return poll(async () => (await search(h, expect, ids, query)).find(match) ?? null, what, ms);
}

export function mentionsAll(passages: readonly Passage[], words: readonly string[]): boolean {
  return passages.some((p) => words.every((w) => p.text.toLowerCase().includes(w.toLowerCase())));
}

export function exampleSite(h: Harness, pages: Readonly<Record<string, FixturePage>>, robots = 'User-agent: *\nAllow: /\n'): FakeSite {
  return h.fakes.sites.site(ident(h, 'example.com'), pages, { robots });
}

export const REFUSE_ALL = 'User-agent: *\nDisallow: /\n';

export async function pagesOf(h: Harness, expect: Expect, sourceId: string, n = 1, ms = 60_000): Promise<Out<typeof A.PagesList>['pages']> {
  return poll(async () => {
    const list = await done(expect, adminOf(h), A.PagesList, { sourceId, limit: 200 }, 'listing the crawled pages');
    return list.pages.length >= n ? list.pages : null;
  }, `the crawl listing ${n} page(s)`, ms);
}

export const CRAWL_TOOLS = uniq(KB_TOOLS, ['knowledge-bases.crawl.start', 'knowledge-bases.pages.list']);

export const VOICE_TOOLS = uniq(SMS_TOOLS, ['live-ai-agents.voice.set']);

export async function voiceAgent(h: Harness, expect: Expect, definition: AgentInput = {}, voice: Omit<In<typeof A.VoiceSet>, 'id'> = {}, name = FRONT_DESK): Promise<Agent> {
  const draft = await draftAgent(h, expect, definition, name);
  await done(expect, adminOf(h), A.VoiceSet, { id: draft.id, on: true, ...voice }, 'turning voice on');
  const live = (await publish(h, expect, draft.id)).agent;
  return onChannel(h, expect, live.id, (await acmeNumber(h, expect)).id);
}

export async function roomOf(h: Harness, carrierId: string, what = 'the call reaching a voice room', ms = 20_000): Promise<FakeRoom> {
  return poll(async () => h.fakes.rooms.byCall(carrierId) ?? null, what, ms);
}

export async function callAgent(
  h: Harness,
  expect: Expect,
  contact: { id: string; phone: string | null },
  answers: readonly ModelAnswer[] = [],
  options: { channel?: 'call' | 'whatsapp'; toNumber?: string } = {},
): Promise<{ carrierId: string; callId: string; room: FakeRoom; mark: number }> {
  const mark = script(h, answers);
  const { carrierId, callId } = await ringIn(h, expect, contact, 'Acme main number', options);
  return { carrierId, callId, room: await roomOf(h, carrierId), mark };
}

export async function said(h: Harness, room: string, until: (words: string[]) => boolean, what: string, ms = 20_000): Promise<string[]> {
  return poll(async () => {
    const words = h.fakes.rooms.said(room);
    return until(words) ? words : null;
  }, what, ms);
}

export async function sayToAgent(h: Harness, room: string, words: string, answers: readonly ModelAnswer[], what: string): Promise<{ reply: string[]; mark: number }> {
  const before = h.fakes.rooms.said(room).length;
  const mark = script(h, answers);
  const result = await h.fakes.rooms.speak(room, words);
  if (result.status >= 300) throw new Error(`${what}: the API refused the speech event (HTTP ${result.status}: ${result.body ?? ''})`);
  const all = await said(h, room, (w) => w.length > before, `${what}: the agent answering`);
  return { reply: all.slice(before), mark };
}

export function refusalText(outcome: Outcome): string {
  if (outcome.ok) return '';
  return `${outcome.error.message} ${(outcome.error.fields ?? []).map((f) => `${f.path}: ${f.message}`).join(' ')}`;
}

export { call };

export async function conversationText(h: Harness, expect: Expect, contactId: string, who = ADMIN): Promise<string> {
  const out: string[] = [];
  for (const conversation of await conversationsOf(h, expect, contactId, who)) for (const m of await entriesOf(h, expect, conversation.id, who)) out.push(m.body);
  return out.join('\n');
}

export const CONVERSATION_TOOLS = READ_TOOLS;
export { V };
