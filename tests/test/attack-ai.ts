// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ModelAnswer } from '../src/fakes-ai.ts';
import type { Harness, Outcome } from '../src/index.ts';
import { ACME_MAIN, ADMIN, OWNER, acmeMain, ok, rest, smsIn, until, type Person } from './attack-prompt-injection.ts';

export { ACME_MAIN, ADMIN, OWNER, ok, rest, until };
export type { Harness, ModelAnswer, Outcome, Person };

export const BIRCH_ADMIN = 'Birch Admin';

export interface Money {
  amountMicros: number;
  currency: string;
}

export function script(h: Harness, answers: readonly ModelAnswer[]): void {
  h.fakes.ai.script(answers);
}

export const mark = (h: Harness): number => h.fakes.ai.calls.length;

export const answered = (h: Harness, since: number) => h.fakes.ai.calls.slice(since).filter((c) => c.result === 'answered');

export interface Agent {
  id: string;
  name: string;
  channelAccountIds: string[];
}

export interface LogEntry {
  kind: 'conversation' | 'call';
  endedAt: string | null;
  handoffs: { to: string; at: string }[];
  cost: Money;
}

export interface AgentLimit {
  dailyCap: Money | null;
  spentToday: Money;
  capped: boolean;
}

export const admin = (h: Harness) => rest(h, ADMIN);

export async function draftAgent(h: Harness, name: string, definition: Record<string, unknown> = {}): Promise<Agent> {
  return ok<Agent>(await admin(h).call('live-ai-agents.create', { name, ...definition }), `creating the draft '${name}'`);
}

export async function onChannel(h: Harness, agentId: string, channelAccountId: string): Promise<void> {
  const { agents } = ok<{ agents: Agent[] }>(await admin(h).call('live-ai-agents.list', { limit: 200 }), 'listing the agents');
  for (const other of agents) {
    if (other.id === agentId || !other.channelAccountIds.includes(channelAccountId)) continue;
    ok(await admin(h).call('live-ai-agents.channels.set', { id: other.id, channelAccountIds: other.channelAccountIds.filter((c) => c !== channelAccountId) }), `taking '${other.name}' off the Channel account`);
  }
  const mine = ok<Agent>(await admin(h).call('live-ai-agents.get', { id: agentId }), 'reading the agent');
  ok(await admin(h).call('live-ai-agents.channels.set', { id: agentId, channelAccountIds: [...new Set([...mine.channelAccountIds, channelAccountId])] }), 'putting the agent on the Channel account');
}

export async function textingAgent(h: Harness, name: string): Promise<Agent> {
  const agent = await draftAgent(h, name, { instructions: { prompt: 'Answer questions about Acme politely.' } });
  await onChannel(h, agent.id, (await acmeMain(h)).id);
  ok(await admin(h).call('live-ai-agents.publish', { id: agent.id }), 'publishing the agent');
  return agent;
}

export async function voiceAgent(h: Harness, name: string, definition: Record<string, unknown> = {}, voice: Record<string, unknown> = {}): Promise<Agent> {
  const agent = await draftAgent(h, name, definition);
  ok(await admin(h).call('live-ai-agents.voice.set', { id: agent.id, on: true, ...voice }), 'turning voice on');
  ok(await admin(h).call('live-ai-agents.publish', { id: agent.id }), 'publishing the agent');
  await onChannel(h, agent.id, (await acmeMain(h)).id);
  return agent;
}

export async function writesIn(h: Harness, contact: Person, body: string, reply: readonly ModelAnswer[], ms = 5_000) {
  const sms = h.fakes.sms.sent.length;
  const m = mark(h);
  script(h, reply);
  await smsIn(h, contact, body);
  await h.engine?.settle();
  const replies = () => h.fakes.sms.sent.slice(sms).filter((s) => s.to === contact.phone);
  const end = Date.now() + ms;
  while (replies().length === 0 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100));
  return { replies: replies(), calls: answered(h, m) };
}

export async function agentLog(h: Harness, agentId: string, contactId: string): Promise<LogEntry[]> {
  return ok<{ entries: LogEntry[] }>(await admin(h).call('live-ai-agents.log.list', { id: agentId, contactId }), "reading the agent's log").entries;
}

