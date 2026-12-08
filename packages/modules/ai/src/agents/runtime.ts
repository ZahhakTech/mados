// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { cancelEvents, DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { dbOf, invalid, json, kept, notFound, one, placeOf, rows, visitorFieldsOf, visitorMergeField, type Place } from '@mados/record-core';
import { AI_FEATURES_SWITCHED, own } from '@mados/shared';
import { normalisePhone } from '@mados/shared/phone';
import { estimateAt, EventJobInput, ToolError, type AnyTool, type CallResult, type OutsideOptions, type Runtime, type TenantContext, type ToolCaller, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { ModelFile, ModelMessage, ModelReply, ModelToolSpec } from '../ports.ts';
import { stableId } from '@mados/copying';
import { CONNECTOR_CALL, connectedSpecs, type McpServerSpec } from '../tools/connectors.ts';
import { GATEWAY_TOOL } from '../tools/gateway.ts';
import { VOICE_BLOCK_MINUTES, VOICE_ITEM } from '../gateway.ts';
import { ERASURE_READ, erasedHere } from '../tools/assistant.ts';
import { listItems } from '../items.ts';
import { MODULE, REPLY_ESTIMATE, SETTINGS_PRINCIPALS, aiTool } from '../tools/shapes.ts';
import { forgetTexts, liveDefinition, markReplied } from './actions.ts';
import { BusinessHours, Id, isOpen, isRecordField, recordField, silenceMs, type Definition } from './definition.ts';
import { appendEntry, logOut, noteGap, noteOnEntry, openEntry, type LogRow, KnowledgeUsedOut, ToolCall } from './log.ts';
import { agentClock, businessProfile, filledPrompt, languageOf, offeredTools, systemPrompt, transcriptMessages, type PromptContact, type TranscriptLine } from './prompt.ts';
import { answering, loadAgent, saveAgent } from './store.ts';
import { THREAD_KIND } from './tools.ts';
import { refusalForModel } from '../refusals.ts';
import { senderThread, signedInMember, unverifiedSender } from './sender.ts';
import { bookedIn, forChannel, runTurn, type KnowledgeUsed, type Money, type ToolOutcome, type TurnPorts, type TurnResult } from './turn.ts';

const EXAMPLE = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'An agent at work, not setup.' } as const;

export const TURN_CALLS = 6;
const REST_MS = 30 * 60_000;
const GAP_SCORE = 0.2;
export const TAKE_A_MESSAGE = "Our assistant can't answer right now. Leave your message here and someone from the team will get back to you.";

const WidgetRules = z.object({
  widget: z.object({ agentMode: z.enum(['off', 'always', 'outside-hours']), officeHours: BusinessHours.nullable(), aiNotice: z.string().nullable() }).nullable(),
});

async function widgetRules(context: ToolContext, channelAccountId: string | null): Promise<z.output<typeof WidgetRules>['widget']> {
  if (channelAccountId === null) return null;
  const read = await context.tools.call('channel-accounts.get', { id: channelAccountId });
  if (!read.ok) return null;
  const parsed = WidgetRules.safeParse(read.data);
  return parsed.success ? parsed.data.widget : null;
}
const DOES_NOT_KNOW = /\b(do not know|don't know|not sure|no information|cannot find|can't find)\b/i;

export const TURN_TOOL = 'live-ai-agents.turns.run';
const CHANNEL_WORDS: Readonly<Record<string, string>> = { sms: 'SMS', mms: 'SMS', whatsapp: 'WhatsApp', email: 'email', 'live-chat': 'live chat', facebook: 'Messenger', instagram: 'Instagram', telegram: 'Telegram' };
const FOLLOW_UP_TOOL = 'live-ai-agents.follow-ups.due';
const REST_TOOL = 'live-ai-agents.rest.due';
const followUpKey = (conversationId: string) => `ai-follow-up:${conversationId}`;
const restKey = (conversationId: string) => `ai-rest:${conversationId}`;

interface ConversationOut {
  id: string;
  contactId: string;
  channel: string;
  channelAccountId: string | null;
  lastMessage: { id: string; direction: string; at: string } | null;
}

interface MessageOut {
  id: string;
  direction: 'inbound' | 'outbound' | 'internal';
  kind: string;
  channel: string;
  body: string;
  at: string;
  author: { kind: string; id: string } | null;
  writtenByAi: boolean;
  attachments: { fileId: string | null; fileName: string; contentType: string; blocked: boolean }[];
  channelAccountId?: string | null;
  from?: string | null;
  to?: string[];
  authentication?: unknown;
}

interface ThreadRow {
  conversation_id: string;
  contact_id: string;
  channel_account_id: string | null;
  agent_id: string | null;
  handed_to: string | null;
  state: 'agent' | 'person' | 'goal';
  log_id: string | null;
  last_inbound_at: Date | null;
  last_agent_at: Date | null;
  handed_back_at: Date | null;
  follow_ups_sent: number;
  version: string;
}

interface WorkRow {
  id: string;
  kind: 'reply' | 'follow-up' | 'rest' | 'outbound' | 'booking-text';
  conversation_id: string | null;
  contact_id: string | null;
  message_id: string | null;
  done_at: Date | null;
  agent_id: string | null;
  channel_account_id: string | null;
  purpose: string | null;
  data: { callId?: string; body?: string } | null;
}

export async function queueOutbound(db: ClientBase, place: Place, w: { id: string; agentId: string; contactId: string; channelAccountId: string; purpose: string | null; at: number }): Promise<void> {
  await db.query(
    `INSERT INTO ai_agent_work (sub_account_id, account_id, id, kind, contact_id, agent_id, channel_account_id, purpose, due_at)
     VALUES ($1, $2, $3, 'outbound', $4, $5, $6, $7, to_timestamp($8 / 1000.0)) ON CONFLICT DO NOTHING`,
    [place.subAccountId, place.accountId, w.id, w.contactId, w.agentId, w.channelAccountId, w.purpose, w.at],
  );
}

export async function queueBookingText(db: ClientBase, place: Place, w: { agentId: string; contactId: string; channelAccountId: string; callId: string; bookingId: string; start: string; body: string; at: number }): Promise<void> {
  await db.query(
    `INSERT INTO ai_agent_work (sub_account_id, account_id, id, kind, contact_id, agent_id, channel_account_id, data, due_at)
     VALUES ($1, $2, $3, 'booking-text', $4, $5, $6, $7, to_timestamp($8 / 1000.0)) ON CONFLICT DO NOTHING`,
    [place.subAccountId, place.accountId, stableId('booking-text', w.callId, w.bookingId, w.start), w.contactId, w.agentId, w.channelAccountId, JSON.stringify({ callId: w.callId, body: w.body }), w.at],
  );
}

async function fromDispatchNumber(context: ToolContext, db: ClientBase, place: Place, messageId: string): Promise<boolean> {
  const links = await listItems<{ phone: string }>(db, place, 'dispatch-link', "data->>'status' = 'linked'");
  if (links.length === 0) return false;
  const message = await context.tools.call('conversations.messages.get', { id: messageId });
  if (!message.ok) return false;
  const from = (message.data as { from: string | null }).from;
  if (from === null) return false;
  const phone = normalisePhone(from) ?? from;
  return links.some((l) => l.data.phone === phone);
}

async function threadOf(db: ClientBase, place: Place, conversationId: string): Promise<ThreadRow | undefined> {
  return one<ThreadRow>(db, 'SELECT * FROM ai_agent_threads WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3', [place.subAccountId, place.accountId, conversationId]);
}

async function queueWork(db: ClientBase, place: Place, w: { id: string; kind: WorkRow['kind']; conversationId: string; contactId: string; messageId: string | null; at: number }): Promise<void> {
  await db.query(
    `INSERT INTO ai_agent_work (sub_account_id, account_id, id, kind, conversation_id, contact_id, message_id, due_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, to_timestamp($8 / 1000.0)) ON CONFLICT DO NOTHING`,
    [place.subAccountId, place.accountId, w.id, w.kind, w.conversationId, w.contactId, w.messageId, w.at],
  );
}

async function entriesOf(context: ToolContext, conversationId: string): Promise<MessageOut[]> {
  const out: MessageOut[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const listed = await context.tools.call('conversations.messages.list', { conversationId, limit: 200, ...(cursor ? { cursor } : {}) });
    if (!listed.ok) throw new ToolError(listed.error);
    const data = listed.data as { messages: MessageOut[]; cursor: string | null };
    for (const element of data.messages) out.push(element);
    if (!data.cursor) break;
    cursor = data.cursor;
  }
  return out;
}

function transcriptOf(entries: readonly MessageOut[]): TranscriptLine[] {
  return entries
    .filter((m) => m.kind === 'message' && m.body.trim() !== '')
    .map((m) => ({ at: m.at, text: m.body, from: m.direction === 'inbound' ? ('contact' as const) : m.writtenByAi ? ('agent' as const) : ('user' as const) }))
    .slice(-40);
}

export const LINKED_RECORD_READS = ['custom-objects.get', 'records.links.list', 'custom-objects.records.get'] as const;

const LINKED_RECORDS_SHOWN = 20;

