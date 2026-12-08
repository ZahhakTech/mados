// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, EXAMPLE_ID, Id, actingUser, plural, applyValues, automaticLabel, dbOf, findRecords, forbidden, hiddenKeys, invalid, jsonParam, kindSpec, listKey, listParam, loadFields, lockRecords, notFound, one, placeOf, readCursor, recordTool, requireStaff, rows, seenIds, kept, takeAgain, takeRecords, writeCursor, MOVED_SINCE } from '@mados/record-core';
import { sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { DueEvent, takeDue } from '@mados/engine';
import * as z from 'zod';
import { isNamedTimeZone } from '@mados/shared/local-time';
import type { Deps } from '../deps.ts';
import { SLA_POLICY, changeObject, logObject, type Row, str } from '../objects.ts';
import { BusinessHours, ChannelKind, Instant, Priority, RecordRef, SlaPolicy, SlaTarget, TargetState, Ticket, TicketStatus } from '../schemas.ts';
import { ALWAYS_OPEN } from '../sla.ts';
import { TICKETS, everyoneSightSql, seesContact, visibleConversation, visibleSql } from '../store.ts';
import { SLA_WARN_EVENT, SLA_WARN_TOOL, TICKET_COLUMNS, TICKET_KIND, dueDates, insertTicket, logTicket, openTicketOf, pausedFor, policyOf, targetState, ticketOut, ticketRow, ticketsOut, writeTicket, type TicketRow } from '../tickets.ts';

async function visibleTicket(context: ToolContext, id: string, lock = false): Promise<TicketRow> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const row = await ticketRow(db, place, id, lock);
  if (!row || row.deleted_at !== null) throw notFound();
  if (!(await seesContact(context, db, place, row.contact_id))) throw notFound();
  return row;
}


const ZONE_READ = 'settings.get';

const DEFAULT_POLICY = { conversation_response_minutes: null, tickets: [], hours: ALWAYS_OPEN, warn_minutes: 15, conversation_due_soon_minutes: null, conversation_channel_minutes: {}, count_automation: false, count_ai: true };

function policyOut(row: Readonly<Record<string, unknown>>): z.infer<typeof SlaPolicy> {
  return {
    conversationResponseMinutes: (row['conversation_response_minutes'] as number | null | undefined) ?? null,
    conversationDueSoonMinutes: (row['conversation_due_soon_minutes'] as number | null | undefined) ?? null,
    conversationChannelMinutes: (row['conversation_channel_minutes'] as Record<string, number> | undefined) ?? {},
    countAutomation: (row['count_automation'] as boolean | undefined) ?? false,
    countAi: (row['count_ai'] as boolean | undefined) ?? true,
    tickets: (row['tickets'] as z.infer<typeof SlaTarget>[] | undefined) ?? [],
    hours: (row['hours'] as z.infer<typeof BusinessHours> | undefined) ?? ALWAYS_OPEN,
    warnMinutes: Number(row['warn_minutes'] ?? 15),
  };
}