export function entryFor(h: Harness, agentId: string, contactId: string, fits: (e: LogEntry) => boolean, what: string): Promise<LogEntry> {
  return until(async () => (await agentLog(h, agentId, contactId)).find(fits) ?? null, what);
}

export async function limitOf(h: Harness, agentId: string): Promise<AgentLimit> {
  return ok<AgentLimit>(await admin(h).call('live-ai-agents.limits.get', { agentId }), "reading the agent's daily cap");
}

export async function setLimit(h: Harness, agentId: string, dailyCap: Money | null): Promise<void> {
  ok(await admin(h).call('live-ai-agents.limits.set', { agentId, dailyCap }), "setting the agent's daily cap");
}

export async function callAgent(h: Harness, contact: Person): Promise<{ carrierId: string; room: string }> {
  const rung = await h.fakes.voice.ring({ from: contact.phone, to: ACME_MAIN });
  if (rung.status < 200 || rung.status >= 300) throw new Error(`the API did not take the call (status ${rung.status})`);
  const carrierId = rung.externalId ?? '';
  const room = await until(() => Promise.resolve(h.fakes.rooms.byCall(carrierId) ?? null), 'the call reaching a voice room');
  return { carrierId, room: room.name };
}

export function said(h: Harness, room: string, fits: (words: string[]) => boolean, what: string): Promise<string[]> {
  return until(() => {
    const words = h.fakes.rooms.said(room);
    return Promise.resolve(fits(words) ? words : null);
  }, what);
}

export async function sayToAgent(h: Harness, room: string, words: string, answers: readonly ModelAnswer[], what: string): Promise<string[]> {
  const before = h.fakes.rooms.said(room).length;
  script(h, answers);
  const result = await h.fakes.rooms.speak(room, words);
  if (result.status >= 300) throw new Error(`${what}: the API refused the speech event (HTTP ${result.status})`);
  return (await said(h, room, (w) => w.length > before, `${what}: the agent answering`)).slice(before);
}

export interface Asked {
  message: { toolCalls: { tool: string; ok: boolean }[] };
}

export async function ask(h: Harness, text: string, input: Record<string, unknown> = {}, who = 'Sam'): Promise<Asked> {
  return ok<Asked>(await rest(h, who).call('assistant.messages.send', { text, ...input }), `${who} asking the assistant "${text}"`);
}

export const callsOf = (asked: Asked, tool: string) => asked.message.toolCalls.filter((c) => c.tool === tool);

export async function features(h: Harness, set: Record<string, boolean>): Promise<void> {
  const now = ok<{ features: { feature: string; on: boolean }[] }>(await admin(h).call('ai.settings.get', {}), 'reading AI settings');
  const changes = Object.fromEntries(Object.entries(set).filter(([feature, on]) => now.features.find((f) => f.feature === feature)?.on !== on));
  if (Object.keys(changes).length) ok(await admin(h).call('ai.settings.update', { features: changes }), `switching ${JSON.stringify(changes)}`);
}

export interface UsageEvent {
  opId: string;
  item: string;
  units: number;
  unitsOut: number;
  outcome: string;
}

export interface Reservation {
  state: 'held' | 'unknown' | 'settled' | 'expired' | 'released_unmatched';
  slice: { reserved: Money; settled: Money; released: Money } | null;
}

export const accountScope = (h: Harness) => rest(h, OWNER, null);

const isAi = (item: string): boolean => /^ai\b|^ai\./.test(item);

export async function aiUsage(h: Harness, subAccount = 'Acme'): Promise<UsageEvent[]> {
  const page = ok<{ usage: UsageEvent[] }>(await accountScope(h).call('wallet.usage.list', { subAccountId: h.world.subAccount(subAccount).id, limit: 200 }), `reading ${subAccount}'s usage`);
  return page.usage.filter((u) => isAi(u.item));
}

export async function aiReservationIds(h: Harness, subAccount = 'Acme'): Promise<string[]> {
  const { rows } = await h.pools.migrator.query<{ id: string; item: string }>('SELECT id, item FROM wallet.reservation WHERE sub_account_id = $1 ORDER BY created_at, id', [h.world.subAccount(subAccount).id]);
  return rows.filter((r) => isAi(r.item)).map((r) => r.id);
}

export async function reservation(h: Harness, id: string): Promise<Reservation> {
  return ok<Reservation>(await accountScope(h).call('wallet.reservations.get', { id }), 'reading the hold');
}