async function linkedRecordFields(context: ToolContext, contactId: string, def: Definition): Promise<Record<string, Record<string, unknown>[]>> {
  const wanted = new Map<string, string[]>();
  for (const key of def.visibleFields) {
    const field = recordField(key);
    if (field !== null) wanted.set(field.objectKey, [...(wanted.get(field.objectKey) ?? []), field.fieldKey]);
  }
  if (wanted.size === 0) return {};
  const links = await context.tools.call('records.links.list', { recordId: contactId });
  if (!links.ok) return {};
  const linked = (links.data as { links: { other: { id: string; kind: string } }[] }).links.map((l) => l.other);
  const out: Record<string, Record<string, unknown>[]> = {};
  for (const [objectKey, fieldKeys] of wanted) {
    const object = await context.tools.call('custom-objects.get', { key: objectKey });
    if (!object.ok) continue;
    const kind = (object.data as { kind: string }).kind;
    const ids = [...new Set(linked.filter((r) => r.kind === kind).map((r) => r.id))].slice(-LINKED_RECORDS_SHOWN);
    const shown: Record<string, unknown>[] = [];
    for (const id of ids) {
      const record = await context.tools.call('custom-objects.records.get', { id });
      if (!record.ok) continue;
      const values = (record.data as { fields: Record<string, unknown> }).fields;
      const visible: Record<string, unknown> = {};
      for (const key of fieldKeys) {
        const value = own(values, key);
        if (value !== undefined && value !== null) visible[key] = value;
      }
      if (Object.keys(visible).length) shown.push(visible);
    }
    if (shown.length) out[objectKey] = shown;
  }
  return out;
}

export async function contactFor(context: ToolContext, contactId: string, def: Definition, checkVisitorFields = false): Promise<PromptContact & { email: string | null; phone: string | null; addresses: string[]; visitorData: boolean }> {
  const found = await context.tools.call('contacts.get', { id: contactId });
  if (!found.ok) throw new ToolError(found.error);
  const c = found.data as Record<string, unknown> & { fields?: Record<string, unknown> };
  const fields: Record<string, unknown> = {};
  for (const key of def.visibleFields) {
    if (isRecordField(key)) continue;
    const value = Object.hasOwn(c, key) ? c[key] : own(c.fields, key);
    if (value !== undefined && value !== null) fields[key] = value;
  }
  const marked = checkVisitorFields ? await visitorFieldsOf(dbOf(context), placeOf(context.tenant), c) : new Set<string>();
  const visitorData = ['firstName', 'timeZone', ...Object.keys(fields)].some((key) => visitorMergeField(c, marked, `record.${key}`));
  Object.assign(fields, await linkedRecordFields(context, contactId, def));
  return {
    visitorData,
    firstName: typeof c['firstName'] === 'string' ? c['firstName'] : null,
    timeZone: typeof c['timeZone'] === 'string' ? c['timeZone'] : null,
    fields,
    email: typeof c['email'] === 'string' ? c['email'] : null,
    phone: typeof c['phone'] === 'string' ? c['phone'] : null,
    addresses: ownAddresses(c),
  };
}

function ownAddresses(c: Record<string, unknown>): string[] {
  const values = (key: string) => (Array.isArray(c[key]) ? (c[key] as unknown[]) : []).map((v) => (v !== null && typeof v === 'object' ? (v as { value?: unknown }).value : undefined));
  const member = typeof c['id'] === 'string' ? `member-${c['id']}` : undefined;
  return [c['email'], c['phone'], ...values('emails'), ...values('phones'), ...values('handles'), member].filter((v): v is string => typeof v === 'string' && v !== '');
}

export interface AgentCalls {
  model: (request: Record<string, unknown>) => Promise<CallResult>;
  run: (tool: string, input: unknown, operationId?: string) => Promise<CallResult>;
  op: (...parts: unknown[]) => string;
  proven: (by: NonNullable<TenantContext['contactProven']>) => void;
}

export function agentCalls(runtime: Runtime, tenant: TenantContext, key: string): AgentCalls {
  let seq = 0;
  let asked = 0;
  let as = tenant;
  const op = (...parts: unknown[]) => `agent.${createHash('sha256').update(JSON.stringify([key, ...parts])).digest('hex').slice(0, 48)}`;
  const call = (tool: string, input: unknown, operationId: string) => runtime.run(tool, input, { tenant: as, surface: 'workflow', operationId });
  return {
    op,
    model: (request) => call(GATEWAY_TOOL, request, op('model', ++asked, request)),
    run: (tool, input, operationId) => call(tool, input, operationId ?? op(++seq, tool, input)),
    proven: (by) => {
      as = { ...tenant, contactProven: by };
    },
  };
}

export const TURN_AGAIN: OutsideOptions = { again: 'kept-answers' };

function modelPort(ask: (request: Record<string, unknown>) => Promise<CallResult>, agent: { id: string; name: string }, turnId: string, maxCalls: number): TurnPorts['model'] {
  return async (messages, tools, files) => {
    const asked = await ask({
      feature: 'live-agents',
      messages,
      ...(tools.length ? { tools } : {}),
      ...(files.length ? { files } : {}),
      agent: { kind: 'live-ai-agent', id: agent.id, name: agent.name },
      turn: { id: turnId, maxCalls },
    });
    if (!asked.ok) throw new ToolError(asked.error);
    const data = asked.data as { reply: ModelReply; usage: { cost: Money | null } };
    return { reply: data.reply, cost: data.usage.cost };
  };
}

function checkPort(ask: (request: Record<string, unknown>) => Promise<CallResult>, agent: { id: string; name: string }, turnId: string): NonNullable<TurnPorts['check']> {
  return async (messages, schema) => {
    const asked = await ask({
      feature: 'live-agents',
      messages,
      responseSchema: schema,
      agent: { kind: 'live-ai-agent', id: agent.id, name: agent.name },
      turn: { id: `${turnId}:check`, maxCalls: 1 },
    });
    if (!asked.ok) throw new ToolError(asked.error);
    const data = asked.data as { reply: ModelReply; usage: { cost: Money | null } };
    return { text: data.reply.kind === 'text' ? data.reply.text : null, cost: data.usage.cost };
  };
}

export function registryCall(tool: string, input: Record<string, unknown>, connectors: ReadonlySet<string>): { tool: string; input: Record<string, unknown> } {
  if (connectors.has(tool)) return { tool: CONNECTOR_CALL, input: { name: tool, input } };
  if (tool.startsWith('http.')) return { tool: 'live-ai-agents.http.call', input: { key: tool.slice(5), params: input } };
  if (tool.startsWith('text.')) return { tool: 'live-ai-agents.text.send', input: { ...input, key: tool.slice(5) } };
  return { tool, input };
}

function agentRun(calls: AgentCalls, connectors: ReadonlySet<string>): TurnPorts['run'] {
  return async (tool, input) => {
    const asked = registryCall(tool, input, connectors);
    const r = await calls.run(asked.tool, asked.input);
    return r.ok ? { ok: true, data: r.data } : { ok: false, error: { code: r.error.code, message: refusalForModel(r.error) } };
  };
}

function refusedByChannel(error: { code: string; fields?: readonly { path: string }[] }): boolean {
  return error.code === 'invalid_input' && (error.fields ?? []).some((f) => f.path === 'channelAccountId');
}

export type TestCall = (context: ToolContext, agentId: string, contactId: string, direction: 'inbound' | 'outbound', onPhone?: boolean) => Promise<{ room: { name: string; token: string; url?: string } | null; logEntryId: string }>;

export interface RuntimeDeps {
  runtime: () => Runtime | null;
  servers: readonly McpServerSpec[];
  testCall?: TestCall;
  switchedOff?: (place: Place) => Promise<boolean>;
  model?: string;
}

async function connectorSpecs(db: ClientBase, place: Place, agentId: string, servers: readonly McpServerSpec[]): Promise<ModelToolSpec[]> {
  return connectedSpecs(db, place, { kind: 'live-ai-agent', agentId }, servers);
}

