// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomInt } from 'node:crypto';
import { reachOut, type Network } from '@mados/code-runtime';
import { dbOf, holdRecords, invalid, json, MOVED_SINCE, one, placeOf, rows, takeAgain, type Place } from '@mados/record-core';
import { normalisePhone } from '@mados/shared/phone';
import { VISITOR_SENDS, countVisitorSends, defineAttemptLimit, fixPage, proofSecret, ToolError, toolName, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { SETTINGS_PRINCIPALS, aiTool } from '../tools/shapes.ts';
import { Id, Instant, httpAddressProblem, readDefinition, type Definition } from './definition.ts';

const EXAMPLE = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const AGENT_ONLY = ['live-ai-agent'] as const;
const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'What an agent does in a conversation, not setup.' } as const;

export const CODE_MINUTES = 15;

export const CODE_ATTEMPTS = defineAttemptLimit({
  name: 'live-ai-agents.code',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 5, pauseMs: CODE_MINUTES * 60_000, quietMs: CODE_MINUTES * 60_000 },
  past: 'refuse',
  onPass: 'reset',
  message: 'Too many wrong codes: ask for a new code in a while.',
});

const masked = (to: string): string => (to.includes('@') ? `${to.slice(0, 1)}•••${to.slice(to.lastIndexOf('@'))}` : `•••• ${to.replace(/[^0-9]/g, '').slice(-4)}`);

function agentOf(context: ToolContext): { agentId: string; contactId: string } {
  const { principal, talkingTo } = context.tenant;
  if (principal.kind !== 'live-ai-agent' || talkingTo === undefined) throw new ToolError({ code: 'forbidden', message: 'Only a Live AI agent in a conversation does this.' });
  return { agentId: principal.id, contactId: talkingTo };
}

export async function liveDefinition(db: ClientBase, place: Place, agentId: string): Promise<{ name: string; def: Definition; version: number | null } | null> {
  const row = await one<{ name: string; draft: unknown; live_version: number | null; definition: unknown }>(
    db,
    `SELECT a.name, a.draft, a.live_version, v.definition FROM ai_agents a
       LEFT JOIN ai_agent_versions v ON v.sub_account_id = a.sub_account_id AND v.account_id = a.account_id AND v.agent_id = a.id AND v.version = a.live_version
      WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.id = $3 AND a.deleted_at IS NULL`,
    [place.subAccountId, place.accountId, agentId],
  );
  if (!row) return null;
  return { name: row.name, def: readDefinition(row.definition ?? row.draft, 'model'), version: row.live_version };
}

async function conversationOf(db: ClientBase, place: Place, agentId: string, contactId: string, given: string | undefined): Promise<string> {
  if (given !== undefined) return given;
  const row = await one<{ conversation_id: string }>(
    db,
    'SELECT conversation_id FROM ai_agent_threads WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND agent_id = $4 ORDER BY last_inbound_at DESC NULLS LAST LIMIT 1',
    [place.subAccountId, place.accountId, contactId, agentId],
  );
  if (!row) throw invalid('conversationId', 'Name the conversation.');
  return row.conversation_id;
}

