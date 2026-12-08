// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, invalid, kept, notFound, one, placeOf, rows, toCsv, unseenIds, type Place } from '@mados/record-core';
import { ToolError, notByAPerson, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { createItem, listItems, saveItem, type Item } from '../items.ts';
import { MODULE, SETTINGS_PRINCIPALS, aiTool } from '../tools/shapes.ts';
import { Id, Instant, Locale, Money, readDefinition } from './definition.ts';
import { loadAgent } from './store.ts';
import type { KnowledgeUsed, ToolOutcome } from './turn.ts';

const EXAMPLE = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

export const CALL_OUTCOME = 'live-ai-agents.calls.outcome';

export function callDid(calls: readonly ToolOutcome[]): { bookingId: string | null; fieldsUpdated: string[] } {
  let bookingId: string | null = null;
  const fields = new Set<string>();
  for (const c of calls) {
    if (c.outcome !== 'done') continue;
    if (c.tool === 'calendars.bookings.create') {
      const id = (c.result as { id?: unknown } | null)?.id;
      if (typeof id === 'string') bookingId = id;
    }
    if (c.tool === 'contacts.update' && c.input !== null && typeof c.input === 'object') {
      for (const [key, value] of Object.entries(c.input as Record<string, unknown>)) {
        if (key === 'id' || key === 'version') continue;
        if (key === 'fields' && value !== null && typeof value === 'object') for (const custom of Object.keys(value)) fields.add(`fields.${custom}`);
        else fields.add(key);
      }
    }
  }
  return { bookingId, fieldsUpdated: [...fields] };
}

export const ToolCall = z.object({
  tool: z.string(),
  input: z.unknown(),
  outcome: z.enum(['done', 'refused', 'would-run']),
  result: z.unknown(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});
export const KnowledgeUsedOut = z.object({ knowledgeBaseId: Id, sourceId: Id, title: z.string(), text: z.string() });

export const TimelineLine = z.object({
  at: Instant,
  kind: z.enum(['turn', 'tool', 'error', 'warning']),
  latencyMs: z.number().int().nonnegative().optional(),
  tool: z.string().max(200).optional(),
  ms: z.number().int().nonnegative().optional(),
  outcome: z.string().max(40).nullable().optional(),
  error: z.string().max(500).optional(),
  warning: z.string().max(500).optional(),
  link: z.url().max(1_000).optional(),
});
export type TimelineLine = z.output<typeof TimelineLine>;

export const LogEntry = z.object({
  id: Id,
  agentId: Id,
  kind: z.enum(['conversation', 'call']),
  test: z.boolean(),
  contactId: Id.nullable(),
  conversationId: Id.nullable(),
  callId: Id.nullable(),
  version: z.number().int().nullable(),
  language: Locale.nullable(),
  startedAt: Instant,
  endedAt: Instant.nullable(),
  transcript: z.array(z.object({ at: Instant, from: z.enum(['contact', 'agent', 'user']), text: z.string() })),
  recording: z.object({ fileId: Id.nullable(), seconds: z.number().int() }).nullable(),
  heard: z.array(z.object({ from: z.enum(['contact', 'agent']), text: z.string() })).optional(),
  summary: z.string().nullable(),
  toolCalls: z.array(ToolCall),
  knowledge: z.array(KnowledgeUsedOut),
  goals: z.array(z.object({ kind: z.string(), at: Instant })),
  handoffs: z.array(z.object({ to: z.string(), at: Instant })),
  cost: Money,
  timeline: z.array(TimelineLine).default([]),
});

export interface LogRow {
  id: string;
  agent_id: string;
  kind: 'conversation' | 'call';
  test: boolean;
  contact_id: string | null;
  conversation_id: string | null;
  call_id: string | null;
  version: number | null;
  language: string | null;
  started_at: Date;
  ended_at: Date | null;
  rested_at: Date | null;
  transcript: { at: string; from: 'contact' | 'agent' | 'user'; text: string }[];
  recording: { fileId: string | null; seconds: number } | null;
  heard?: { from: 'contact' | 'agent'; text: string }[] | null;
  summary: string | null;
  tool_calls: ToolOutcome[];
  knowledge: KnowledgeUsed[];
  goals: { kind: string; at: string }[];
  handoffs: { to: string; at: string }[];
  timeline?: TimelineLine[];
  cost_micros: string;
  currency: string;
  erased: boolean;
}

export function logOut(row: LogRow): z.input<typeof LogEntry> {
  return {
    id: row.id,
    agentId: row.agent_id,
    kind: row.kind,
    test: row.test,
    contactId: row.contact_id,
    conversationId: row.conversation_id,
    callId: row.call_id,
    version: row.version,
    language: row.language,
    startedAt: row.started_at.toISOString(),
    endedAt: row.ended_at?.toISOString() ?? null,
    transcript: [...row.transcript].sort((x, y) => Date.parse(x.at) - Date.parse(y.at)),
    recording: row.recording,
    ...(row.heard ? { heard: row.heard } : {}),
    summary: row.summary,
    toolCalls: row.tool_calls.map((c) => ({ tool: c.tool, input: c.input ?? null, outcome: c.outcome, result: c.result ?? null, error: c.error })),
    knowledge: row.knowledge,
    goals: row.goals,
    handoffs: row.handoffs,
    cost: { amountMicros: Number(row.cost_micros), currency: row.currency },
    timeline: row.timeline ?? [],
  };
}

export async function openEntry(
  db: ClientBase,
  place: Place,
  e: { id?: string; agentId: string; kind: 'conversation' | 'call'; test: boolean; contactId: string | null; conversationId: string | null; version: number | null; at: number },
): Promise<string> {
  const id = e.id ?? uuidv7();
  await db.query(
    `INSERT INTO ai_agent_log (sub_account_id, account_id, id, agent_id, kind, test, contact_id, conversation_id, version, started_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, to_timestamp($10 / 1000.0)) ON CONFLICT DO NOTHING`,
    [place.subAccountId, place.accountId, id, e.agentId, e.kind, e.test, e.contactId, e.conversationId, e.version, e.at],
  );
  return id;
}

export async function appendEntry(
  db: ClientBase,
  place: Place,
  id: string,
  add: {
    transcript?: LogRow['transcript'];
    toolCalls?: ToolOutcome[];
    knowledge?: KnowledgeUsed[];
    goals?: LogRow['goals'];
    handoffs?: LogRow['handoffs'];
    cost?: { amountMicros: number; currency: string } | null;
    language?: string | null;
    summary?: string;
    restedAt?: number;
    timeline?: TimelineLine[];
    ended?: boolean;
  },
): Promise<void> {
  await db.query(
    `UPDATE ai_agent_log SET
        transcript = CASE WHEN erased THEN transcript ELSE transcript || $4::jsonb END,
        tool_calls = tool_calls || $5::jsonb,
        knowledge = knowledge || $6::jsonb,
        goals = goals || $7::jsonb,
        handoffs = handoffs || $8::jsonb,
        cost_micros = cost_micros + $9,
        currency = coalesce($10, currency),
        language = coalesce(language, $11),
        summary = CASE WHEN erased THEN summary ELSE coalesce($12, summary) END,
        rested_at = coalesce(to_timestamp($13 / 1000.0), rested_at),
        timeline = timeline || $14::jsonb,
        ended_at = CASE
          WHEN $15::boolean THEN coalesce((SELECT max((l ->> 'at')::timestamptz) FROM jsonb_array_elements(transcript || $4::jsonb) l), now())
          WHEN kind = 'conversation' AND jsonb_array_length($4::jsonb) > 0 THEN NULL
          ELSE ended_at END
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
    [
      place.subAccountId,
      place.accountId,
      id,
      JSON.stringify(add.transcript ?? []),
      JSON.stringify(add.toolCalls ?? []),
      JSON.stringify(add.knowledge ?? []),
      JSON.stringify(add.goals ?? []),
      JSON.stringify(add.handoffs ?? []),
      add.cost?.amountMicros ?? 0,
      add.cost?.currency ?? null,
      add.language ?? null,
      add.summary ?? null,
      add.restedAt ?? null,
      JSON.stringify(add.timeline ?? []),
      add.ended === true,
    ],
  );
}

export async function noteOnEntry(db: ClientBase, place: Place, id: string, agentId: string, line: TimelineLine): Promise<void> {
  await db.query('UPDATE ai_agent_log SET timeline = timeline || $5::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND agent_id = $4', [
    place.subAccountId,
    place.accountId,
    id,
    agentId,
    JSON.stringify([line]),
  ]);
}

export async function noteGap(db: ClientBase, place: Place, agentId: string, question: string, at: number): Promise<void> {
  const text = question.trim().slice(0, 500);
  if (text === '') return;
  const key = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 200);
  await db.query(
    `INSERT INTO ai_agent_gaps (sub_account_id, account_id, agent_id, question_key, question, asked_at) VALUES ($1, $2, $3, $4, $5, to_timestamp($6 / 1000.0))
     ON CONFLICT (sub_account_id, account_id, agent_id, question_key) DO UPDATE SET count = ai_agent_gaps.count + 1, asked_at = EXCLUDED.asked_at`,
    [place.subAccountId, place.accountId, agentId, key, text, at],
  );
}

export const CALL_TRANSCRIPT = 'calls.transcript.get';

async function withCallTranscripts(context: ToolContext, found: readonly LogRow[]): Promise<LogRow[]> {
  const out: LogRow[] = [];
  for (const row of found) {
    if (row.kind !== 'call' || row.call_id === null || row.erased) {
      out.push(row);
      continue;
    }
    const going = await one<{ said: { from: 'contact' | 'agent'; text: string }[] }>(
      dbOf(context),
      `SELECT said FROM ai_voice_calls WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND state <> 'ended'`,
      [placeOf(context.tenant).subAccountId, placeOf(context.tenant).accountId, row.id],
    );
    if (going) {
      const at = row.started_at.toISOString();
      out.push({ ...row, transcript: going.said.map((s) => ({ at, from: s.from, text: s.text })) });
      continue;
    }
    const read = await context.tools.call(CALL_TRANSCRIPT, { callId: row.call_id });
    const segments = read.ok ? (read.data as { segments: { speaker: 'contact' | 'user' | 'other'; text: string; atSecond: number }[] }).segments : [];
    const start = row.started_at.getTime();
    out.push({
      ...row,
      transcript: segments.map((s) => ({ at: new Date(start + s.atSecond * 1000).toISOString(), from: s.speaker === 'other' ? ('agent' as const) : s.speaker, text: s.text })),
    });
  }
  return out;
}

async function inSight(context: ToolContext, found: readonly LogRow[]): Promise<LogRow[]> {
  const place = placeOf(context.tenant);
  const unseen = await unseenIds(context, place, found.flatMap((row) => (row.contact_id === null ? [] : [row.contact_id])));
  const shown = found.filter((row) => row.contact_id === null || !unseen.has(row.contact_id));
  const hidden = context.visibility.hiddenFields.length > 0;
  const links = !notByAPerson(context) && (await context.mayDo?.('calendars', 'edit')) === true;
  return shown.map((row) => ({
    ...row,
    tool_calls: row.tool_calls.map((call) => (hidden ? { ...call, input: null, result: null } : !links && call.tool === 'calendars.bookings.details-link' ? { ...call, result: null } : call)),
    ...(links || row.timeline === undefined ? {} : { timeline: row.timeline.filter((line) => line.link === undefined) }),
  }));
}

interface ReviewData {
  agentId: string;
  messageId: string;
  conversationId: string;
  note: string | null;
  flaggedBy: { kind: string; id: string };
}

const Review = z.object({ id: Id, agentId: Id, messageId: Id, conversationId: Id, note: z.string().nullable(), flaggedBy: z.object({ kind: z.string(), id: z.string() }), flaggedAt: Instant });

const reviewOut = (item: Item<ReviewData>): z.input<typeof Review> => ({
  id: item.id,
  agentId: item.data.agentId,
  messageId: item.data.messageId,
  conversationId: item.data.conversationId,
  note: item.data.note,
  flaggedBy: item.data.flaggedBy,
  flaggedAt: item.updatedAt,
});

export function logTools(): AnyTool[] {
  const list = aiTool({
    name: 'live-ai-agents.log.list',
    title: "Read an AI agent's log",
    description:
      "An AI agent's log, newest first: each conversation or call it answered (or test it ran) with the version that answered, the transcript, its tool calls, the knowledge it used, goals reached, hand-offs and cost; and its knowledge gaps, the questions it could not answer, each with the knowledge bases an answer could go in.",
    input: z.object({
      id: Id,
      contactId: Id.optional(),
      test: z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]).optional(),
      cursor: z.string().max(100).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({
      entries: z.array(LogEntry),
      cursor: z.string().nullable(),
      knowledgeGaps: z.array(z.object({ question: z.string(), askedAt: Instant, count: z.number().int().min(1), addTo: z.array(z.object({ knowledgeBaseId: Id, name: z.string() })) })),
      reviews: z.array(Review),
    }),
    tables: [],
    actionClass: 'read',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'view' },
    includes: [CALL_TRANSCRIPT],
    examples: [{ id: EXAMPLE }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const agent = await loadAgent(db, place, input.id, 'text', { trash: true });
      const limit = input.limit ?? 50;
      const offset = input.cursor === undefined ? 0 : Math.max(0, Number.parseInt(input.cursor, 10) || 0);
      const found = await rows<LogRow>(
        db,
        `SELECT * FROM ai_agent_log WHERE sub_account_id = $1 AND account_id = $2 AND agent_id = $3
           AND ($4::uuid IS NULL OR contact_id = $4) AND ($5::boolean IS NULL OR test = $5)
         ORDER BY started_at DESC, id DESC LIMIT $6 OFFSET $7`,
        [place.subAccountId, place.accountId, agent.id, input.contactId ?? null, input.test ?? null, limit + 1, offset],
      );
      const gaps = await rows<{ question: string; asked_at: Date; count: number }>(
        db,
        'SELECT question, asked_at, count FROM ai_agent_gaps WHERE sub_account_id = $1 AND account_id = $2 AND agent_id = $3 ORDER BY count DESC, asked_at DESC LIMIT 100',
        [place.subAccountId, place.accountId, agent.id],
      );
      const live = agent.liveVersion === null ? agent.draft : readDefinition((await one<{ definition: unknown }>(db, 'SELECT definition FROM ai_agent_versions WHERE sub_account_id = $1 AND account_id = $2 AND agent_id = $3 AND version = $4', [place.subAccountId, place.accountId, agent.id, agent.liveVersion]))?.definition, agent.draft.model);
      const bases = await rows<{ id: string; name: string }>(db, 'SELECT id, name FROM ai_knowledge_bases WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND deleted_at IS NULL ORDER BY name', [
        place.subAccountId,
        place.accountId,
        live.knowledgeBaseIds,
      ]);
      return {
        entries: (await withCallTranscripts(context, await inSight(context, found.slice(0, limit)))).map(logOut),
        cursor: found.length > limit ? String(offset + limit) : null,
        knowledgeGaps: gaps.map((g) => ({ question: g.question, askedAt: g.asked_at.toISOString(), count: g.count, addTo: bases.map((b) => ({ knowledgeBaseId: b.id, name: b.name })) })),
        reviews: (await listItems<ReviewData>(db, place, 'agent-review', 'parent_id = $4', [agent.id])).reverse().slice(0, 200).map(reviewOut),
      };
    },
  });

  const get = aiTool({
    name: 'live-ai-agents.log.get',
    title: "Read one entry of an AI agent's log",
    description: 'One conversation, call or test an AI agent answered: the version, transcript, recording when kept, summary, tool calls, knowledge used, goals, hand-offs and cost.',
    input: z.object({ id: Id }),
    output: LogEntry,
    tables: [],
    actionClass: 'read',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'view' },
    includes: [CALL_TRANSCRIPT],
    examples: [{ id: EXAMPLE }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await one<LogRow>(db, 'SELECT * FROM ai_agent_log WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, input.id]);
      const [seen] = row ? await inSight(context, [row]) : [];
      if (!seen) throw notFound();
      const [shown] = await withCallTranscripts(context, [seen]);
      return logOut(shown ?? seen);
    },
  });

  const exportLog = aiTool({
    name: 'live-ai-agents.log.export',
    title: "Export an AI agent's log",
    description: "Writes an AI agent's whole log as a CSV file in the media library: each conversation, call or test with its version, transcript, summary, tool calls and cost. For an agent this is a bulk export, which a person approves.",
    input: z.object({ id: Id }),
    output: z.object({ exportId: Id, status: z.enum(['running', 'ready']), fileId: Id.nullable() }),
    tables: ['media_files'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'export' },
    sensitive: { kind: 'bulk-export', agentsOnly: true },
    includes: ['media.files.create', CALL_TRANSCRIPT],
    examples: [{ id: EXAMPLE }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const agent = await loadAgent(db, place, input.id, 'text', { trash: true });
      const found = await withCallTranscripts(context, await inSight(context, await rows<LogRow>(db, 'SELECT * FROM ai_agent_log WHERE sub_account_id = $1 AND account_id = $2 AND agent_id = $3 ORDER BY started_at', [place.subAccountId, place.accountId, agent.id])));
      const csv = toCsv([
        ['Started', 'Kind', 'Test', 'Contact', 'Version', 'Transcript', 'Summary', 'Tool calls', 'Cost'],
        ...found.map((r) => [
          r.started_at.toISOString(),
          r.kind,
          r.test ? 'yes' : 'no',
          r.contact_id ?? '',
          r.version === null ? '' : String(r.version),
          r.transcript.map((t) => `${t.from}: ${t.text}`).join('\n'),
          r.summary ?? '',
          r.tool_calls.map((c) => `${c.tool} (${c.outcome})`).join(', '),
          `${(Number(r.cost_micros) / 1_000_000).toFixed(4)} ${r.currency}`,
        ]),
      ]);
      const made = await context.tools.call('media.files.create', { name: `${agent.name} log.csv`, format: 'csv', content: csv });
      if (!made.ok) throw new ToolError(made.error);
      return { exportId: uuidv7(), status: 'ready' as const, fileId: (made.data as { id: string }).id };
    },
  });

  const flag = aiTool({
    name: 'live-ai-agents.reviews.flag',
    title: "Flag an AI reply for its agent's review",
    description:
      "Adds a reply an AI agent wrote to that agent's review list, with a note saying what was wrong, for whoever looks after the agent (its log, live-ai-agents.log.list, shows the list). Anyone who sees the conversation may flag it; flagging the same reply again changes your note.",
    input: z.object({ messageId: Id, note: z.string().trim().max(2_000).optional() }),
    output: Review,
    tables: ['ai_items'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: 'conversations', action: 'view' },
    includes: ['conversations.messages.get'],
    examples: [{ messageId: EXAMPLE, note: 'The price it gave is out of date.' }],
    handler: async (input, context) => {
      const read = await context.tools.call('conversations.messages.get', { id: input.messageId });
      if (!read.ok) throw new ToolError(read.error);
      const message = read.data as { id: string; conversationId: string; author: { kind: string; id: string } | null; writtenByAi: boolean };
      if (!message.writtenByAi || message.author?.kind !== 'live-ai-agent') throw invalid('messageId', 'This message was not written by a Live AI agent, so there is no agent to review it.');
      const { principal } = context.tenant;
      const flaggedBy = { kind: principal.kind, id: principal.onBehalfOf ?? principal.id };
      const note = input.note === undefined || input.note === '' ? null : input.note;
      const data: ReviewData = { agentId: message.author.id, messageId: message.id, conversationId: message.conversationId, note, flaggedBy };
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const [mine] = await listItems<ReviewData>(db, place, 'agent-review', "parent_id = $4 AND data->>'messageId' = $5 AND data->'flaggedBy'->>'id' = $6", [data.agentId, data.messageId, flaggedBy.id]);
      if (mine === undefined) return reviewOut(await createItem(context, { kind: 'agent-review', parentId: data.agentId, data }));
      const saved = await saveItem(context, mine, data);
      return saved === mine ? kept(context, reviewOut(mine)) : reviewOut(saved);
    },
  });

  const callOutcome = aiTool({
    name: CALL_OUTCOME,
    title: 'Read what an AI call did',
    description:
      "What a Live AI agent did on one phone call (a workflow's AI call step reads it once the call ends): the agent, its log entry, the booking it made (the last one, if any), the Contact fields it changed, and the call's summary. Never the transcript. A call no agent took answers not found, and so does a test call from the builder unless tests is true (the call's own entry in a conversation asks for it, to open what was said).",
    input: z.object({ callId: Id, tests: z.boolean().optional() }),
    output: z.object({ agentId: Id, logEntryId: Id, bookingId: Id.nullable(), fieldsUpdated: z.array(z.string()), summary: z.string().nullable(), endedAt: Instant.nullable() }),
    tables: [],
    actionClass: 'read',
    principals: ['workflow', ...SETTINGS_PRINCIPALS],
    permission: { module: MODULE, action: 'view' },
    examples: [{ callId: EXAMPLE }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const row = await one<LogRow>(dbOf(context), "SELECT * FROM ai_agent_log WHERE sub_account_id = $1 AND account_id = $2 AND kind = 'call' AND (NOT test OR $4::boolean) AND call_id = $3 ORDER BY started_at DESC LIMIT 1", [place.subAccountId, place.accountId, input.callId, input.tests === true]);
      if (!row) throw notFound();
      const live = row.summary === null && !row.erased ? await one<{ said: { from: 'contact' | 'agent'; text: string }[]; direction: 'inbound' | 'outbound' }>(dbOf(context), 'SELECT said, direction FROM ai_voice_calls WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id]) : null;
      return { agentId: row.agent_id, logEntryId: row.id, endedAt: row.ended_at?.toISOString() ?? null, ...callDid(row.tool_calls), summary: row.summary ?? (live ? callSummary(live.said, callDid(row.tool_calls), live.direction) : null) };
    },
  });

  return [list, get, exportLog, flag, callOutcome];
}

export function callSummary(said: readonly { from: 'contact' | 'agent'; text: string }[], did: { bookingId: string | null; fieldsUpdated: readonly string[] }, direction: 'inbound' | 'outbound' = 'outbound'): string | null {
  const lines = said.filter((l) => l.text.trim() !== '');
  if (lines.length === 0) return null;
  const turns = lines.filter((l, i) => l.from === 'contact' && lines[i - 1]?.from !== 'contact').length;
  const who = direction === 'inbound' ? 'The customer called' : 'The agent called the customer';
  const talked = turns === 0 ? `${who}; the customer said nothing.` : `${who}; the customer spoke ${turns === 1 ? 'once' : `${turns} times`}.`;
  const booked = did.bookingId === null ? 'Nothing was booked.' : 'An appointment was booked.';
  const fields = did.fieldsUpdated.length === 0 ? '' : ` Updated ${did.fieldsUpdated.join(', ')}.`;
  return `${talked} ${booked}${fields}`;
}