export function runtimeTools(deps: RuntimeDeps): AnyTool[] {
  const inbound = aiTool({
    name: 'live-ai-agents.inbound',
    title: 'Hand a message to the AI agent that answers it',
    description:
      "For the platform's event relay only: a message a Contact wrote to a Channel account a published AI agent answers (or in a conversation handed to one) waits as that agent's next turn.",
    input: EventJobInput,
    output: z.object({ queued: z.boolean() }),
    tables: ['ai_agent_threads', 'ai_agent_work', 'ai_agent_texts'],
    actionClass: 'irreversible',
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    copy: NOT_COPIED,
    onEvents: ['conversations.message.received'],
    platformCalls: ['conversations.list', 'conversations.messages.get', 'channel-accounts.list', 'channel-accounts.get'],
    examples: [{ eventId: EXAMPLE, type: 'conversations.message.received', recordKind: 'contact', recordId: EXAMPLE }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = () => kept(context, { queued: false });
      if (input.recordKind !== 'contact' || input.recordId === null) return none();
      const contactId = input.recordId;
      const listed = await context.tools.call('conversations.list', { filter: { contactId }, limit: 20 });
      if (!listed.ok) return none();
      const conversations = (listed.data as { conversations: ConversationOut[] }).conversations
        .filter((c) => c.lastMessage?.direction === 'inbound')
        .sort((a, b) => (b.lastMessage?.at ?? '').localeCompare(a.lastMessage?.at ?? ''));
      const conversation = conversations[0];
      if (!conversation?.lastMessage) return none();
      await markReplied(context, db, place, contactId, conversation.lastMessage.id);
      if (await fromDispatchNumber(context, db, place, conversation.lastMessage.id)) return none();
      if (conversation.channel === 'live-chat') {
        const rules = await widgetRules(context, conversation.channelAccountId);
        if (rules !== null && rules.agentMode === 'outside-hours' && rules.officeHours !== null && isOpen(rules.officeHours, context.now())) return none();
      }
      const thread = await threadOf(db, place, conversation.id);
      let agentId: string | null = null;
      if (thread?.handed_to) {
        const handed = await one<{ id: string }>(db, 'SELECT id FROM ai_agents WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL AND live_version IS NOT NULL', [
          place.subAccountId,
          place.accountId,
          thread.handed_to,
        ]);
        agentId = handed?.id ?? null;
      }
      if (agentId === null) {
        let accounts = conversation.channelAccountId === null ? [] : [conversation.channelAccountId];
        if (accounts.length === 0 && conversation.channel === 'email') {
          const email = await context.tools.call('channel-accounts.list', { channel: 'email' });
          if (email.ok) accounts = (email.data as { channelAccounts: { id: string }[] }).channelAccounts.map((a) => a.id);
        }
        const on = await answering(db, place, accounts, null);
        const live = await rows<{ id: string }>(db, 'SELECT id FROM ai_agents WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND live_version IS NOT NULL AND deleted_at IS NULL', [
          place.subAccountId,
          place.accountId,
          on.map((a) => a.id),
        ]);
        agentId = live[0]?.id ?? null;
      }
      if (agentId === null) return none();
      await db.query(
        `INSERT INTO ai_agent_threads (sub_account_id, account_id, conversation_id, contact_id, channel_account_id, agent_id, last_inbound_at, follow_ups_sent)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 0)
         ON CONFLICT (sub_account_id, account_id, conversation_id) DO UPDATE SET agent_id = EXCLUDED.agent_id, contact_id = EXCLUDED.contact_id,
           channel_account_id = coalesce(EXCLUDED.channel_account_id, ai_agent_threads.channel_account_id), last_inbound_at = EXCLUDED.last_inbound_at, follow_ups_sent = 0`,
        [place.subAccountId, place.accountId, conversation.id, contactId, conversation.channelAccountId, agentId, conversation.lastMessage.at],
      );
      await cancelEvents(db, followUpKey(conversation.id));
      await queueWork(db, place, { id: input.eventId, kind: 'reply', conversationId: conversation.id, contactId, messageId: conversation.lastMessage.id, at: context.now() });
      return kept(context, { queued: true });
    },
  });

  const due = (name: string, kind: 'follow-up' | 'rest', title: string) =>
    aiTool({
      name,
      title,
      description: `For the platform's timers only: a conversation's ${kind === 'rest' ? 'summary, once it has rested' : 'follow-up, after the silence its agent waits'} waits as the agent's next turn.`,
      input: DueEvent,
      output: z.object({ queued: z.boolean() }),
      tables: ['ai_agent_work'],
      actionClass: 'irreversible',
      principals: ['system'],
      permission: { module: MODULE, action: 'view' },
      copy: NOT_COPIED,
      examples: [{ eventId: EXAMPLE, type: `live-ai-agents.${kind}`, recordKind: 'conversation', recordId: EXAMPLE, data: { conversationId: EXAMPLE }, activityId: null, occurredAt: '2027-01-04T09:00:00.000Z' }],
      handler: async (input, context) => {
        const db = dbOf(context);
        const place = placeOf(context.tenant);
        const conversationId = typeof input.data['conversationId'] === 'string' ? input.data['conversationId'] : null;
        if (!(await takeDue(db, input.eventId))) return kept(context, { queued: false });
        if (conversationId === null || (kind === 'follow-up' && input.missed === true)) return kept(context, { queued: false });
        const thread = await threadOf(db, place, conversationId);
        if (!thread || thread.agent_id === null) return kept(context, { queued: false });
        await queueWork(db, place, { id: input.eventId, kind, conversationId, contactId: thread.contact_id, messageId: null, at: context.now() });
        return kept(context, { queued: true });
      },
    });

  const erased = aiTool({
    name: 'live-ai-agents.contacts.erased',
    title: "Blank an erased Contact's conversations in agents' logs",
    description: "For the platform's event relay only: once a Contact is erased, their transcripts, recordings and summaries in every AI agent's log are blank, and so are the number and words of the agents' texts to them (one held is never sent); what each cost stays.",
    input: EventJobInput,
    output: z.object({ blanked: z.number().int() }),
    tables: ['ai_agent_log', 'ai_agent_texts'],
    actionClass: 'irreversible',
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    copy: NOT_COPIED,
    onEvents: ['contacts.erased'],
    platformCalls: [ERASURE_READ],
    examples: [{ eventId: EXAMPLE, type: 'contacts.erased', recordKind: 'contact', recordId: EXAMPLE }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.recordId === null) return kept(context, { blanked: 0 });
      if (!(await erasedHere(context, 'live-ai-agents.contacts.erased', { eventId: input.eventId, recordId: input.recordId }))) return kept(context, { blanked: 0 });
      const done = await db.query(
        `UPDATE ai_agent_log SET erased = true, summary = NULL, recording = NULL, heard = NULL,
                transcript = coalesce((SELECT jsonb_agg(jsonb_set(t, '{text}', '""'::jsonb)) FROM jsonb_array_elements(transcript) t), '[]'::jsonb),
                tool_calls = coalesce((SELECT jsonb_agg(c - 'input' - 'result' || '{"input": null, "result": null}'::jsonb) FROM jsonb_array_elements(tool_calls) c), '[]'::jsonb),
                knowledge = '[]'::jsonb
          WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND NOT erased`,
        [place.subAccountId, place.accountId, input.recordId],
      );
      await forgetTexts(db, place, input.recordId);
      return kept(context, { blanked: done.rowCount ?? 0 });
    },
  });

  const health = aiTool({
    name: 'live-ai-agents.channel-health',
    title: 'Say when an AI agent cannot answer on a Channel account',
    description:
      "For the platform's event relay only: when a Channel account an AI agent answers is disconnected, Needs attention says which agent cannot reply there and offers to reconnect it (to Users who may); once it is connected again the item goes.",
    input: EventJobInput,
    output: z.object({ agents: z.number().int() }),
    tables: ['ai_agents'],
    actionClass: 'irreversible',
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    copy: NOT_COPIED,
    onEvents: ['channel-accounts.disconnected', 'channel-accounts.reconnected'],
    platformCalls: ['channel-accounts.get'],
    examples: [{ eventId: EXAMPLE, type: 'channel-accounts.disconnected', recordKind: 'channel-account', recordId: EXAMPLE }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.recordId === null) return kept(context, { agents: 0 });
      const read = await context.tools.call('channel-accounts.get', { id: input.recordId });
      if (!read.ok) return kept(context, { agents: 0 });
      const account = read.data as { id: string; channel: string; name: string; address: string | null; status: string };
      const agents = await answering(db, place, [account.id], null);
      if (agents.length === 0) return kept(context, { agents: 0 });
      const how = CHANNEL_WORDS[account.channel] ?? account.channel;
      for (const agent of agents) {
        const key = `ai-channel:${agent.id}:${account.id}`;
        if (account.status !== 'disconnected') {
          context.activity.event({ type: 'live-ai-agents.channel.back', schemaVersion: 1, data: { agentId: agent.id, channelAccountId: account.id, attentionResolved: key } });
          continue;
        }
        const number = (account.channel === 'sms' || account.channel === 'mms') && account.address !== null;
        context.activity.event({
          type: 'live-ai-agents.channel.down',
          schemaVersion: 1,
          data: {
            agentId: agent.id,
            channelAccountId: account.id,
            attention: {
              key,
              kind: 'live-ai-agent',
              title: `${agent.name} cannot reply by ${how}`,
              detail: `${account.name} was disconnected, so ${agent.name} cannot answer messages there. Reconnect it and ${agent.name} answers again.`,
              about: { kind: 'live-ai-agent', id: agent.id },
              fix: number
                ? { label: `Reconnect ${account.name}`, tool: 'channel-accounts.connect', input: { channel: account.channel, name: account.name, credentials: { number: account.address, numberId: account.id } }, url: null }
                : { label: `Reconnect ${account.name}`, tool: null, input: null, url: null },
              right: { module: 'conversations', action: 'manage-settings' },
            },
          },
        });
      }
      return { agents: agents.length };
    },
  });

  const turn = aiTool({
    name: TURN_TOOL,
    title: 'Run a Live AI agent turn',
    description:
      "For the agent runner only, as the Live AI agent itself: answers the Contact's message (or writes the follow-up or summary that came due) in the conversation it answers, from its live version, through the tools its author picked.",
    input: z.object({ workId: Id }),
    output: z.object({ replied: z.boolean(), reason: z.string().nullable(), logEntryId: Id.nullable() }),
    tables: ['ai_agent_threads', 'ai_agent_log', 'ai_agent_gaps', 'ai_agent_work'],
    actionClass: 'irreversible',
    principals: ['live-ai-agent'],
    permission: { module: MODULE, action: 'create' },
    copy: NOT_COPIED,
    includes: ['conversations.messages.list', 'conversations.get', 'contacts.get', 'calendars.get', ...LINKED_RECORD_READS, 'custom-values.list', BUSINESS_HOURS_READ, 'records.files.content', 'channel-accounts.get'],
    examples: [{ workId: EXAMPLE }],
    handler: async (input, context) => {
      const runtime = deps.runtime();
      if (runtime === null) throw new ToolError({ code: 'internal', message: 'The agent runner has no runtime.' });
      return runAgentTurn(context, runtime, input.workId, deps);
    },
  });

  const test = aiTool({
    name: 'live-ai-agents.test',
    notShownOnce: ['room.token'] ,
    title: 'Test an AI agent',
    description:
      "The test console: runs the agent's draft as if the chosen Contact wrote (or, with voice on, called in, or was called by the agent: direction outbound, run as a placed call is; with onPhone the draft rings the Contact's own phone instead of the browser), and shows each reply, the knowledge it used and every tool call. Changes and sends are shown as what it would do and never made. Charged like any AI use, and kept in the agent's log marked as a test. Pass the sessionId to go on.",
    input: z.object({
      id: Id,
      contactId: Id,
      mode: z.enum(['chat', 'voice']).default('chat'),
      direction: z.enum(['inbound', 'outbound']).default('inbound'),
      onPhone: z.boolean().optional(),
      message: z.string().max(4_000).optional(),
      sessionId: Id.optional(),
    }),
    output: z.object({
      sessionId: Id,
      mode: z.enum(['chat', 'voice']),
      replies: z.array(z.string()),
      toolCalls: z.array(ToolCall),
      knowledge: z.array(KnowledgeUsedOut),
      room: z.object({ name: z.string(), token: z.string(), url: z.string().optional() }).nullable(),
      logEntryId: Id,
    }),
    tables: ['ai_agent_log'],
    actionClass: 'irreversible',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'manage-settings' },
    copy: NOT_COPIED,
    spends: { estimate: (input, price) => estimateAt(price, [input.mode === 'voice' ? [VOICE_ITEM, VOICE_BLOCK_MINUTES] : ['ai', 1]], REPLY_ESTIMATE) },
    includes: [GATEWAY_TOOL, 'contacts.get', 'calendars.get', ...LINKED_RECORD_READS, 'custom-values.list', 'knowledge-bases.search', 'calendars.slots.list', 'calendars.bookings.list', 'calls.start'],
    calls: [GATEWAY_TOOL, 'knowledge-bases.search', CONNECTOR_CALL],
    examples: [{ id: EXAMPLE, contactId: EXAMPLE, message: 'Can I get a quote?' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const agent = await loadAgent(db, place, input.id, 'model');
      const def = agent.draft;
      if (input.mode === 'voice' && !def.voice?.on) throw invalid('mode', `Voice is off for ${agent.name}; turn it on to test a call.`);
      const contact = await contactFor(context, input.contactId, def);
      if (input.mode === 'voice') {
        if (deps.testCall === undefined) throw new ToolError({ code: 'internal', message: 'Voice rooms are not set up on this server, so no test call can start.' });
        const call = await deps.testCall(context, agent.id, input.contactId, input.direction, input.onPhone === true);
        context.activity.event({ type: 'live-ai-agents.tested', schemaVersion: 1, data: { agentId: agent.id, logEntryId: call.logEntryId } });
        return { sessionId: call.logEntryId, mode: input.mode, replies: [], toolCalls: [], knowledge: [], room: call.room, logEntryId: call.logEntryId };
      }
      let previous: LogRow | undefined;
      if (input.sessionId !== undefined) {
        previous = await one<LogRow>(db, 'SELECT * FROM ai_agent_log WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND agent_id = $4 AND test', [place.subAccountId, place.accountId, input.sessionId, agent.id]);
        if (!previous) throw invalid('sessionId', 'No such test session for this agent.');
      }
      const said = input.message ?? '';
      const at = new Date(context.now()).toISOString();
      const opening = previous === undefined && def.greeting ? def.greeting : null;
      const handedOver = (previous?.tool_calls ?? []).some((c) => c.tool === 'live-ai-agents.handoff' && c.outcome !== 'refused') || (previous?.handoffs.length ?? 0) > 0;
      if (handedOver || !said.trim()) {
        const tx = dbOf(context);
        const logEntryId = await openEntry(tx, place, { ...(previous ? { id: previous.id } : {}), agentId: agent.id, kind: 'conversation', test: true, contactId: input.contactId, conversationId: null, version: null, at: context.now() });
        const lines = [...(opening ? [{ at, from: 'agent' as const, text: opening }] : []), ...(said.trim() ? [{ at, from: 'contact' as const, text: said }] : [])];
        if (lines.length > 0) await appendEntry(tx, place, logEntryId, { transcript: lines, toolCalls: [], knowledge: [], cost: null, language: said ? languageOf(said) : null });
        context.activity.event({ type: 'live-ai-agents.tested', schemaVersion: 1, data: { agentId: agent.id, logEntryId } });
        return { sessionId: logEntryId, mode: input.mode, replies: opening ? [opening] : [], toolCalls: [], knowledge: [], room: null, logEntryId };
      }
      const lines: TranscriptLine[] = [...(previous?.transcript ?? []), ...(opening ? [{ from: 'agent' as const, text: opening, at }] : []), { from: 'contact' as const, text: said, at }];
      const prompt = await filledPrompt(context, def, contact);
      const messages: ModelMessage[] = [{ role: 'system', content: systemPrompt({ name: agent.name, def, prompt, contact, channel: 'chat', liveChat: false, clock: await agentClock(context, def), profile: await businessProfile(context) }) }, ...transcriptMessages(lines)];
      const sessionId = previous?.id ?? undefined;
      const runtime = deps.runtime();
      const registry = runtime?.registry ?? null;
      const connected = await connectorSpecs(db, place, agent.id, deps.servers);
      const connectors = new Set(connected.map((c) => c.name));
      const turnId = `test:${input.sessionId ?? context.activity.entryId}:${lines.length}`;
      const asAgent = agentTenant(context.tenant.accountId, place.subAccountId, agent.id, agent.permissionVersion, input.contactId);
      const result = await context.outside((tools: ToolCaller) =>
        runTurn(
          { agent: { id: agent.id, name: agent.name }, definition: def, contactId: input.contactId, conversationId: null, timeZone: contact.timeZone, liveChat: false, unverified: null, messages, files: [], tools: [...(registry === null ? [] : offeredTools(registry, def, false)), ...connected], connectors, maxCalls: TURN_CALLS, now: context.now(), booked: bookedIn(previous?.tool_calls ?? []) },
          {
            dryRun: true,
            model: modelPort((request) => tools.call(GATEWAY_TOOL, request), agent, turnId, TURN_CALLS),
            check: checkPort((request) => tools.call(GATEWAY_TOOL, request), agent, turnId),
            run: async (tool, toolInput) => {
              if (runtime === null) return { ok: false, error: { code: 'internal', message: 'No runtime to run the agent through.' } };
              const asked = registryCall(tool, toolInput, connectors);
              const r = await runtime.run(asked.tool, asked.input, { tenant: asAgent, surface: 'workflow' });
              if (!r.ok && r.error.code === 'forbidden') return { ok: false, error: { code: 'forbidden', message: `${tool} is not among the published agent's tools yet: publish the agent to try it in a test.` } };
              return r.ok ? { ok: true, data: r.data } : { ok: false, error: { code: r.error.code, message: refusalForModel(r.error) } };
            },
          },
        ), { again: { never: 'the test console asks its model and the servers it connects under new operation ids each time, so asked again it could act twice' } },
      );
      const tx = dbOf(context);
      const logEntryId = await openEntry(tx, place, { ...(sessionId ? { id: sessionId } : {}), agentId: agent.id, kind: 'conversation', test: true, contactId: input.contactId, conversationId: null, version: null, at: context.now() });
      const reply = result.text;
      await appendEntry(tx, place, logEntryId, {
        transcript: [...(opening ? [{ at, from: 'agent' as const, text: opening }] : []), { at, from: 'contact' as const, text: said }, ...(reply ? [{ at, from: 'agent' as const, text: reply }] : [])],
        toolCalls: result.toolCalls,
        knowledge: result.knowledge,
        cost: result.cost,
        language: said ? languageOf(said) : null,
      });
      context.activity.event({ type: 'live-ai-agents.tested', schemaVersion: 1, data: { agentId: agent.id, logEntryId } });
      return { sessionId: logEntryId, mode: input.mode, replies: [...(opening ? [opening] : []), ...(reply ? [reply] : [])], toolCalls: result.toolCalls, knowledge: result.knowledge, room: null, logEntryId };
    },
  });

  const task = aiTool({
    name: TASK_TOOL,
    title: 'Take a task a workflow hands a Live AI agent',
    description:
      "For a workflow's agent step only, as the Live AI agent itself talking to the step's Contact: works on the task with the tools its author picked, then writes the Contact about it from its Channel account (SMS first), and answers each tool call, what it wrote and what it cost. That conversation is the agent's to answer from then on.",
    input: z.object({ task: z.string().trim().min(1).max(20_000) }),
    output: z.object({
      outcome: z.enum(['done', 'failed']),
      answer: z.string().nullable(),
      reason: z.string().nullable(),
      toolCalls: z.array(ToolCall),
      cost: z.object({ amountMicros: z.number().int(), currency: z.string() }).nullable(),
      conversationId: Id.nullable(),
      logEntryId: Id.nullable(),
    }),
    tables: ['ai_agent_threads', 'ai_agent_log'],
    actionClass: 'irreversible',
    undo: { none: 'What the agent sent cannot be taken back; what its tools changed is in their own entries.' },
    principals: ['live-ai-agent'],
    permission: { module: MODULE, action: 'create' },
    copy: NOT_COPIED,
    includes: ['contacts.get', 'calendars.get', ...LINKED_RECORD_READS, 'custom-values.list', 'channel-accounts.list'],
    examples: [{ task: 'Ada asked for a call back: book her one.' }],
    handler: async (input, context) => {
      const runtime = deps.runtime();
      if (runtime === null) throw new ToolError({ code: 'internal', message: 'The agent runner has no runtime.' });
      return handOff(context, runtime, deps.servers, input.task);
    },
  });

  const switchedOff = aiTool({
    name: 'live-ai-agents.feature-off',
    title: 'Stop AI agents switched off',
    description:
      "For the platform's event relay only: once AI agents are switched off in a Sub-account (by it or its Account), each of its live agents hands the conversations it answers to a person and stops (unpublished), staying stopped once they are on again until someone publishes it.",
    input: EventJobInput,
    output: z.object({ stopped: z.number().int() }),
    tables: ['ai_agents', 'ai_agent_threads', 'ai_agent_log'],
    actionClass: 'irreversible',
    undo: { none: 'A person publishes the agent again to start it.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'manage-settings' },
    copy: NOT_COPIED,
    onEvents: [AI_FEATURES_SWITCHED],
    examples: [{ eventId: EXAMPLE, type: AI_FEATURES_SWITCHED, recordKind: null, recordId: null }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const runtime = deps.runtime();
      if (runtime === null || (await deps.switchedOff?.(place)) !== true) return kept(context, { stopped: 0 });
      const live = await rows<{ id: string; permission_version: string; live_version: number }>(
        dbOf(context),
        "SELECT id, permission_version::text, live_version FROM ai_agents WHERE sub_account_id = $1 AND account_id = $2 AND status = 'live' AND live_version IS NOT NULL AND deleted_at IS NULL ORDER BY id",
        [place.subAccountId, place.accountId],
      );
      if (live.length === 0) return kept(context, { stopped: 0 });
      const threads = await rows<ThreadRow>(
        dbOf(context),
        "SELECT * FROM ai_agent_threads WHERE sub_account_id = $1 AND account_id = $2 AND state = 'agent' AND agent_id = ANY ($3::uuid[]) ORDER BY conversation_id",
        [place.subAccountId, place.accountId, live.map((a) => a.id)],
      );
      const why = 'Live AI agents were switched off here, so a person takes this conversation.';
      const handed = await context.outside(async () => {
        const out: { thread: ThreadRow; assigneeId: string | null }[] = [];
        for (const thread of threads) {
          const agent = live.find((a) => a.id === thread.agent_id);
          if (!agent) continue;
          const tenant = agentTenant(place.accountId, place.subAccountId, agent.id, Number(agent.permission_version), thread.contact_id);
          const done = await runtime.run('live-ai-agents.handoff', { conversationId: thread.conversation_id, to: 'person', reason: why }, { tenant, surface: 'workflow', operationId: `ai-off.${input.eventId}.${thread.conversation_id}`.slice(0, 200) });
          if (done.ok) out.push({ thread, assigneeId: (done.data as { assigneeId: string | null }).assigneeId });
        }
        return out;
      }, { again: 'kept-answers' });
      const db = dbOf(context);
      const now = context.now();
      for (const { thread, assigneeId } of handed) {
        const agent = live.find((a) => a.id === thread.agent_id);
        if (!agent) continue;
        const logEntryId = thread.log_id ?? (await openEntry(db, place, { agentId: agent.id, kind: 'conversation', test: false, contactId: thread.contact_id, conversationId: thread.conversation_id, version: agent.live_version, at: now }));
        await appendEntry(db, place, logEntryId, { handoffs: [{ to: assigneeId ?? 'person', at: new Date(now).toISOString() }] });
        await setThread(context, db, place, thread, { logId: logEntryId, state: 'person' });
      }
      for (const agent of live) await stopAgent(context, agent.id, deps.model ?? 'model');
      return { stopped: live.length };
    },
  });

  return [inbound, health, due(FOLLOW_UP_TOOL, 'follow-up', "Queue a conversation's follow-up"), due(REST_TOOL, 'rest', "Queue a quiet conversation's summary"), erased, turn, test, task, switchedOff];
}