export async function agentSmsLine(context: ToolContext, agentId: string): Promise<string | null> {
  const place = placeOf(context.tenant);
  const mine = await one<{ ids: string[] }>(dbOf(context), 'SELECT channel_account_ids AS ids FROM ai_agents WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, agentId]);
  if (!mine || mine.ids.length === 0) return null;
  const listed = await context.tools.call('channel-accounts.list', { channel: 'sms' });
  const from = listed.ok ? (listed.data as { channelAccounts: { id: string }[] }).channelAccounts.find((a) => mine.ids.includes(a.id)) : undefined;
  return from?.id ?? null;
}

export const TEXT_SENT_ALREADY = 'This text was already sent in this conversation; it goes again only after the person replies by text.';

const textMarker = (key: string) => `text.${key}`;

const NEVER_WENT = new Set(['blocked', 'cancelled', 'failed']);

interface TextSendResult {
  id: string;
  conversationId: string;
  status: string;
  statusDetail: string | null;
}

function unsentReason(message: TextSendResult): string | null {
  return NEVER_WENT.has(message.status) ? message.statusDetail ?? 'The text was not sent.' : null;
}

const TEXTS = new Set(['sms', 'mms']);

export const ONE_NUMBER_PER_CHAT = 'Texts from this chat go to one number only; this chat already texted another.';

export const TEXT_HELD = 'The text is held, not sent: texts from this chat widget went to too many numbers that never texted back in the last hour, so the team checks them first. Tell them someone from the team will follow up.';

export const TEXT_HELD_ALREADY = 'This text is held already, waiting for the team to check it. Tell them someone from the team will follow up.';

export const TOO_MANY_HELD = 'This text was not sent: too many texts from this chat widget are already waiting for the team. Tell them someone from the team will follow up.';

export const WIDGET_TEXT_CAP = 20;
const WIDGET_TEXT_WINDOW = '1 hour';

export const WIDGET_HELD_MAX = 20;

export const heldTextsKey = (widgetId: string): string => `ai-widget-texts:${widgetId}`;

interface Entry {
  id: string;
  kind: string;
  direction: string;
  channel: string;
  channelAccountId: string | null;
  status: string;
  author: { kind: string; id: string } | null;
}

async function entriesOf(context: ToolContext, conversationId: string): Promise<Entry[]> {
  const entries: Entry[] = [];
  let cursor: string | null = null;
  do {
    const listed = await context.tools.call('conversations.messages.list', { conversationId, limit: 200, ...(cursor === null ? {} : { cursor }) });
    if (!listed.ok) throw new ToolError(listed.error);
    const page = listed.data as { messages: Entry[]; cursor: string | null };
    for (const entry of page.messages) entries.push(entry);
    cursor = page.cursor;
  } while (cursor !== null);
  return entries;
}

const textIn = (m: Entry): boolean => m.kind === 'message' && m.direction === 'inbound' && TEXTS.has(m.channel);

async function webChatOf(context: ToolContext, conversationId: string | undefined): Promise<{ chatId: string; widgetId: string } | null> {
  if (conversationId === undefined) return null;
  const last = (await entriesOf(context, conversationId)).filter((m) => m.kind === 'message' && m.direction === 'inbound').at(-1);
  return last?.channel === 'live-chat' && last.channelAccountId !== null ? { chatId: conversationId, widgetId: last.channelAccountId } : null;
}

async function textedUs(context: ToolContext, contactId: string): Promise<boolean> {
  const listed = await context.tools.call('conversations.list', { filter: { contactId }, limit: 100 });
  if (!listed.ok) throw new ToolError(listed.error);
  for (const c of (listed.data as { conversations: { id: string }[] }).conversations) {
    if ((await entriesOf(context, c.id)).some(textIn)) return true;
  }
  return false;
}

async function lockWidget(db: ClientBase, widgetId: string): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('live-ai-agents.widget-texts:' || $1, 0))`, [widgetId]);
}

export async function markReplied(context: ToolContext, db: ClientBase, place: Place, contactId: string, messageId: string): Promise<void> {
  const waiting = await one(db, 'SELECT 1 FROM ai_agent_texts WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND NOT replied LIMIT 1', [place.subAccountId, place.accountId, contactId]);
  if (!waiting) return;
  const got = await context.tools.call('conversations.messages.get', { id: messageId });
  if (!got.ok || !textIn(got.data as Entry)) return;
  await db.query('UPDATE ai_agent_texts SET replied = true WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND NOT replied', [place.subAccountId, place.accountId, contactId]);
}

export async function forgetTexts(db: ClientBase, place: Place, contactId: string): Promise<void> {
  await db.query(
    `UPDATE ai_agent_texts SET phone = '', body = NULL, status = CASE WHEN status = 'held' THEN 'dropped' ELSE status END
      WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND (phone <> '' OR body IS NOT NULL)`,
    [place.subAccountId, place.accountId, contactId],
  );
}

async function sentAlready(context: ToolContext, entries: readonly Entry[], sentId: string, agentId: string, key: string): Promise<boolean> {
  const place = placeOf(context.tenant);
  const released = new Set(
    (
      await rows<{ message_id: string }>(
        dbOf(context),
        `SELECT message_id FROM ai_agent_texts WHERE sub_account_id = $1 AND account_id = $2 AND agent_id = $3 AND action_key = $4 AND status = 'released' AND message_id IS NOT NULL`,
        [place.subAccountId, place.accountId, agentId, key],
      )
    ).map((r) => r.message_id),
  );
  const sent = entries.findIndex((m) => m.id === sentId);
  for (let i = (sent === -1 ? entries.length : sent) - 1; i >= 0; i--) {
    const m = entries[i];
    if (m === undefined || m.kind !== 'message' || !TEXTS.has(m.channel)) continue;
    if (textIn(m)) return false;
    if (released.has(m.id) && m.direction === 'outbound' && !NEVER_WENT.has(m.status)) return true;
    if (m.direction !== 'outbound' || m.author?.kind !== 'live-ai-agent' || m.author.id !== agentId || NEVER_WENT.has(m.status)) continue;
    const info = await context.tools.call('conversations.messages.ai-info', { messageId: m.id });
    if (!info.ok) {
      if (info.error.code === 'invalid_input') continue;
      throw new ToolError(info.error);
    }
    if ((info.data as { tools: string[] }).tools.includes(textMarker(key))) return true;
  }
  return false;
}

const hashOf = (code: string) => createHash('sha256').update(code.trim()).digest('hex');

function sameAction(stored: { tool: string; input: Record<string, unknown> }, asked: { tool: string; input: Record<string, unknown> }): boolean {
  if (stored.tool !== asked.tool) return false;
  const keys = new Set([...Object.keys(stored.input), ...Object.keys(asked.input)].filter((k) => k !== 'code'));
  return [...keys].every((k) => JSON.stringify(stored.input[k] ?? null) === JSON.stringify(asked.input[k] ?? null));
}

export interface ActionDeps {
  network: Network | null;
}

export function actionTools(deps: ActionDeps): AnyTool[] {
  const handoff = aiTool({
    name: 'live-ai-agents.handoff',
    title: 'Hand a conversation to a person or another agent',
    description:
      "For an AI agent: hands the conversation it answers to the User its author picked (assigned, with a Notification and the full history; the default when it names no one), to another agent its author allows, which answers next, or to a Ticket opened from the conversation when its author hands such requests to one (assigned as the author chose). With nobody to take it, the conversation waits unassigned and Needs attention asks an Admin to pick who takes hand-offs.",
    input: z.object({ conversationId: Id.optional(), to: z.union([z.literal('person'), z.literal('ticket'), z.object({ agentId: Id })]).default('person'), reason: z.string().max(1_000).optional() }),
    output: z.object({ conversationId: Id, outcome: z.enum(['person', 'waiting', 'agent', 'ticket']), assigneeId: Id.nullable(), agentId: Id.nullable(), ticketId: Id.nullable().optional() }),
    tables: ['conversations'],
    actionClass: 'reversible',
    principals: AGENT_ONLY,
    permission: { module: 'conversations', action: 'edit' },
    copy: NOT_COPIED,
    includes: ['conversations.assign', 'tickets.create'],
    examples: [{ to: 'person' }],
    handler: async (input, context) => {
      const { agentId, contactId } = agentOf(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const live = await liveDefinition(db, place, agentId);
      if (!live) throw new ToolError({ code: 'forbidden', message: 'This agent is not live.' });
      const conversationId = await conversationOf(db, place, agentId, contactId, input.conversationId);
      const handedOff = (outcome: 'person' | 'waiting' | 'agent' | 'ticket', more: Record<string, unknown>) => {
        context.activity.event({ type: 'live-ai-agents.handed-off', schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { conversationId, from: agentId, agentId, contactId, outcome, ...more } });
      };
      if (input.to === 'ticket') {
        const ticket = live.def.handoff.ticket ?? null;
        if (ticket === null) throw new ToolError({ code: 'forbidden', message: 'Its author hands nothing from this agent to a Ticket.' });
        const opened = await context.tools.call('tickets.create', { conversationId, ...(ticket.assigneeId === null ? {} : { assigneeId: ticket.assigneeId }) });
        if (!opened.ok) throw new ToolError(opened.error);
        const ticketId = (opened.data as { id: string }).id;
        handedOff('ticket', { to: null, ticketId });
        return { conversationId, outcome: 'ticket' as const, assigneeId: ticket.assigneeId, agentId: null, ticketId };
      }
      if (input.to !== 'person') {
        const target = input.to.agentId;
        if (!live.def.handoff.agentIds.includes(target)) throw new ToolError({ code: 'forbidden', message: 'Its author does not let this agent hand off to that agent.' });
        const other = await one<{ id: string; live_version: number | null }>(db, 'SELECT id, live_version FROM ai_agents WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [
          place.subAccountId,
          place.accountId,
          target,
        ]);
        if (!other) throw new ToolError({ code: 'not_found', message: 'Not found.' });
        if (other.live_version === null) throw invalid('to', 'That agent is not live, so it cannot answer.');
        handedOff('agent', { to: target });
        return { conversationId, outcome: 'agent' as const, assigneeId: null, agentId: target };
      }
      const userId = live.def.handoff.userId;
      const waiting = () => {
        handedOff('waiting', {
          to: null,
          attention: {
            key: handoffAttentionKey(agentId),
            kind: 'live-ai-agent',
            title: `${live.name} has nobody to hand conversations to`,
            detail: `${live.name} handed a conversation to a person, but nobody it can hand off to works here, so the conversation waits unassigned. Pick who takes its hand-offs.`,
            about: { kind: 'live-ai-agent', id: agentId },
            fix: { label: 'Pick who takes hand-offs', tool: 'live-ai-agents.update', input: { id: agentId }, url: fixPage(context.tenant.subAccountId, `ai-agents/agents/${agentId}#handoff`) },
            right: { module: 'ai', action: 'manage-settings' },
          },
        });
        return { conversationId, outcome: 'waiting' as const, assigneeId: null, agentId: null };
      };
      if (userId === null) return waiting();
      const assigned = await context.tools.call('conversations.assign', { id: conversationId, assigneeId: userId });
      if (!assigned.ok) {
        if (assigned.error.code === 'not_found') throw new ToolError(assigned.error);
        return waiting();
      }
      handedOff('person', { to: null, assigneeId: userId });
      return { conversationId, outcome: 'person' as const, assigneeId: userId, agentId: null };
    },
  });

  const sendCode = aiTool({
    name: 'live-ai-agents.verify.send-code',
    title: 'Send a one-time code to the number or email on file',
    description:
      "For an AI agent: sends the Contact a six-digit code at the phone or email on file, for one action (a tool and its input), valid 15 minutes. Private details and changes to what is on file need it; the code is never shown to the agent.",
    input: z.object({ conversationId: Id.optional(), action: z.object({ tool: toolName(), input: z.record(z.string(), z.unknown()) }), channel: z.enum(['sms', 'email']).optional() }),
    output: z.object({ verificationId: Id, sentTo: z.string(), expiresAt: Instant }),
    tables: ['ai_agent_codes', 'messages'],
    actionClass: 'irreversible',
    principals: AGENT_ONLY,
    attemptLimits: VISITOR_SENDS,
    permission: { module: 'contacts', action: 'edit' },
    copy: NOT_COPIED,
    includes: ['contacts.get', 'conversations.get', 'conversations.send'],
    examples: [{ action: { tool: 'calendars.bookings.cancel', input: { id: EXAMPLE } } }],
    handler: async (input, context) => {
      const { agentId, contactId } = agentOf(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const conversationId = await conversationOf(db, place, agentId, contactId, input.conversationId);
      const contact = await context.tools.call('contacts.get', { id: contactId });
      if (!contact.ok) throw new ToolError(contact.error);
      const c = contact.data as { email: string | null; phone: string | null };
      let channel = input.channel;
      if (channel === undefined) {
        const convo = await context.tools.call('conversations.get', { id: conversationId, markRead: false });
        const used = convo.ok ? (convo.data as { channel: string }).channel : null;
        channel = used === 'email' ? 'email' : used === 'sms' || used === 'mms' ? 'sms' : c.email ? 'email' : 'sms';
      }
      const to = channel === 'email' ? c.email : c.phone;
      if (!to) throw invalid('channel', `There is no ${channel === 'email' ? 'email' : 'phone number'} on file to send the code to.`);
      const chat = await webChatOf(context, conversationId);
      const refused = await countVisitorSends(context, [to], chat === null ? `contact:${contactId}` : `chat-widget:${chat.widgetId}`);
      if (refused !== null) throw refused;
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const id = uuidv7();
      const expiresAt = context.now() + CODE_MINUTES * 60_000;
      await db.query(
        `INSERT INTO ai_agent_codes (sub_account_id, account_id, id, agent_id, conversation_id, contact_id, action, code_hash, sent_to, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, to_timestamp($10 / 1000.0))`,
        [place.subAccountId, place.accountId, id, agentId, conversationId, contactId, JSON.stringify(input.action), hashOf(code), to, expiresAt],
      );
      const body = `Your verification code is ${code}. It works for ${CODE_MINUTES} minutes, for this one request only. If you did not ask for it, ignore this message.`;
      const sent = await context.tools.call('conversations.send', {
        contactId,
        channel,
        body,
        ...(channel === 'email' ? { subject: `Your code ${code}`, system: {} } : {}),
        purpose: 'informational:verification',
      });
      if (!sent.ok) throw new ToolError({ code: sent.error.code, message: 'The code could not be sent.' });
      return { verificationId: id, sentTo: masked(to), expiresAt: new Date(expiresAt).toISOString() };
    },
  });

  async function matching(context: ToolContext, contactId: string, code: string): Promise<{ row: CodeRow } | { refused: string }> {
    const db = dbOf(context);
    const place = placeOf(context.tenant);
    await context.attempts.count(CODE_ATTEMPTS, contactId);
    const found = await rows<CodeRow & { code_hash: string }>(
      db,
      `SELECT id, action, expires_at, verified_at, used_at, code_hash FROM ai_agent_codes WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [place.subAccountId, place.accountId, contactId],
    );
    const row = found[0];
    if (!row || row.code_hash !== hashOf(code)) return { refused: 'That code is wrong.' };
    await context.attempts.passed(CODE_ATTEMPTS, contactId);
    if (row.used_at !== null) return { refused: 'That code was used already; ask for a new one.' };
    if (row.expires_at.getTime() <= context.now()) return { refused: `That code expired: codes work for ${CODE_MINUTES} minutes. Ask for a new one.` };
    return { row };
  }

  const checkCode = aiTool({
    name: 'live-ai-agents.verify.check-code',
    title: 'Check a one-time code',
    description: 'For an AI agent: checks the code the person entered against the one sent to the number or email on file. A wrong, used or expired code is refused, saying which; a good one answers the one action it covers.',
    input: z.object({ conversationId: Id.optional(), code: proofSecret(z.string().max(20)) }),
    output: z.object({ verificationId: Id, verified: z.boolean(), action: z.object({ tool: z.string(), input: z.unknown() }) }),
    tables: ['ai_agent_codes'],
    actionClass: 'irreversible',
    principals: AGENT_ONLY,
    permission: { module: 'contacts', action: 'edit' },
    copy: NOT_COPIED,
    attemptLimits: [CODE_ATTEMPTS],
    examples: [{ code: '123456' }],
    handler: async (input, context) => {
      const { contactId } = agentOf(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await matching(context, contactId, input.code);
      if ('refused' in found) throw invalid('code', found.refused);
      await db.query('UPDATE ai_agent_codes SET verified_at = coalesce(verified_at, to_timestamp($4 / 1000.0)) WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        found.row.id,
        context.now(),
      ]);
      context.activity.change({ recordKind: CODE_KIND, recordId: found.row.id, before: json({ verified: false }), after: json({ verified: true }), versionBefore: 1, versionAfter: 2 });
      return { verificationId: found.row.id, verified: true, action: found.row.action };
    },
  });

  const useCode = aiTool({
    name: 'live-ai-agents.verify.use',
    title: 'Use a one-time code for its action',
    description: "Inside the change it covers only (an AI agent cancelling or moving an appointment): uses the code for that one action, so it works once. A code for another action, a used one or an expired one is refused.",
    input: z.object({ code: proofSecret(z.string().max(20)), action: z.object({ tool: toolName(z.string()), input: z.record(z.string(), z.unknown()) }) }),
    output: z.object({ verificationId: Id }),
    tables: ['ai_agent_codes'],
    actionClass: 'irreversible',
    principals: AGENT_ONLY,
    permission: { module: 'contacts', action: 'edit' },
    copy: NOT_COPIED,
    nestedIn: ['calendars.bookings.cancel', 'calendars.bookings.reschedule'],
    attemptLimits: [CODE_ATTEMPTS],
    examples: [{ code: '123456', action: { tool: 'calendars.bookings.cancel', input: { id: EXAMPLE } } }],
    handler: async (input, context) => {
      const { contactId } = agentOf(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await matching(context, contactId, input.code);
      if ('refused' in found) throw new ToolError({ code: 'forbidden', message: found.refused });
      if (!sameAction(found.row.action, input.action)) throw new ToolError({ code: 'forbidden', message: 'That code covers another change only.' });
      await db.query('UPDATE ai_agent_codes SET used_at = to_timestamp($4 / 1000.0), verified_at = coalesce(verified_at, to_timestamp($4 / 1000.0)) WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        found.row.id,
        context.now(),
      ]);
      context.activity.change({ recordKind: CODE_KIND, recordId: found.row.id, before: json({ used: false }), after: json({ used: true, verifiedBy: 'one-time code' }), versionBefore: 2, versionAfter: 3 });
      return { verificationId: found.row.id };
    },
  });

  const http = aiTool({
    name: 'live-ai-agents.http.call',
    title: "Call one of an AI agent's HTTP actions",
    description: "For an AI agent: calls an HTTP action its author set, at its fixed public https address, with only the parameters the author named filled in. The answer comes back as data. Redirects are not followed.",
    input: z.object({ key: z.string().max(60), params: z.record(z.string(), z.unknown()) }),
    output: z.object({ status: z.number().int(), body: z.unknown() }),
    tables: ['ai_agent_log'],
    actionClass: 'irreversible',
    principals: AGENT_ONLY,
    permission: { module: 'ai', action: 'create' },
    copy: NOT_COPIED,
    examples: [{ key: 'order-status', params: { orderNumber: 'A123' } }],
    handler: async (input, context) => {
      const { agentId } = agentOf(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const live = await liveDefinition(db, place, agentId);
      const action = live?.def.httpActions.find((a) => a.key === input.key);
      if (!action) throw new ToolError({ code: 'forbidden', message: 'This agent has no such HTTP action.' });
      const why = httpAddressProblem(action.url);
      if (why !== null) throw invalid('key', why);
      if (deps.network === null) throw new ToolError({ code: 'internal', message: 'HTTP actions cannot reach the outside from this server.' });
      const params = Object.fromEntries(action.params.filter((p) => input.params[p.name] !== undefined).map((p) => [p.name, String(input.params[p.name])]));
      const url = new URL(action.url);
      if (action.method === 'GET') for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      const network = deps.network;
      const answer = await context.outside(async () =>
        reachOut(
          { network, allowHosts: new Set([url.hostname]), blocked: [], maxResponseBytes: 1_000_000, signal: AbortSignal.timeout(15_000) },
          { url: url.href, method: action.method, headers: action.method === 'POST' ? [['content-type', 'application/json']] : [], body: action.method === 'POST' ? Buffer.from(JSON.stringify(params)) : null },
        ).catch((error: unknown) => ({ refused: error instanceof Error ? error.message : String(error) })), action.method === 'GET' ? { again: 'reads' } : { again: { never: 'an HTTP action\'s address takes no key of ours, so a POST sent again may act twice' } },
      );
      if ('refused' in answer) throw new ToolError({ code: 'invalid_input', message: answer.refused });
      const text = Buffer.from(answer.body).toString('utf8');
      let body: unknown = text;
      try {
        body = JSON.parse(text) as unknown;
      } catch {
      }
      context.activity.event({ type: 'live-ai-agents.http.called', schemaVersion: 1, data: { agentId, key: action.key, status: answer.status } });
      return { status: answer.status, body };
    },
  });

  const text = aiTool({
    name: 'live-ai-agents.text.send',
    title: "Send one of an AI agent's text actions",
    description:
      "For an AI agent: texts the Contact it is talking to the message its author set for a text action (a booking link, say), its merge fields filled for that Contact, from the agent's own SMS number when it has one, else the Sub-account's. The message is its author's and goes to that Contact alone; consent, the Send limit and the Wallet are the send's own. Each text action goes once in a conversation: asked again before the person replied by text (SMS or MMS), it is refused and nothing is sent. Texts from one web chat go to one number only. A chat widget's agents text at most 20 numbers an hour that never texted back; past that the text is held, not sent (held: true), until a person sends it.",
    input: z.object({ key: z.string().max(60), contactId: Id, conversationId: Id.optional() }),
    output: z.object({ messageId: Id.nullable(), conversationId: Id.nullable(), held: z.boolean(), note: z.string().nullable() }),
    tables: ['messages', 'ai_agent_texts'],
    actionClass: 'irreversible',
    principals: AGENT_ONLY,
    permission: { module: 'conversations', action: 'send' },
    copy: NOT_COPIED,
    includes: ['contacts.get', 'channel-accounts.list', 'channel-accounts.get', 'conversations.list', 'conversations.send', 'conversations.messages.list', 'conversations.messages.ai-info'],
    examples: [{ key: 'booking-link', contactId: EXAMPLE }],
    handler: async (input, context) => {
      const { agentId, contactId } = agentOf(context);
      if (input.contactId !== contactId) throw new ToolError({ code: 'forbidden', message: 'The agent texts only the Contact it is talking to.' });
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const live = await liveDefinition(db, place, agentId);
      if (!live || live.version === null) throw new ToolError({ code: 'forbidden', message: 'This agent is not live.' });
      const action = live.def.textActions.find((a) => a.key === input.key);
      if (!action) throw new ToolError({ code: 'forbidden', message: 'This agent has no such text action.' });
      await holdRecords(db, place, [contactId]);
      const contact = await context.tools.call('contacts.get', { id: contactId });
      if (!contact.ok) throw new ToolError(contact.error);
      const onFile = (contact.data as { phone: string | null }).phone;
      if (!onFile) throw invalid('contactId', "There is no phone number on file for this person, so the text can't be sent. Offer to have someone from the team follow up.");
      const phone = normalisePhone(onFile) ?? onFile.trim();
      const from = await agentSmsLine(context, agentId);
      const now = context.now();
      await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('live-ai-agents.text:' || $1 || ':' || $2 || ':' || $3, 0))`, [agentId, contactId, action.key]);
      const chat = await webChatOf(context, input.conversationId);
      let replied: boolean | null = null;
      if (chat !== null) {
        await lockWidget(db, chat.widgetId);
        const other = await one(db, `SELECT 1 FROM ai_agent_texts WHERE sub_account_id = $1 AND account_id = $2 AND chat_id = $3 AND status <> 'dropped' AND phone <> '' AND phone <> $4 LIMIT 1`, [
          place.subAccountId,
          place.accountId,
          chat.chatId,
          phone,
        ]);
        if (other) throw new ToolError({ code: 'forbidden', message: ONE_NUMBER_PER_CHAT });
        replied = await textedUs(context, contactId);
        if (!replied) {
          const counted = await one<{ n: string }>(
            db,
            `SELECT count(*) AS n FROM ai_agent_texts WHERE sub_account_id = $1 AND account_id = $2 AND widget_id = $3 AND status = 'sent' AND NOT replied AND NOT blocked_before_dispatch
               AND created_at > to_timestamp($4 / 1000.0) - interval '${WIDGET_TEXT_WINDOW}'`,
            [place.subAccountId, place.accountId, chat.widgetId, now],
          );
          if (Number(counted?.n ?? 0) >= WIDGET_TEXT_CAP) return hold(context, { agentId, key: action.key, contactId, phone, chat, body: action.message, from, now });
        }
      }
      const sent = await context.tools.call('conversations.send', {
        contactId,
        channel: 'sms',
        body: action.message,
        ...(from === null ? {} : { channelAccountId: from }),
        ai: { agent: { name: live.name, version: live.version }, sources: [], tools: [textMarker(action.key)], cost: { amountMicros: 0, currency: 'USD' } },
      });
      if (!sent.ok) throw new ToolError(sent.error);
      const message = sent.data as TextSendResult;
      const reason = unsentReason(message);
      if (reason !== null) return { messageId: message.id, conversationId: message.conversationId, held: false, note: reason };
      const entries = await entriesOf(context, message.conversationId);
      if (await sentAlready(context, entries, message.id, agentId, action.key)) throw new ToolError({ code: 'forbidden', message: TEXT_SENT_ALREADY });
      await db.query(
        `INSERT INTO ai_agent_texts (sub_account_id, account_id, id, agent_id, action_key, contact_id, phone, chat_id, widget_id, replied, status, from_account_id, message_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'sent', $11, $12, to_timestamp($13 / 1000.0))`,
        [place.subAccountId, place.accountId, uuidv7(), agentId, action.key, contactId, phone, chat?.chatId ?? null, chat?.widgetId ?? null, replied ?? entries.some(textIn), from, message.id, now],
      );
      await db.query(`UPDATE ai_agent_texts SET status = 'dropped' WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND agent_id = $4 AND action_key = $5 AND status = 'held'`, [
        place.subAccountId,
        place.accountId,
        contactId,
        agentId,
        action.key,
      ]);
      context.activity.event({ type: 'live-ai-agents.text.sent', schemaVersion: 1, data: { agentId, key: action.key, contactId, messageId: message.id, ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }) } });
      return { messageId: message.id, conversationId: message.conversationId, held: false, note: null };
    },
  });

  async function hold(
    context: ToolContext,
    o: { agentId: string; key: string; contactId: string; phone: string; chat: { chatId: string; widgetId: string }; body: string; from: string | null; now: number },
  ): Promise<{ messageId: null; conversationId: null; held: true; note: string }> {
    const db = dbOf(context);
    const place = placeOf(context.tenant);
    const mine = await rows<{ status: string; replied: boolean }>(
      db,
      `SELECT status, replied FROM ai_agent_texts WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND agent_id = $4 AND action_key = $5 AND status IN ('sent', 'released', 'held') AND NOT blocked_before_dispatch`,
      [place.subAccountId, place.accountId, o.contactId, o.agentId, o.key],
    );
    if (mine.some((t) => (t.status === 'sent' || t.status === 'released') && !t.replied)) throw new ToolError({ code: 'forbidden', message: TEXT_SENT_ALREADY });
    const already = mine.some((t) => t.status === 'held');
    const waiting = await one<{ n: string }>(db, `SELECT count(*) AS n FROM ai_agent_texts WHERE sub_account_id = $1 AND account_id = $2 AND widget_id = $3 AND status = 'held'`, [
      place.subAccountId,
      place.accountId,
      o.chat.widgetId,
    ]);
    let held = Number(waiting?.n ?? 0);
    if (!already) {
      if (held >= WIDGET_HELD_MAX) throw new ToolError({ code: 'forbidden', message: TOO_MANY_HELD });
      await db.query(
        `INSERT INTO ai_agent_texts (sub_account_id, account_id, id, agent_id, action_key, contact_id, phone, chat_id, widget_id, replied, status, body, from_account_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false, 'held', $10, $11, to_timestamp($12 / 1000.0))`,
        [place.subAccountId, place.accountId, uuidv7(), o.agentId, o.key, o.contactId, o.phone, o.chat.chatId, o.chat.widgetId, o.body, o.from, o.now],
      );
      held += 1;
    }
    const widget = await context.tools.call('channel-accounts.get', { id: o.chat.widgetId });
    const name = widget.ok ? (widget.data as { name: string }).name : 'a chat widget';
    const texts = held === 1 ? 'One text' : `${held} texts`;
    context.activity.event({
      type: 'live-ai-agents.text.held',
      schemaVersion: 1,
      data: {
        agentId: o.agentId,
        key: o.key,
        contactId: o.contactId,
        conversationId: o.chat.chatId,
        channelAccountId: o.chat.widgetId,
        attention: {
          key: heldTextsKey(o.chat.widgetId),
          kind: 'live-ai-agent',
          title: `Texts from chats on ${name} are held`,
          detail: `${texts} an AI agent was asked to send from chats on ${name} ${held === 1 ? 'is' : 'are'} held, not sent: in the last hour its agents already texted ${WIDGET_TEXT_CAP} numbers that never texted back, which is how texts get pumped to numbers that charge for them. ${held === 1 ? 'Send it if the chat looks real; otherwise leave it held.' : 'Send them if the chats look real; otherwise leave them held.'}`,
          fix: { label: held === 1 ? 'Send the held text' : `Send the ${held} held texts`, tool: 'live-ai-agents.texts.release', input: { channelAccountId: o.chat.widgetId }, url: null },
          right: { module: 'conversations', action: 'send' },
        },
      },
    });
    return { messageId: null, conversationId: null, held: true, note: already ? TEXT_HELD_ALREADY : TEXT_HELD };
  }

  const release = aiTool({
    name: 'live-ai-agents.texts.release',
    title: 'Send the texts held for a chat widget',
    description:
      "Sends the texts AI agents were asked for in chats on a chat widget that were held, not sent, because the widget's agents had texted too many numbers that never texted back in an hour (its Needs attention item's fix). Each goes to its Contact as its author wrote it, its merge fields filled, from the number the agent texts from, sent by the person who releases it; consent and the Wallet are the send's own. A text that cannot go now (its Contact gone, their number removed) is dropped, saying why.",
    input: z.object({ channelAccountId: Id }),
    output: z.object({ sent: z.number().int().nonnegative(), dropped: z.array(z.object({ contactId: Id, reason: z.string() })) }),
    tables: ['ai_agent_texts', 'messages'],
    actionClass: 'irreversible',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: 'conversations', action: 'send' },
    copy: NOT_COPIED,
    includes: ['channel-accounts.get', 'conversations.send'],
    examples: [{ channelAccountId: EXAMPLE }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const widget = await context.tools.call('channel-accounts.get', { id: input.channelAccountId });
      if (!widget.ok || (widget.data as { channel?: unknown }).channel !== 'live-chat') {
        throw new ToolError(widget.ok || widget.error.code === 'not_found' ? { code: 'not_found', message: 'There is no such chat widget here.' } : widget.error);
      }
      const held = await takeAgain(db, 'The texts waiting for this widget are changing. Try again.', async () => {
        const pending = await rows<{ contact_id: string }>(
          db,
          `SELECT DISTINCT contact_id FROM ai_agent_texts WHERE sub_account_id = $1 AND account_id = $2 AND widget_id = $3 AND status = 'held'`,
          [place.subAccountId, place.accountId, input.channelAccountId],
        );
        const recipients = new Set(pending.map((text) => text.contact_id));
        await holdRecords(db, place, [...recipients]);
        await lockWidget(db, input.channelAccountId);
        const texts = await rows<{ id: string; contact_id: string; body: string; from_account_id: string | null }>(
          db,
          `SELECT id, contact_id, body, from_account_id FROM ai_agent_texts WHERE sub_account_id = $1 AND account_id = $2 AND widget_id = $3 AND status = 'held' ORDER BY created_at, id`,
          [place.subAccountId, place.accountId, input.channelAccountId],
        );
        return texts.some((text) => !recipients.has(text.contact_id)) ? MOVED_SINCE : texts;
      });
      let sent = 0;
      const dropped: { contactId: string; reason: string }[] = [];
      for (const t of held) {
        const went = await context.tools.call(
          'conversations.send',
          { contactId: t.contact_id, channel: 'sms', body: t.body, ...(t.from_account_id === null ? {} : { channelAccountId: t.from_account_id }) },
          { key: t.id },
        );
        let messageId: string | null = null;
        let reason: string | null;
        if (went.ok) {
          const message = went.data as TextSendResult;
          messageId = message.id;
          reason = unsentReason(message);
        } else {
          reason = went.error.message;
        }
        if (reason === null) sent += 1;
        else dropped.push({ contactId: t.contact_id, reason });
        await db.query(
          `UPDATE ai_agent_texts SET status = $4, message_id = $5, released_at = to_timestamp($6 / 1000.0) WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
          [place.subAccountId, place.accountId, t.id, reason === null ? 'released' : 'dropped', messageId, context.now()],
        );
      }
      context.activity.event({ type: 'live-ai-agents.texts.released', schemaVersion: 1, data: { channelAccountId: input.channelAccountId, sent, dropped: dropped.length, attentionResolved: heldTextsKey(input.channelAccountId) } });
      return { sent, dropped };
    },
  });

  return [handoff, sendCode, checkCode, useCode, http, text, release];
}

interface CodeRow {
  id: string;
  action: { tool: string; input: Record<string, unknown> };
  expires_at: Date;
  verified_at: Date | null;
  used_at: Date | null;
}

export const CODE_KIND = 'ai-agent-code';

export const handoffAttentionKey = (agentId: string): string => `ai-handoff:${agentId}`;