export function ticketTools(deps: Deps): AnyTool[] {
  const create = recordTool({
    name: 'tickets.create',
    title: 'Open a Ticket',
    description:
      'Opens a Ticket from a conversation on any Channel: open, normal priority unless given, linked to the Contact and optionally to Companies or Opportunities. Replies stay in the conversation and show on the Ticket. A conversation holds one open Ticket at a time: asked again while one is open, it answers that Ticket and changes nothing.',
    input: z.object({ conversationId: Id, priority: Priority.optional(), assigneeId: Id.optional(), links: z.array(RecordRef).max(20).optional() }),
    output: Ticket,
    tables: ['records', 'record_state', 'tickets', 'messages'],
    actionClass: 'reversible',
    permission: { module: TICKETS, action: 'create' },
    examples: [{ conversationId: EXAMPLE_ID }, { conversationId: EXAMPLE_ID, priority: 'high' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const links = input.links ?? [];
      const linkIds = links.map((l) => l.id);
      const conversation = await takeAgain(db, "This conversation's Contact is being merged. Open the Ticket again.", async () => {
        const contactId = str((await visibleConversation(context, db, place, input.conversationId))['contact_id']);
        await takeRecords(db, place, [contactId, ...linkIds], linkIds);
        if ((await visibleConversation(context, db, place, input.conversationId))['contact_id'] !== contactId) return MOVED_SINCE;
        const locked = await visibleConversation(context, db, place, input.conversationId, { lock: true });
        return locked['contact_id'] === contactId ? locked : MOVED_SINCE;
      });
      const open = await openTicketOf(db, place, conversation.id);
      if (open) return kept(context, await ticketOut(context, db, place, open, deps.now()));
      if (input.assigneeId !== undefined) await requireStaff(db, place, input.assigneeId, 'assigneeId');
      const labels: { id: string; firstIsFrom: boolean }[] = [];
      if (links.length) {
        const found = await findRecords(db, place, links.map((l) => l.id));
        const seen = await seenIds(context, place, found.values());
        for (const [i, link] of links.entries()) {
          const record = found.get(link.id);
          if (!record || record.kind !== link.kind || record.deletedAt !== null || !seen.has(record.id)) throw invalid(`links.${i}`, `There is no ${link.kind} ${link.id} you can see here.`);
          const label = await automaticLabel(db, place, TICKET_KIND, link.kind);
          if (!label) throw invalid(`links.${i}`, `Tickets have no automatic link label for ${kindSpec(link.kind).words}; make one in link labels, or link the Ticket after it opens.`);
          labels.push(label);
        }
      }
      const contactId = str(conversation['contact_id']);
      const params: unknown[] = [place.subAccountId, place.accountId, conversation.id];
      const everyone = await everyoneSightSql(context, place, params);
      const last = await one<{ body: string }>(
        db,
        `SELECT m.body FROM messages m WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.conversation_id = $3 AND m.direction = 'inbound' AND m.deleted_at IS NULL AND ${everyone} ORDER BY m.at DESC LIMIT 1`,
        params,
      );
      const priority = input.priority ?? 'normal';
      const row = await insertTicket(db, place, { conversationId: conversation.id, contactId, subject: subjectFrom(last?.body), priority, assigneeId: input.assigneeId ?? null, openedAt: new Date(deps.now()) });
      const id = row.id;
      logTicket(context, null, row);
      for (const [i, link] of links.entries()) {
        const label = labels[i];
        if (!label) continue;
        const ends = label.firstIsFrom ? { fromId: id, toId: link.id } : { fromId: link.id, toId: id };
        const linked = await context.tools.call('records.links.add', { ...ends, labelId: label.id }, { key: `link-${i}` });
        if (!linked.ok) {
          if (linked.error.code === 'forbidden') throw forbidden(linked.error.message);
          throw invalid(`links.${i}`, linked.error.message);
        }
      }
      context.activity.event({ type: 'tickets.opened', schemaVersion: 1, recordKind: TICKET_KIND, recordId: id, data: { ticketId: id, conversationId: conversation.id, contactId, priority, notify: input.assigneeId === undefined ? [] : [input.assigneeId] } });
      return ticketOut(context, db, place, row, deps.now());
    },
  });

  const get = recordTool({
    name: 'tickets.get',
    title: 'Read a Ticket',
    description: "A Ticket's subject, status, priority, assignee, tags, custom-field values, the Records it is linked to, the conversation's messages since it opened, and its SLA timers.",
    input: z.object({ id: Id }),
    output: Ticket,
    tables: [],
    actionClass: 'read',
    permission: { module: TICKETS, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await visibleTicket(context, input.id);
      return ticketOut(context, dbOf(context), placeOf(context.tenant), row, deps.now());
    },
  });

  const update = recordTool({
    name: 'tickets.update',
    title: 'Change a Ticket',
    description:
      "Changes a Ticket's status (open, waiting on the Contact, solved or closed), priority, assignee, subject, or its values for custom fields made for Tickets (by key; null clears one). Waiting pauses its timers. A closed Ticket can be changed like any other. A reply from the Contact within 7 days of solving reopens it.",
    input: z.object({
      id: Id,
      status: TicketStatus.optional(),
      priority: Priority.optional(),
      assigneeId: Id.nullable().optional(),
      subject: z.string().max(500).optional(),
      fields: z.record(z.string(), z.unknown()).optional(),
    }),
    output: Ticket,
    tables: ['records', 'record_state', 'tickets'],
    actionClass: 'reversible',
    permission: { module: TICKETS, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, status: 'solved' }, { id: EXAMPLE_ID, priority: 'high' }, { id: EXAMPLE_ID, subject: 'Broken blender' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await lockRecords(db, place, [input.id]);
      const row = await visibleTicket(context, input.id, true);
      const now = new Date(deps.now());
      const policy = await policyOf(db, place);
      const set: Record<string, unknown> = {};
      if (input.subject !== undefined) {
        const subject = input.subject.trim();
        if (subject === '') throw invalid('subject', 'The subject needs text; it cannot be empty or only spaces.');
        if (subject !== row.subject) set['subject'] = subject;
      }
      let fields: { before: Record<string, unknown>; after: Record<string, unknown> } | undefined;
      if (input.fields !== undefined && Object.keys(input.fields).length > 0) {
        const record = (await findRecords(db, place, [row.id])).get(row.id);
        const stored = record?.fields ?? {};
        const defs = await loadFields(db, place, TICKET_KIND);
        const next = applyValues(defs, stored, input.fields, hiddenKeys(defs, context.visibility));
        if (!sameValue(next, stored)) fields = { before: stored, after: next };
      }
      if (input.priority !== undefined && input.priority !== row.priority) {
        set['priority'] = input.priority;
        const due = dueDates(policy, input.priority, row.created_at);
        set['responseDueAt'] = row.response_at ? row.response_due_at?.toISOString() ?? null : due.responseDueAt;
        set['resolutionDueAt'] = row.resolution_at ? row.resolution_due_at?.toISOString() ?? null : due.resolutionDueAt;
      }
      if (input.assigneeId !== undefined && input.assigneeId !== row.assignee_id) {
        if (input.assigneeId !== null) await requireStaff(db, place, input.assigneeId, 'assigneeId');
        set['assigneeId'] = input.assigneeId;
      }
      if (input.status !== undefined && input.status !== row.status) {
        set['status'] = input.status;
        if (input.status === 'waiting') set['waitingSince'] = now.toISOString();
        if (row.status === 'waiting' && row.waiting_since && policy) {
          const paused = pausedFor(policy, row.waiting_since, now);
          const due = dueDates(policy, str(set['priority'] ?? row.priority), row.created_at, paused);
          if (!row.response_at) set['responseDueAt'] = due.responseDueAt;
          if (!row.resolution_at) set['resolutionDueAt'] = due.resolutionDueAt;
          set['waitingSince'] = null;
        }
        if (input.status === 'solved' || input.status === 'closed') {
          if (!row.resolution_at) set['resolutionAt'] = now.toISOString();
          if (input.status === 'solved') set['solvedAt'] = now.toISOString();
        }
        if (input.status === 'open' && (row.status === 'solved' || row.status === 'closed')) {
          set['solvedAt'] = null;
          set['resolutionAt'] = null;
        }
      }
      if (Object.keys(set).length === 0 && fields === undefined) return kept(context, await ticketOut(context, db, place, row, deps.now()));
      const after = await writeTicket(db, place, row.id, set, undefined, fields?.after, deps.now());
      logTicket(context, row, after, fields);
      ticketEvents(context, row, after);
      context.activity.event({
        type: 'tickets.updated',
        schemaVersion: 1,
        recordKind: TICKET_KIND,
        recordId: row.id,
        data: { ticketId: row.id, from: { status: row.status, priority: row.priority, assigneeId: row.assignee_id }, to: { status: after.status, priority: after.priority, assigneeId: after.assignee_id }, notify: set['assigneeId'] && after.assignee_id ? [after.assignee_id] : [] },
      });
      return ticketOut(context, db, place, after, deps.now());
    },
  });

  const slaGet = recordTool({
    name: 'sla-policies.get',
    title: 'Read SLA targets',
    description:
      "The Sub-account's first-response target for conversations without a Ticket, the response and resolution targets for Tickets by priority (in business minutes of its business hours), and when the assignee is warned before a breach. With none set, no targets and always open; business hours never saved are always open in the Sub-account's own time zone.",
    input: z.object({}),
    output: SlaPolicy,
    tables: [],
    actionClass: 'read',
    permission: { module: TICKETS, action: 'view' },
    examples: [{}],
    includes: [ZONE_READ],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await one<Row>(db, 'SELECT * FROM sla_policies WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL', [place.subAccountId, place.accountId]);
      const policy = policyOut(row ?? DEFAULT_POLICY);
      if (row?.['hours'] == null) {
        const zone = await context.tools.call(ZONE_READ, { key: 'general.time-zone' });
        const value = zone.ok ? (zone.data as { value?: unknown }).value : undefined;
        if (typeof value === 'string' && isNamedTimeZone(value)) return { ...policy, hours: { ...policy.hours, timeZone: value } };
      }
      return policy;
    },
  });

  const slaSet = recordTool({
    name: 'sla-policies.set',
    title: 'Set SLA targets',
    description:
      "Sets the Sub-account's first-response target for conversations without a Ticket, and the response and resolution targets for Tickets by priority, in business minutes of its business hours, and when to warn the assignee before a breach.",
    input: z.object({
      conversationResponseMinutes: z.number().int().positive().nullable().optional(),
      conversationDueSoonMinutes: z.number().int().positive().nullable().optional(),
      conversationChannelMinutes: z.partialRecord(ChannelKind, z.number().int().positive()).optional(),
      countAutomation: z.boolean().optional(),
      countAi: z.boolean().optional(),
      tickets: z.array(SlaTarget).optional(),
      hours: BusinessHours.optional(),
      warnMinutes: z.number().int().positive().optional(),
    }),
    output: SlaPolicy,
    tables: ['sla_policies'],
    actionClass: 'reversible',
    permission: { module: TICKETS, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [
      { conversationDueSoonMinutes: 10, conversationResponseMinutes: 30, conversationChannelMinutes: {}, tickets: [{ priority: 'high', responseMinutes: 60, resolutionMinutes: 480 }] },
      {
        conversationDueSoonMinutes: 15, conversationResponseMinutes: 45, conversationChannelMinutes: { email: 120 },
        tickets: [{ priority: 'urgent', responseMinutes: 15, resolutionMinutes: 240 }, { priority: 'normal', responseMinutes: 240, resolutionMinutes: null }],
      },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const targets = input.tickets ?? [];
      targets.forEach((t, i) => {
        if (t.resolutionMinutes !== null && t.resolutionMinutes < t.responseMinutes) {
          throw invalid(`tickets.${i}.resolutionMinutes`, `Resolution cannot be due before the response: ${t.resolutionMinutes} minutes is shorter than the ${t.responseMinutes}-minute response target.`);
        }
      });
      const priorities = targets.map((t) => t.priority);
      if (new Set(priorities).size !== priorities.length) throw invalid('tickets', 'Give each priority one target.');
      const existing = await one<Row>(db, 'SELECT * FROM sla_policies WHERE sub_account_id = $1 AND account_id = $2 FOR UPDATE', [place.subAccountId, place.accountId]);
      const current = existing && existing['deleted_at'] === null ? existing : null;
      const next = {
        conversation_response_minutes: input.conversationResponseMinutes !== undefined ? input.conversationResponseMinutes : ((current?.['conversation_response_minutes'] as number | null) ?? null),
        tickets: input.tickets ?? ((current?.['tickets'] as unknown[]) ?? []),
        hours: input.hours ?? ((current?.['hours']) ?? ALWAYS_OPEN),
        warn_minutes: input.warnMinutes ?? ((current?.['warn_minutes'] as number | null) ?? 15),
        conversation_due_soon_minutes:
          input.conversationDueSoonMinutes !== undefined ? input.conversationDueSoonMinutes : ((current?.['conversation_due_soon_minutes'] as number | null) ?? null),
        conversation_channel_minutes: input.conversationChannelMinutes ?? ((current?.['conversation_channel_minutes'] as Record<string, number> | undefined) ?? {}),
        count_automation: input.countAutomation ?? ((current?.['count_automation'] as boolean | undefined) ?? false),
        count_ai: input.countAi ?? ((current?.['count_ai'] as boolean | undefined) ?? true),
        deleted_at: null,
      };
      const dueSoon = next.conversation_due_soon_minutes;
      if (dueSoon !== null) {
        const overdue = [next.conversation_response_minutes, ...Object.values(next.conversation_channel_minutes)].filter((m): m is number => typeof m === 'number');
        if (overdue.some((m) => dueSoon >= m)) throw invalid('conversationDueSoonMinutes', `Due soon (${dueSoon} minutes) must come before every overdue target (${overdue.join(', ')} minutes).`);
      }
      const shown = policyOut(current ?? DEFAULT_POLICY);
      if (sameValue(shown, policyOut(next))) return kept(context, shown);
      let after: Row;
      if (!existing) {
        const made = await one<Row>(
          db,
          `INSERT INTO sla_policies (sub_account_id, account_id, id, conversation_response_minutes, tickets, hours, warn_minutes, conversation_due_soon_minutes, conversation_channel_minutes, count_automation, count_ai)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9::jsonb, $10, $11) RETURNING *`,
          [
            place.subAccountId,
            place.accountId,
            uuidv7(),
            next.conversation_response_minutes,
            JSON.stringify(next.tickets),
            JSON.stringify(next.hours),
            next.warn_minutes,
            next.conversation_due_soon_minutes,
            JSON.stringify(next.conversation_channel_minutes),
            next.count_automation,
            next.count_ai,
          ],
        );
        if (!made) throw new Error('a new SLA policy came back empty');
        logObject(context, SLA_POLICY, null, made);
        after = made;
      } else {
        after = await changeObject(context, db, place, SLA_POLICY, existing, next);
      }
      return policyOut(after);
    },
  });

  const slaReport = recordTool({
    name: 'sla.report',
    title: 'SLA report',
    description: 'Every response and resolution target of the Tickets the caller may see, opened in the period, with its state, and how many were met and breached.',
    input: z.object({ from: Instant.optional(), to: Instant.optional() }),
    output: z.object({
      met: z.number().int().nonnegative(),
      breached: z.number().int().nonnegative(),
      rows: z.array(z.object({ ticketId: Id.nullable(), conversationId: Id, target: z.enum(['response', 'resolution']), state: z.enum(['none', 'running', 'paused', 'met', 'breached']), dueAt: Instant.nullable(), at: Instant.nullable() })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: TICKETS, action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<{ id: string }>(
        db,
        `SELECT t.id FROM tickets t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
         WHERE t.sub_account_id = $1 AND t.account_id = $2 AND r.deleted_at IS NULL AND ($3::timestamptz IS NULL OR t.created_at >= $3) AND ($4::timestamptz IS NULL OR t.created_at <= $4)
         ORDER BY t.created_at, t.id LIMIT 5000`,
        [place.subAccountId, place.accountId, input.from ?? null, input.to ?? null],
      );
      const now = deps.now();
      const out: { ticketId: string | null; conversationId: string; target: 'response' | 'resolution'; state: 'none' | 'running' | 'paused' | 'met' | 'breached'; dueAt: string | null; at: string | null }[] = [];
      for (const { id } of found) {
        const t = await ticketRow(db, place, id);
        if (!t || !(await seesContact(context, db, place, t.contact_id))) continue;
        for (const which of ['response', 'resolution'] as const) {
          const s = targetState(t, which, now);
          if (s.state !== 'none') out.push({ ticketId: t.id, conversationId: t.conversation_id, target: which, ...s });
        }
      }
      return { met: out.filter((r) => r.state === 'met').length, breached: out.filter((r) => r.state === 'breached').length, rows: out };
    },
  });

  const slaWarn = recordTool({
    name: SLA_WARN_TOOL,
    title: 'Warn that a Ticket is about to miss its SLA',
    description:
      "For the platform's timers only: some minutes before a Ticket's response or resolution target falls due (the SLA policy's warning), tells its assignee in a Notification, unless the target was met, paused or moved since.",
    input: DueEvent,
    output: z.object({ ticketId: Id.nullable(), warned: z.array(Id) }),
    tables: ['tickets'],
    actionClass: 'irreversible',
    undo: { none: 'A warning given stays given.' },
    principals: ['system'],
    permission: { module: TICKETS, action: 'view' },
    examples: [{ eventId: EXAMPLE_ID, type: SLA_WARN_EVENT, recordKind: TICKET_KIND, recordId: EXAMPLE_ID, data: { ticketId: EXAMPLE_ID, target: 'response', dueAt: '2027-01-18T09:20:00.000Z' }, activityId: null, occurredAt: '2027-01-18T09:15:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = () => kept(context, { ticketId: null, warned: [] });
      if (!(await takeDue(db, input.eventId))) return none();
      const id = input.recordKind === TICKET_KIND ? input.recordId : null;
      const which = input.data['target'] === 'resolution' ? 'resolution' : input.data['target'] === 'response' ? 'response' : null;
      if (id === null || which === null) return none();
      const row = await ticketRow(db, place, id, true);
      if (!row || row.deleted_at !== null || row.status !== 'open' || row.assignee_id === null) return none();
      const due = which === 'response' ? row.response_due_at : row.resolution_due_at;
      const met = which === 'response' ? row.response_at : row.resolution_at;
      if (met !== null || due === null || new Date(due).toISOString() !== input.data['dueAt'] || new Date(due).getTime() <= deps.now()) return none();
      const minutes = Math.max(1, Math.round((new Date(due).getTime() - deps.now()) / 60_000));
      const title = `"${row.subject}" misses its ${which} target in ${plural(minutes, 'minute')}`;
      context.activity.event({
        type: 'tickets.sla-warning',
        schemaVersion: 1,
        recordKind: TICKET_KIND,
        recordId: row.id,
        data: { ticketId: row.id, conversationId: row.conversation_id, target: which, dueAt: new Date(due).toISOString(), notify: { userIds: [row.assignee_id], kind: 'record.changed', title, body: `The ${which} is due at ${new Date(due).toISOString()}.`, recordId: row.id } },
      });
      return { ticketId: row.id, warned: [row.assignee_id] };
    },
  });

  return [create, get, update, ticketList(deps), slaGet, slaSet, slaReport, slaWarn];
}

export function subjectFrom(body: string | undefined): string {
  const text = (body ?? '').replace(/\s+/g, ' ').trim();
  return text === '' ? 'Ticket' : text.slice(0, 200);
}

function ticketEvents(context: ToolContext, before: TicketRow, after: TicketRow): void {
  const base = { schemaVersion: 1, recordKind: TICKET_KIND, recordId: after.id } as const;
  const facts = { ticketId: after.id, conversationId: after.conversation_id, contactId: after.contact_id, status: after.status, priority: after.priority, assigneeId: after.assignee_id };
  if (before.status !== after.status) context.activity.event({ ...base, type: 'tickets.status-changed', data: { ...facts, from: before.status } });
  if (before.priority !== after.priority) context.activity.event({ ...base, type: 'tickets.priority-changed', data: { ...facts, from: before.priority } });
  if (before.assignee_id !== after.assignee_id && after.assignee_id !== null) context.activity.event({ ...base, type: 'tickets.assigned', data: { ...facts, from: before.assignee_id } });
}

const TicketSort = z.enum(['newest', 'oldest', 'next-due']);
const TicketFilter = z.object({
  status: listParam(TicketStatus).optional(),
  priority: listParam(Priority).optional(),
  assignee: z.union([z.literal('me'), z.literal('nobody'), Id]).optional(),
  sla: listParam(TargetState).optional(),
  contactId: Id.optional(),
  recordId: Id.optional(),
  tags: listParam(z.string().trim().min(1)).optional(),
});

const MAX_TICKETS = 200;

function stateSql(due: string, at: string, now: string): string {
  return `CASE WHEN ${at} IS NOT NULL THEN CASE WHEN ${due} IS NOT NULL AND ${at} > ${due} THEN 'breached' ELSE 'met' END
    WHEN ${due} IS NULL THEN 'none' WHEN ${due} < ${now} THEN 'breached' WHEN t.status = 'waiting' THEN 'paused' ELSE 'running' END`;
}

function ticketList(deps: Deps): AnyTool {
  return recordTool({
    name: 'tickets.list',
    title: 'Ticket queue',
    description:
      "The Sub-account's Tickets as one queue, newest first unless sorted oldest or by next due (the soonest running SLA target first). Filters combine: status (open and waiting unless given), priority, assignee (me, nobody or a User), SLA state, the Contact, a linked Record (a Company or an Opportunity) and tags (every one given). Only Tickets whose Contact the caller sees, never one in the trash; count is every match. At most 200 a page.",
    input: z.object({
      filter: jsonParam(TicketFilter).optional(),
      sort: TicketSort.optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(MAX_TICKETS).optional(),
    }),
    output: z.object({ tickets: z.array(Ticket), count: z.number().int().nonnegative(), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: TICKETS, action: 'view' },
    examples: [{}, { filter: { status: ['open'], assignee: 'nobody' }, sort: 'next-due', limit: 50 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const filter = input.filter ?? {};
      const sort = input.sort ?? 'newest';
      const limit = input.limit ?? 50;
      const key = listKey({ filter, sort });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const params: unknown[] = [place.subAccountId, place.accountId];
      const add = (value: unknown) => {
        params.push(value);
        return `$${params.length}`;
      };
      const where = ['t.sub_account_id = $1', 't.account_id = $2', 'r.deleted_at IS NULL', visibleSql('t.contact_id', context.visibility, params)];
      where.push(`t.status = ANY (${add(filter.status ?? ['open', 'waiting'])}::text[])`);
      if (filter.priority) where.push(`t.priority = ANY (${add(filter.priority)}::text[])`);
      if (filter.assignee === 'nobody') where.push('t.assignee_id IS NULL');
      else if (filter.assignee === 'me') {
        const me = actingUser(context.tenant);
        where.push(me === null ? 'FALSE' : `t.assignee_id = ${add(me)}`);
      } else if (filter.assignee !== undefined) where.push(`t.assignee_id = ${add(filter.assignee)}`);
      if (filter.contactId) where.push(`t.contact_id = ${add(filter.contactId)}`);
      if (filter.recordId) {
        const other = add(filter.recordId);
        where.push(`EXISTS (SELECT 1 FROM record_links l JOIN records o ON o.sub_account_id = l.sub_account_id AND o.account_id = l.account_id AND o.id = ${other} AND o.deleted_at IS NULL
          WHERE l.sub_account_id = $1 AND l.account_id = $2 AND l.deleted_at IS NULL AND ((l.from_id = t.id AND l.to_id = ${other}) OR (l.to_id = t.id AND l.from_id = ${other})))`);
      }
      for (const tag of filter.tags ?? []) {
        where.push(`EXISTS (SELECT 1 FROM record_tags rt JOIN tags tg ON tg.sub_account_id = rt.sub_account_id AND tg.account_id = rt.account_id AND tg.id = rt.tag_id AND tg.deleted_at IS NULL
          WHERE rt.sub_account_id = $1 AND rt.account_id = $2 AND rt.record_id = t.id AND lower(tg.name) = lower(${add(tag)}))`);
      }
      let now: string | null = null;
      const at = () => (now ??= `${add(new Date(deps.now()).toISOString())}::timestamptz`);
      const response = () => stateSql('t.response_due_at', 't.response_at', at());
      const resolution = () => stateSql('t.resolution_due_at', 't.resolution_at', at());
      if (filter.sla) {
        const states = add(filter.sla);
        where.push(`((${response()}) = ANY (${states}::text[]) OR (${resolution()}) = ANY (${states}::text[]))`);
      }
      const order =
        sort === 'oldest'
          ? 't.created_at, t.id'
          : sort === 'next-due'
            ? `LEAST(CASE WHEN (${response()}) = 'running' THEN t.response_due_at END, CASE WHEN (${resolution()}) = 'running' THEN t.resolution_due_at END) ASC NULLS LAST, t.created_at, t.id`
            : 't.created_at DESC, t.id DESC';
      const found = await rows<TicketRow & { total: string }>(
        db,
        `SELECT ${TICKET_COLUMNS}, count(*) OVER () AS total
           FROM tickets t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
          WHERE ${where.join(' AND ')}
          ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`,
        params,
      );
      let count = found[0] ? Number(found[0].total) : 0;
      if (!found[0] && offset > 0) {
        const counted = await one<{ n: string }>(
          db,
          `SELECT count(*) AS n FROM tickets t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id WHERE ${where.join(' AND ')}`,
          params,
        );
        count = Number(counted?.n ?? 0);
      }
      return {
        tickets: await ticketsOut(context, db, place, found, deps.now()),
        count,
        cursor: found.length > 0 && offset + found.length < count ? writeCursor(offset + found.length, key) : null,
      };
    },
  });
}