const BUSINESS_HOURS_READ = 'settings.business-hours.get';

async function businessHours(context: ToolContext): Promise<BusinessHours | null> {
  const read = await context.tools.call(BUSINESS_HOURS_READ, {});
  if (!read.ok) {
    if (read.error.code === 'unknown_tool') return null;
    throw new ToolError(read.error);
  }
  const hours = BusinessHours.safeParse((read.data as { hours: unknown }).hours);
  return hours.success ? hours.data : null;
}

function personTookOver(entries: readonly MessageOut[], thread: ThreadRow): boolean {
  const since = Math.max(thread.last_agent_at?.getTime() ?? Number.POSITIVE_INFINITY, thread.handed_back_at?.getTime() ?? 0);
  return entries.some((m) => m.direction === 'outbound' && m.author?.kind === 'user' && Date.parse(m.at) > since);
}

interface Waiting {
  tell?: string;
  body: string;
  words: string;
}

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function whoWaits(context: ToolContext, db: ClientBase, place: Place, thread: ThreadRow, agentId: string, entries: readonly MessageOut[], asked: MessageOut | undefined): Promise<Waiting> {
  const body = asked?.body ?? '';
  const read = await context.tools.call('conversations.get', { id: thread.conversation_id, markRead: false });
  const assigneeId = read.ok ? ((read.data as { assigneeId: string | null }).assigneeId ?? null) : null;
  if (assigneeId !== null) return { body, words: 'It is assigned to a person, who was told of the message.' };
  const handed = (await lastHandOff(db, place, thread, agentId)).to;
  if (handed !== null && USER_ID.test(handed)) return { tell: handed, body, words: 'The person it was handed to was told of the message.' };
  const replied = [...entries].reverse().find((m) => m.direction === 'outbound' && m.author?.kind === 'user')?.author?.id ?? null;
  if (replied !== null) return { tell: replied, body, words: 'The person who took it over was told of the message.' };
  return { body, words: 'Nobody is assigned to it, so the message waits for a person in the inbox.' };
}

interface TurnAnswer {
  replied: boolean;
  reason: string | null;
  logEntryId: string | null;
}

interface Stop {
  why: string;
  until: 'it-can-answer' | 'handed-back';
}

async function runAgentTurn(context: ToolContext, runtime: Runtime, workId: string, deps: RuntimeDeps): Promise<TurnAnswer> {
  const { servers } = deps;
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const agentId = context.tenant.principal.id;
  const contactId = context.tenant.talkingTo;
  const work = await one<WorkRow>(db, 'SELECT id, kind, conversation_id, contact_id, message_id, done_at, agent_id, channel_account_id, purpose, data FROM ai_agent_work WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    workId,
  ]);
  const calls = agentCalls(runtime, context.tenant, workId);
  if (work?.kind === 'outbound' && work.conversation_id === null && work.contact_id === contactId && work.agent_id === agentId) return outboundTurn(context, calls, work);
  if (work?.kind === 'booking-text' && work.contact_id === contactId && work.agent_id === agentId) return bookingTextTurn(context, calls, work);
  if (!work || work.conversation_id === null || work.contact_id !== contactId) throw notFound();
  const conversationId = work.conversation_id;
  const thread = await threadOf(db, place, conversationId);
  const quiet = async (reason: string, waits?: Waiting): Promise<TurnAnswer> => {
    const notify = waits?.tell === undefined ? {} : { notify: { userIds: [waits.tell], kind: 'message.new', title: 'New message', body: waits.body.slice(0, 140), recordId: conversationId } };
    context.activity.event({ type: 'live-ai-agents.turn.skipped', schemaVersion: 1, data: { agentId, conversationId, reason, ...notify } });
    if (work.kind === 'reply' && thread?.agent_id === agentId && thread.log_id !== null) {
      const warning = `No reply to the customer's message: ${reason}${waits ? ` ${waits.words}` : ''}`;
      await noteOnEntry(dbOf(context), place, thread.log_id, agentId, { at: new Date(context.now()).toISOString(), kind: 'warning', warning: warning.slice(0, 500) });
    }
    return { replied: false, reason, logEntryId: thread?.log_id ?? null };
  };
  if (!thread || thread.agent_id !== agentId) return quiet('Another agent answers this conversation now.');
  const live = await liveDefinition(db, place, agentId);
  if (!live || live.version === null) return quiet('The agent is not live.');
  const def = live.def;
  const version = live.version;
  const off = await one<{ off: boolean }>(db, 'SELECT off FROM ai_agent_contacts_off WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3', [place.subAccountId, place.accountId, contactId]);
  if (off?.off === true) return quiet('AI replies are off for this Contact.');
  const now = context.now();
  const entries = await entriesOf(context, conversationId);
  const lastInbound = [...entries].reverse().find((m) => m.direction === 'inbound' && m.kind === 'message');
  const lastAgent = [...entries].reverse().find((m) => m.direction === 'outbound' && m.writtenByAi);

  if (work.kind === 'rest') return restTurn(context, calls, { agentId, name: live.name, thread, entries, workId });
  if (thread.state === 'goal') return quiet('Its goal ended its part in this conversation.');
  const asked = entries.find((m) => m.id === work.message_id) ?? lastInbound;
  if (thread.state !== 'agent') return quiet('A person took this conversation over.', work.kind === 'reply' ? await whoWaits(context, db, place, thread, agentId, entries, asked) : undefined);
  if (def.mode === 'auto' && personTookOver(entries, thread)) {
    await setThread(context, db, place, thread, { state: 'person' });
    return quiet('A person replied here, so the agent stays out until someone hands it back.', work.kind === 'reply' ? await whoWaits(context, db, place, thread, agentId, entries, asked) : undefined);
  }
  if (work.kind === 'reply' && def.outsideHours === 'silent' && !isOpen(def.workingHours ?? (await businessHours(context)), now)) return quiet('Outside its working hours: the message waits for a person.');
  if (work.kind === 'follow-up') {
    const followUps = def.followUps;
    if (followUps === null || thread.follow_ups_sent >= followUps.max) return quiet('No follow-up is due.');
    if (lastInbound && lastAgent && Date.parse(lastInbound.at) > Date.parse(lastAgent.at)) return quiet('The Contact wrote since.');
  }

  if (signedInMember(lastInbound, contactId)) calls.proven('member-sign-in');
  const known = await contactFor(context, contactId, def);
  const unverified = unverifiedSender(lastInbound, known.addresses);
  const contact = unverified === null ? known : { ...known, firstName: null, timeZone: null, fields: {} };
  const channel = lastInbound?.channel ?? entries.at(-1)?.channel ?? 'sms';
  const replyAccount = (work.kind === 'reply' ? asked : lastInbound)?.channelAccountId ?? null;
  const onAccount = replyAccount === null ? {} : { channelAccountId: replyAccount };
  const liveChat = channel === 'live-chat';
  const prompt = await filledPrompt(context, def, contact);
  const lines = transcriptOf(unverified === null ? entries : senderThread(entries, lastInbound));
  const messages: ModelMessage[] = [
    { role: 'system', content: systemPrompt({ name: live.name, def, prompt, contact, channel, liveChat, followUp: work.kind === 'follow-up', unverified, clock: await agentClock(context, def), profile: await businessProfile(context) }) },
    ...transcriptMessages(lines),
  ];
  const files: ModelFile[] = [];
  if (work.kind === 'reply' && lastInbound) {
    for (const a of lastInbound.attachments.filter((x) => x.fileId !== null && !x.blocked && /^image\/(png|jpeg|webp|gif)$/.test(x.contentType)).slice(0, 4)) {
      const read = await context.tools.call('records.files.content', { fileId: a.fileId });
      if (read.ok) {
        const f = read.data as { name: string; contentType: string; size: number; contentBase64: string };
        if (f.size <= 20 * 1024 * 1024) files.push({ name: f.name, contentType: f.contentType, contentBase64: f.contentBase64 });
      }
    }
  }
  const registry = runtime.registry;
  const connected = await connectorSpecs(db, place, agentId, servers);
  const connectors = new Set(connected.map((c) => c.name));
  const suggesting = def.mode === 'suggest' && work.kind === 'reply';
  const notice = lastAgent === undefined && liveChat ? ((await widgetRules(context, thread.channel_account_id))?.aiNotice?.trim() || null) : null;
  const handed = await lastHandOff(db, place, thread, agentId);
  const booked = thread.log_id === null ? [] : bookedIn((await one<{ tool_calls: ToolOutcome[] }>(db, 'SELECT tool_calls FROM ai_agent_log WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, thread.log_id]))?.tool_calls ?? []);

  type Done = { kind: 'answered'; result: TurnResult; replied: boolean } | { kind: 'stopped'; stop: Stop; byGateway: boolean; over: HandOver | null };
  const done = await context.outside(async (): Promise<Done> => {
    let result: TurnResult;
    try {
      result = await runTurn(
        { agent: { id: agentId, name: live.name }, definition: def, contactId, conversationId, timeZone: contact.timeZone, liveChat, unverified, toolOf: (name) => registry.get(name), messages, files, tools: [...offeredTools(registry, def, liveChat), ...connected], connectors, maxCalls: TURN_CALLS, now: context.now(), booked },
        { dryRun: false, model: modelPort(calls.model, { id: agentId, name: live.name }, workId, TURN_CALLS), check: checkPort(calls.model, { id: agentId, name: live.name }, workId), run: agentRun(calls, connectors) },
      );
    } catch (error) {
      const stop = stoppedBy(error);
      if (stop === null) throw error;
      const over = work.kind === 'reply' ? await handOver(calls, { conversationId, stop, handed, operationId: calls.op('stopped'), takeMessage: liveChat }) : null;
      return { kind: 'stopped', stop, byGateway: true, over };
    }

    if (result.text === null || result.text.trim() === '') return { kind: 'answered', result, replied: false };
    const opening = lastAgent === undefined && def.greeting ? `${def.greeting}\n\n` : '';
    const body = forChannel(`${notice !== null && suggesting ? `${notice}\n\n` : ''}${opening}${result.text}`, channel);
    const sources = [...new Map(result.knowledge.map((k) => [k.sourceId, { kind: 'knowledge-base', id: k.sourceId, title: k.title.slice(0, 300) }])).values()].slice(0, 50);
    const ai = { agent: { name: live.name, version }, sources, tools: [...new Set(result.toolCalls.filter((c) => c.outcome === 'done').map((c) => c.tool))].slice(0, 50), cost: result.cost ?? { amountMicros: 0, currency: 'USD' } };
    if (notice !== null && !suggesting) {
      const told = await calls.run('conversations.send', { conversationId, ...onAccount, body: notice, ai }, calls.op('notice', notice));
      if (!told.ok && !refusedByChannel(told.error)) throw new ToolError(told.error);
    }
    const sent = suggesting
      ? await calls.run('conversations.drafts.save', { conversationId, body }, calls.op('draft', body))
      : await calls.run(
          'conversations.send',
          { conversationId, ...onAccount, body, ai, ...(result.buttons.length ? { buttons: result.buttons } : {}), ...(work.kind === 'follow-up' && def.followUps ? { purpose: def.followUps.purpose } : {}) },
          calls.op('reply', body),
        );
    if (!sent.ok) {
      if (work.kind === 'reply' && refusedByChannel(sent.error)) {
        const stop: Stop = { why: sent.error.message, until: 'handed-back' };
        return { kind: 'stopped', stop, byGateway: false, over: await handOver(calls, { conversationId, stop, handed, operationId: calls.op('refused-reply') }) };
      }
      throw new ToolError(sent.error);
    }
    return { kind: 'answered', result, replied: def.mode !== 'suggest' || work.kind !== 'reply' };
  }, TURN_AGAIN);

  if (done.kind === 'stopped') {
    if (done.over === null) return quiet(done.stop.why);
    const out = await keepHandOver(context, { agentId, version, thread, stop: done.stop, now, handed, over: done.over });
    if (done.byGateway && done.stop.until === 'handed-back' && (await deps.switchedOff?.(place)) === true) await stopAgent(context, agentId, deps.model ?? 'model');
    return out;
  }
  const { result, replied } = done;
  const tx = dbOf(context);

  const logId = (await threadOf(tx, place, conversationId))?.log_id ?? thread.log_id;
  const mine = logId === null ? undefined : await one<{ id: string }>(tx, 'SELECT id FROM ai_agent_log WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND agent_id = $4 AND contact_id IS NOT DISTINCT FROM $5::uuid', [place.subAccountId, place.accountId, logId, agentId, contactId]);
  const logEntryId = mine?.id ?? (await openEntry(tx, place, { agentId, kind: 'conversation', test: false, contactId, conversationId, version, at: now }));
  const at = new Date(now).toISOString();
  const newLines = work.kind === 'reply' ? lines.filter((l) => l.from === 'contact' && (lastAgent === undefined || Date.parse(l.at) > Date.parse(lastAgent.at))) : [];
  const goals: { kind: string; at: string }[] = [];
  for (const goal of def.instructions.goals) {
    const reached = (goal.kind === 'booking' && result.booked) || (goal.kind === 'email' && result.fieldsSet.includes('email')) || (goal.kind === 'phone' && result.fieldsSet.includes('phone')) || (goal.kind === 'field' && goal.field !== undefined && result.fieldsSet.includes(goal.field));
    if (reached) goals.push({ kind: goal.kind, at });
  }
  await appendEntry(tx, place, logEntryId, {
    transcript: [...newLines.map((l) => ({ at: l.at, from: l.from, text: l.text })), ...(result.text ? [{ at, from: 'agent' as const, text: result.text }] : [])],
    toolCalls: result.toolCalls,
    knowledge: result.knowledge,
    goals,
    handoffs: result.handoff ? [{ to: result.handoff.to, at }] : [],
    cost: result.cost,
    language: lastInbound ? languageOf(lastInbound.body) : null,
  });
  const searchedNothing = result.searches.length > 0 && result.searches.reduce((m, v) => Math.max(m, v), -Infinity) < GAP_SCORE;
  if (lastInbound && work.kind === 'reply' && (searchedNothing || DOES_NOT_KNOW.test(result.text ?? ''))) await noteGap(tx, place, agentId, lastInbound.body, now);

  const ended = goals.some((g) => def.instructions.goals.find((d) => d.kind === g.kind)?.then === 'end');
  const handedTo = result.handoff?.outcome === 'agent' ? result.handoff.to : null;
  const state: ThreadRow['state'] = result.handoff?.outcome === 'person' || result.handoff?.outcome === 'waiting' || result.handoff?.outcome === 'ticket' ? 'person' : ended ? 'goal' : 'agent';
  await setThread(context, tx, place, thread, {
    state,
    agentId: handedTo ?? agentId,
    ...(handedTo === null ? {} : { handedTo }),
    logId: logEntryId,
    ...(replied ? { lastAgentAt: now } : {}),
    followUpsSent: work.kind === 'follow-up' ? thread.follow_ups_sent + (replied ? 1 : 0) : 0,
  });
  if (replied) {
    await scheduleEvent(tx, { key: restKey(conversationId), type: 'live-ai-agents.rest', recordKind: 'conversation', recordId: conversationId, data: { conversationId }, at: new Date(now + REST_MS), now, tool: REST_TOOL });
    const followUps = def.followUps;
    const sentSoFar = work.kind === 'follow-up' ? thread.follow_ups_sent + 1 : 0;
    if (work.kind === 'follow-up') {
      context.activity.event({ type: 'live-ai-agents.followed-up', schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { agentId, contactId, conversationId, followUp: sentSoFar } });
    }
    if (followUps !== null && state === 'agent' && sentSoFar < followUps.max) {
      const silence = followUps.after[Math.min(sentSoFar, followUps.after.length - 1)];
      if (silence) await scheduleEvent(tx, { key: followUpKey(conversationId), type: 'live-ai-agents.follow-up', recordKind: 'conversation', recordId: conversationId, data: { conversationId }, at: new Date(now + silenceMs(silence)), now, tool: FOLLOW_UP_TOOL });
    } else {
      await cancelEvents(tx, followUpKey(conversationId));
    }
  }
  return { replied, reason: null, logEntryId };
}

async function stopAgent(context: ToolContext, agentId: string, model: string): Promise<void> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const before = await loadAgent(db, place, agentId, model, { lock: true });
  if (before.liveVersion === null) return;
  await saveAgent(context, db, place, before, { ...before, status: 'unpublished', liveVersion: null });
}

function stoppedBy(error: unknown): Stop | null {
  if (!(error instanceof ToolError)) return null;
  if (error.body.code === 'quota_exceeded') return { why: error.body.message, until: 'it-can-answer' };
  if (error.body.code === 'forbidden') return { why: error.body.message, until: 'handed-back' };
  return null;
}

interface HandedSince {
  entryId: string | null;
  since: boolean;
  to: string | null;
}

async function lastHandOff(db: ClientBase, place: Place, thread: ThreadRow, agentId: string): Promise<HandedSince> {
  const entry =
    thread.log_id === null
      ? undefined
      : await one<{ id: string; handoffs: LogRow['handoffs'] }>(db, 'SELECT id, handoffs FROM ai_agent_log WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND agent_id = $4', [
          place.subAccountId,
          place.accountId,
          thread.log_id,
          agentId,
        ]);
  const last = entry?.handoffs.at(-1);
  return { entryId: entry?.id ?? null, since: last !== undefined && Date.parse(last.at) >= (thread.last_agent_at?.getTime() ?? 0), to: last?.to ?? null };
}

type HandOver = { handed: true; assigneeId: string | null } | { handed: false; reason: string };

async function handOver(calls: AgentCalls, o: { conversationId: string; stop: Stop; handed: HandedSince; operationId: string; takeMessage?: boolean }): Promise<HandOver> {
  if (o.handed.since) return { handed: false, reason: o.stop.why };
  const done = await calls.run('live-ai-agents.handoff', { conversationId: o.conversationId, to: 'person', reason: o.stop.why.slice(0, 1_000) }, o.operationId);
  if (!done.ok) {
    if (done.error.code === 'internal' || done.error.code === 'operation_in_progress') throw new ToolError(done.error);
    return { handed: false, reason: `${o.stop.why} It could not hand the conversation to a person: ${done.error.message}` };
  }
  if (o.takeMessage === true) {
    const said = await calls.run('conversations.send', { conversationId: o.conversationId, body: TAKE_A_MESSAGE }, `${o.operationId}.message`.slice(0, 200));
    if (!said.ok && (said.error.code === 'internal' || said.error.code === 'operation_in_progress')) throw new ToolError(said.error);
  }
  return { handed: true, assigneeId: (done.data as { assigneeId: string | null }).assigneeId };
}

async function keepHandOver(context: ToolContext, o: { agentId: string; version: number | null; thread: ThreadRow; stop: Stop; now: number; handed: HandedSince; over: HandOver }): Promise<TurnAnswer> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const { thread, over } = o;
  if (!over.handed) {
    context.activity.event({ type: 'live-ai-agents.turn.skipped', schemaVersion: 1, data: { agentId: o.agentId, conversationId: thread.conversation_id, reason: over.reason } });
    return { replied: false, reason: over.reason, logEntryId: o.handed.entryId };
  }
  const logEntryId = o.handed.entryId ?? (await openEntry(db, place, { agentId: o.agentId, kind: 'conversation', test: false, contactId: thread.contact_id, conversationId: thread.conversation_id, version: o.version, at: o.now }));
  await appendEntry(db, place, logEntryId, { handoffs: [{ to: over.assigneeId ?? 'person', at: new Date(o.now).toISOString() }] });
  await setThread(context, db, place, thread, { logId: logEntryId, ...(o.stop.until === 'handed-back' ? { state: 'person' as const } : {}) });
  return { replied: false, reason: o.stop.why, logEntryId };
}

async function outboundTurn(context: ToolContext, calls: AgentCalls, work: WorkRow): Promise<TurnAnswer> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const agentId = context.tenant.principal.id;
  const contactId = work.contact_id ?? '';
  const channelAccountId = work.channel_account_id ?? '';
  const quiet = (reason: string): TurnAnswer => {
    context.activity.event({ type: 'live-ai-agents.turn.skipped', schemaVersion: 1, data: { agentId, contactId, reason } });
    return { replied: false, reason, logEntryId: null };
  };
  const live = await liveDefinition(db, place, agentId);
  if (!live || live.version === null) return quiet('The agent is not live.');
  const def = live.def;
  const off = await one<{ off: boolean }>(db, 'SELECT off FROM ai_agent_contacts_off WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3', [place.subAccountId, place.accountId, contactId]);
  if (off?.off === true) return quiet('AI replies are off for this Contact.');
  const accounts = await context.tools.call('channel-accounts.list', {});
  const account = accounts.ok ? (accounts.data as { channelAccounts: { id: string; channel: string }[] }).channelAccounts.find((a) => a.id === channelAccountId) : undefined;
  const channel = account?.channel ?? 'sms';
  const contact = await contactFor(context, contactId, def);
  const prompt = await filledPrompt(context, def, contact);
  const messages: ModelMessage[] = [
    { role: 'system', content: systemPrompt({ name: live.name, def, prompt, contact, channel: CHANNEL_WORDS[channel] ?? channel, liveChat: false, clock: await agentClock(context, def), profile: await businessProfile(context) }) },
    { role: 'user', content: 'The business enrolled this customer with you, and you write first. Write one short, friendly opening message that says who you write for and why, and invites a reply.' },
  ];
  const wrote = await context.outside(async () => {
    const { reply, cost } = await modelPort(calls.model, { id: agentId, name: live.name }, work.id, 1)(messages, [], []);
    const text = reply.kind === 'text' ? reply.text.trim() : '';
    if (text === '') return null;
    const body = forChannel(def.greeting ? `${def.greeting}\n\n${text}` : text, channel);
    const sent = await calls.run('conversations.send', { contactId, channelAccountId, body, ...(work.purpose === null ? {} : { purpose: work.purpose }) }, calls.op('outbound', body));
    if (!sent.ok) throw new ToolError(sent.error);
    return { text, cost, message: sent.data as { conversationId: string; status: string; statusDetail: string | null } };
  }, TURN_AGAIN);
  if (wrote === null) return quiet('The model wrote nothing to send.');
  const { text, cost, message } = wrote;
  const now = context.now();
  if (message.status === 'blocked' || message.status === 'failed') return quiet(message.statusDetail ?? `The first message was ${message.status}.`);
  const logEntryId = await takeThread(context, { agentId, version: live.version, def, contactId, channelAccountId, conversationId: message.conversationId, text, toolCalls: [], knowledge: [], cost, now });
  return { replied: true, reason: null, logEntryId };
}

async function bookingTextTurn(context: ToolContext, calls: AgentCalls, work: WorkRow): Promise<TurnAnswer> {
  const place = placeOf(context.tenant);
  const callId = work.data?.callId ?? null;
  const body = work.data?.body ?? null;
  if (callId === null || body === null || work.contact_id === null || work.channel_account_id === null) return { replied: false, reason: 'Nothing to text.', logEntryId: callId };
  const input = { contactId: work.contact_id, channelAccountId: work.channel_account_id, body };
  const sent = await context.outside(() => calls.run('conversations.send', input, calls.op('booking-text')), TURN_AGAIN);
  if (!sent.ok && sent.error.code === 'internal') throw new ToolError(sent.error);
  const message = sent.ok ? (sent.data as { status?: string; statusDetail?: string | null } | null) : null;
  const error = !sent.ok ? `The booking text was not sent: ${sent.error.message}` : message?.status === 'blocked' || message?.status === 'failed' ? `The booking text was ${message.status}: ${message.statusDetail ?? 'no reason given'}` : null;
  const db = dbOf(context);
  const at = new Date(context.now()).toISOString();
  await appendEntry(db, place, callId, { timeline: [error === null ? { at, kind: 'tool', tool: 'conversations.send', outcome: 'done' } : { at, kind: 'error', tool: 'conversations.send', error: error.slice(0, 500) }] });
  await db.query("UPDATE ai_agent_work SET data = data - 'body' WHERE sub_account_id = $1 AND account_id = $2 AND id = $3", [place.subAccountId, place.accountId, work.id]);
  return { replied: error === null, reason: error, logEntryId: callId };
}

async function takeThread(
  context: ToolContext,
  o: { agentId: string; version: number | null; def: Definition; contactId: string; channelAccountId: string; conversationId: string; text: string; toolCalls: ToolOutcome[]; knowledge: KnowledgeUsed[]; cost: Money | null; now: number },
): Promise<string> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const { agentId, conversationId, now } = o;
  const logEntryId = await openEntry(db, place, { agentId, kind: 'conversation', test: false, contactId: o.contactId, conversationId, version: o.version, at: now });
  await appendEntry(db, place, logEntryId, { transcript: [{ at: new Date(now).toISOString(), from: 'agent', text: o.text }], toolCalls: o.toolCalls, knowledge: o.knowledge, goals: [], handoffs: [], cost: o.cost, language: null });
  await db.query(
    `INSERT INTO ai_agent_threads (sub_account_id, account_id, conversation_id, contact_id, channel_account_id, agent_id, log_id, last_agent_at, follow_ups_sent)
     VALUES ($1, $2, $3, $4, $5, $6, $7, to_timestamp($8 / 1000.0), 0)
     ON CONFLICT (sub_account_id, account_id, conversation_id) DO UPDATE SET agent_id = EXCLUDED.agent_id, state = 'agent', log_id = EXCLUDED.log_id, last_agent_at = EXCLUDED.last_agent_at, version = ai_agent_threads.version + 1`,
    [place.subAccountId, place.accountId, conversationId, o.contactId, o.channelAccountId, agentId, logEntryId, now],
  );
  context.activity.change({ recordKind: THREAD_KIND, recordId: conversationId, before: null, after: json({ state: 'agent', agentId }), versionBefore: null, versionAfter: 1 });
  await scheduleEvent(db, { key: restKey(conversationId), type: 'live-ai-agents.rest', recordKind: 'conversation', recordId: conversationId, data: { conversationId }, at: new Date(now + REST_MS), now, tool: REST_TOOL });
  const silence = o.def.followUps?.after[0];
  if (silence) await scheduleEvent(db, { key: followUpKey(conversationId), type: 'live-ai-agents.follow-up', recordKind: 'conversation', recordId: conversationId, data: { conversationId }, at: new Date(now + silenceMs(silence)), now, tool: FOLLOW_UP_TOOL });
  return logEntryId;
}

export interface HandOffResult {
  outcome: 'done' | 'failed';
  answer: string | null;
  reason: string | null;
  toolCalls: ToolOutcome[];
  cost: Money | null;
  conversationId: string | null;
  logEntryId: string | null;
}

const WRITES_BY = ['sms', 'whatsapp', 'email'];

export const TASK_TOOL = 'live-ai-agents.tasks.run';

async function handOff(context: ToolContext, runtime: Runtime, servers: readonly McpServerSpec[], task: string): Promise<HandOffResult> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const contactId = context.tenant.talkingTo;
  if (contactId === undefined) throw new ToolError({ code: 'forbidden', message: 'Only a Live AI agent talking to a Contact takes a task.' });
  const o = { agentId: context.tenant.principal.id, contactId, task, key: context.operationId ?? context.activity.entryId };
  const failed = (reason: string, toolCalls: ToolOutcome[] = [], cost: Money | null = null): HandOffResult =>
    kept(context, { outcome: 'failed', answer: null, reason, toolCalls, cost, conversationId: null, logEntryId: null });
  const live = await liveDefinition(db, place, o.agentId);
  if (!live) return failed('The Live AI agent this step hands its task to is gone. Pick another and publish the workflow again.');
  if (live.version === null) return failed(`${live.name} is not live, so it cannot take the task. Publish it first.`);
  const agent = await loadAgent(db, place, o.agentId, 'model');
  const def = live.def;
  const off = await one<{ off: boolean }>(db, 'SELECT off FROM ai_agent_contacts_off WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3', [place.subAccountId, place.accountId, o.contactId]);
  if (off?.off === true) return failed(`AI replies are off for this Contact, so ${live.name} did not take the task.`);
  const listed = await context.tools.call('channel-accounts.list', {});
  const accounts = listed.ok ? (listed.data as { channelAccounts: { id: string; channel: string }[] }).channelAccounts.filter((a) => agent.channelAccountIds.includes(a.id)) : [];
  const from = WRITES_BY.flatMap((channel) => accounts.filter((a) => a.channel === channel))[0];
  if (from === undefined) return failed(`${live.name} answers on no SMS, WhatsApp or email Channel account, so it has nowhere to write to the Contact from. Put it on one first.`);
  const contact = await contactFor(context, o.contactId, def, true);
  if (contact.visitorData) return failed("The Contact details used by this Live AI agent contain website visitor data. Use an agent step with tools so a person can approve writes.");
  const prompt = await filledPrompt(context, def, contact);
  const channel = CHANNEL_WORDS[from.channel] ?? from.channel;
  const messages: ModelMessage[] = [
    { role: 'system', content: systemPrompt({ name: live.name, def, prompt, contact, channel, liveChat: false, clock: await agentClock(context, def), profile: await businessProfile(context) }) },
    {
      role: 'user',
      content: `The business's workflow hands you this task about this customer:\n${o.task}\n\nDo it with your tools. Then write the message the customer gets from you by ${channel} about it: short, friendly, and inviting a reply.`,
    },
  ];
  const connected = await connectorSpecs(db, place, agent.id, servers);
  const connectors = new Set(connected.map((c) => c.name));
  const calls = agentCalls(runtime, context.tenant, o.key);
  const done = await context.outside(async () => {
    const result = await runTurn(
      { agent: { id: agent.id, name: live.name }, definition: def, contactId: o.contactId, conversationId: null, timeZone: contact.timeZone, liveChat: false, unverified: null, messages, files: [], tools: [...offeredTools(runtime.registry, def, false), ...connected], connectors, maxCalls: TURN_CALLS, now: context.now() },
      { dryRun: false, model: modelPort(calls.model, { id: agent.id, name: live.name }, `task:${o.key}`, TURN_CALLS), check: checkPort(calls.model, { id: agent.id, name: live.name }, `task:${o.key}`), run: agentRun(calls, connectors) },
    );
    const text = result.text?.trim() ?? '';
    if (text === '') return { result, text, sent: null };
    const body = forChannel(def.greeting ? `${def.greeting}\n\n${text}` : text, from.channel);
    return { result, text, sent: await calls.run('conversations.send', { contactId: o.contactId, channelAccountId: from.id, body }, calls.op('message', body)) };
  }, TURN_AGAIN);
  const { result, text, sent } = done;
  if (sent === null) return failed(`${live.name} wrote nothing to send the Contact.`, result.toolCalls, result.cost);
  if (!sent.ok) return failed(`${live.name}'s message to the Contact was refused: ${sent.error.message}`, result.toolCalls, result.cost);
  const message = sent.data as { conversationId: string; status: string; statusDetail: string | null };
  if (message.status === 'blocked' || message.status === 'failed') return failed(message.statusDetail ?? `${live.name}'s message to the Contact was ${message.status}.`, result.toolCalls, result.cost);
  const logEntryId = await takeThread(context, {
    agentId: agent.id,
    version: live.version,
    def,
    contactId: o.contactId,
    channelAccountId: from.id,
    conversationId: message.conversationId,
    text,
    toolCalls: result.toolCalls,
    knowledge: result.knowledge,
    cost: result.cost,
    now: context.now(),
  });
  return { outcome: 'done', answer: text, reason: null, toolCalls: result.toolCalls, cost: result.cost, conversationId: message.conversationId, logEntryId };
}

async function restTurn(context: ToolContext, calls: AgentCalls, o: { agentId: string; name: string; thread: ThreadRow; entries: readonly MessageOut[]; workId: string }): Promise<TurnAnswer> {
  const place = placeOf(context.tenant);
  const logId = o.thread.log_id;
  if (logId === null) return kept(context, { replied: false, reason: 'Nothing to summarise.', logEntryId: null });
  const lines = transcriptOf(o.entries);
  const model = modelPort(calls.model, { id: o.agentId, name: o.name }, `${o.workId}:summary`, 1);
  const { reply, cost } = await context.outside(() =>
    model(
      [
        { role: 'system', content: 'Summarise this conversation between a business and its customer in two sentences: what the customer wanted and what was done.' },
        { role: 'user', content: lines.map((l) => `${l.from}: ${l.text}`).join('\n') },
      ],
      [],
      [],
    ),
    TURN_AGAIN,
  );
  const summary = reply.kind === 'text' && reply.text.trim() !== '' ? reply.text.trim() : 'A conversation with the customer.';
  await appendEntry(dbOf(context), place, logId, { summary, cost, restedAt: context.now(), ended: true });
  context.activity.event({ type: 'live-ai-agents.summarised', schemaVersion: 1, data: { agentId: o.agentId, conversationId: o.thread.conversation_id, logEntryId: logId } });
  return { replied: false, reason: null, logEntryId: logId };
}

async function setThread(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  thread: ThreadRow,
  change: { state?: ThreadRow['state']; agentId?: string; handedTo?: string; logId?: string; lastAgentAt?: number; followUpsSent?: number },
): Promise<void> {
  const current = (await one<ThreadRow>(db, 'SELECT * FROM ai_agent_threads WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 FOR UPDATE', [place.subAccountId, place.accountId, thread.conversation_id])) ?? thread;
  const version = Number(current.version) + 1;
  await db.query(
    `UPDATE ai_agent_threads SET state = coalesce($4, state), agent_id = coalesce($5, agent_id), log_id = coalesce($6, log_id),
            last_agent_at = coalesce(to_timestamp($7 / 1000.0), last_agent_at), follow_ups_sent = coalesce($8, follow_ups_sent), version = $9,
            handed_to = coalesce($10, handed_to)
      WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3`,
    [place.subAccountId, place.accountId, thread.conversation_id, change.state ?? null, change.agentId ?? null, change.logId ?? null, change.lastAgentAt ?? null, change.followUpsSent ?? null, version, change.handedTo ?? null],
  );
  context.activity.change({
    recordKind: THREAD_KIND,
    recordId: thread.conversation_id,
    before: json({ state: current.state, agentId: current.agent_id }),
    after: json({ state: change.state ?? current.state, agentId: change.agentId ?? current.agent_id }),
    versionBefore: Number(current.version),
    versionAfter: version,
  });
}

export function agentTenant(accountId: string, subAccountId: string, agentId: string, permissionVersion: number, contactId: string): TenantContext {
  return { accountId, subAccountId, principal: { kind: 'live-ai-agent', id: agentId }, permissionVersion, talkingTo: contactId };
}

export { logOut };
