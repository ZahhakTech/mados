// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { databaseNow } from '@mados/db';
import { cancelEvents, scheduleEvent } from '@mados/engine';
import type { JsonObject } from '@mados/outbox';
import { bumpVersions, findRecords, hiddenKeys, iso, json, linkedRecords, loadFields, lockRecords, one, rows, saveStates, seenIds, stateOf, tagsByIds, valuesByKey, type Place, type RecordUndoTarget } from '@mados/record-core';
import { uuidv7, type PrincipalKind, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import type { BusinessHours, Ticket, SlaTarget } from './schemas.ts';
import { ALWAYS_OPEN, addBusinessMinutes, businessMinutesBetween } from './sla.ts';
import { seenContacts } from './store.ts';

export const TICKET_KIND = 'ticket';

export interface TicketRow {
  id: string;
  conversation_id: string;
  contact_id: string;
  subject: string;
  status: 'open' | 'waiting' | 'solved' | 'closed';
  priority: 'low' | 'normal' | 'high' | 'urgent';
  assignee_id: string | null;
  response_due_at: Date | null;
  response_at: Date | null;
  resolution_due_at: Date | null;
  resolution_at: Date | null;
  waiting_since: Date | null;
  solved_at: Date | null;
  created_at: Date;
  deleted_at: Date | null;
  version: string;
}

export const TICKET_COLUMNS = `t.id, t.conversation_id, t.contact_id, t.subject, t.status, t.priority, t.assignee_id, t.response_due_at, t.response_at,
  t.resolution_due_at, t.resolution_at, t.waiting_since, t.solved_at, t.created_at, r.deleted_at, r.version`;

export async function ticketRow(db: ClientBase, place: Place, id: string, lock = false): Promise<TicketRow | null> {
  if (lock) await lockRecords(db, place, [id]);
  return (
    (await one<TicketRow>(
      db,
      `SELECT ${TICKET_COLUMNS} FROM tickets t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
       WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.id = $3 ${lock ? 'FOR UPDATE OF t' : ''}`,
      [place.subAccountId, place.accountId, id],
    )) ?? null
  );
}

export async function ticketsSeen(context: ToolContext, place: Place, records: readonly { id: string }[]): Promise<Set<string>> {
  const db = context.db;
  if (!db || records.length === 0) return new Set();
  const found = await rows<{ id: string; contact_id: string }>(db, 'SELECT id, contact_id FROM tickets WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [
    place.subAccountId,
    place.accountId,
    records.map((r) => r.id),
  ]);
  const seen = await seenContacts(context, db, place, found.map((t) => t.contact_id));
  return new Set(found.filter((t) => seen.has(t.contact_id)).map((t) => t.id));
}

export async function insertTicket(
  db: ClientBase,
  place: Place,
  t: { conversationId: string; contactId: string; subject: string; priority: TicketRow['priority']; assigneeId: string | null; openedAt: Date },
): Promise<TicketRow> {
  const id = uuidv7();
  const due = dueDates(await policyOf(db, place), t.priority, t.openedAt);
  await db.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, '${TICKET_KIND}', $3)`, [place.subAccountId, place.accountId, id]);
  await db.query(`INSERT INTO record_state (sub_account_id, account_id, record_id, kind) VALUES ($1, $2, $3, '${TICKET_KIND}')`, [place.subAccountId, place.accountId, id]);
  await db.query(
    `INSERT INTO tickets (sub_account_id, account_id, id, conversation_id, contact_id, subject, priority, assignee_id, response_due_at, resolution_due_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [place.subAccountId, place.accountId, id, t.conversationId, t.contactId, t.subject, t.priority, t.assigneeId, due.responseDueAt, due.resolutionDueAt, t.openedAt.toISOString()],
  );
  const row = await ticketRow(db, place, id);
  if (!row) throw new Error('a new Ticket came back empty');
  await keepSlaEvents(db, place, row, t.openedAt.getTime());
  return row;
}

export async function openTicketOf(db: ClientBase, place: Place, conversationId: string): Promise<TicketRow | null> {
  return (
    (await one<TicketRow>(
      db,
      `SELECT ${TICKET_COLUMNS} FROM tickets t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
       WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.conversation_id = $3 AND t.status IN ('open', 'waiting') AND r.deleted_at IS NULL
       ORDER BY t.created_at DESC LIMIT 1`,
      [place.subAccountId, place.accountId, conversationId],
    )) ?? null
  );
}

export async function latestTicketOf(db: ClientBase, place: Place, conversationId: string): Promise<TicketRow | null> {
  return (
    (await one<TicketRow>(
      db,
      `SELECT ${TICKET_COLUMNS} FROM tickets t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
       WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.conversation_id = $3 AND r.deleted_at IS NULL ORDER BY t.created_at DESC LIMIT 1`,
      [place.subAccountId, place.accountId, conversationId],
    )) ?? null
  );
}

export function ticketSnapshot(t: TicketRow, fields?: Record<string, unknown>): JsonObject {
  return json({
    conversationId: t.conversation_id,
    contactId: t.contact_id,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    assigneeId: t.assignee_id,
    responseDueAt: iso(t.response_due_at),
    responseAt: iso(t.response_at),
    resolutionDueAt: iso(t.resolution_due_at),
    resolutionAt: iso(t.resolution_at),
    waitingSince: iso(t.waiting_since),
    solvedAt: iso(t.solved_at),
    deletedAt: iso(t.deleted_at),
    ...(fields === undefined ? {} : { fields }),
  });
}

export function logTicket(context: ToolContext, before: TicketRow | null, after: TicketRow, fields?: { before: Record<string, unknown>; after: Record<string, unknown> }): void {
  context.activity.change({
    recordKind: TICKET_KIND,
    recordId: after.id,
    before: before === null ? null : ticketSnapshot(before, fields?.before),
    after: ticketSnapshot(after, fields?.after),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

const TYPED: Readonly<Record<string, string>> = {
  subject: 'subject',
  status: 'status',
  priority: 'priority',
  assigneeId: 'assignee_id',
  responseDueAt: 'response_due_at',
  responseAt: 'response_at',
  resolutionDueAt: 'resolution_due_at',
  resolutionAt: 'resolution_at',
  waitingSince: 'waiting_since',
  solvedAt: 'solved_at',
};

export async function writeTicket(db: ClientBase, place: Place, id: string, set: Record<string, unknown>, deletedAt?: string | null, fields?: Record<string, unknown>, now?: number): Promise<TicketRow> {
  const entries = Object.entries(set).filter(([key]) => key in TYPED);
  if (entries.length) {
    await db.query(
      `UPDATE tickets SET ${entries.map(([key], i) => `${TYPED[key] ?? key} = $${i + 4}`).join(', ')}
       WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
      [place.subAccountId, place.accountId, id, ...entries.map(([, value]) => value ?? null)],
    );
  }
  let bumped = false;
  if (deletedAt !== undefined || fields !== undefined) {
    const record = (await findRecords(db, place, [id], { lock: true })).get(id);
    if (!record) throw new Error(`the Ticket ${id} has no identity row`);
    const next = { ...stateOf(record), ...(deletedAt === undefined ? {} : { deletedAt }), ...(fields === undefined ? {} : { fields }) };
    const lines = await saveStates(db, place, [{ record, next }], (kind) => loadFields(db, place, kind));
    bumped = lines.length > 0;
  }
  if (!bumped) await bumpVersions(db, place, [id]);
  const row = await ticketRow(db, place, id);
  if (!row) throw new Error(`the Ticket ${id} is gone`);
  await keepSlaEvents(db, place, row, now ?? (await databaseNow(db)).getTime());
  return row;
}

export const SLA_WARN_EVENT = 'tickets.sla-warning-due';
export const SLA_WARN_TOOL = 'tickets.sla.warn';

async function keepSlaEvents(db: ClientBase, place: Place, row: TicketRow, now: number): Promise<void> {
  const running = row.deleted_at === null && row.status === 'open';
  const warnMinutes = running ? ((await policyOf(db, place))?.warnMinutes ?? 0) : 0;
  for (const target of ['response', 'resolution'] as const) {
    const due = target === 'response' ? row.response_due_at : row.resolution_due_at;
    const met = target === 'response' ? row.response_at : row.resolution_at;
    const key = `ticket-sla:${row.id}:${target}`;
    const warnKey = `ticket-sla-warn:${row.id}:${target}`;
    if (running && due !== null && met === null) {
      const dueAt = new Date(due).toISOString();
      await scheduleEvent(db, {
        key,
        type: 'tickets.sla-missed',
        recordKind: TICKET_KIND,
        recordId: row.id,
        data: { ticketId: row.id, conversationId: row.conversation_id, contactId: row.contact_id, status: row.status, priority: row.priority, assigneeId: row.assignee_id, target, dueAt },
        at: new Date(due),
        now,
      });
      const warnAt = new Date(due).getTime() - warnMinutes * 60_000;
      if (warnMinutes > 0 && new Date(due).getTime() > now) {
        await scheduleEvent(db, { key: warnKey, type: SLA_WARN_EVENT, recordKind: TICKET_KIND, recordId: row.id, data: { ticketId: row.id, target, dueAt }, at: new Date(Math.max(warnAt, now)), now, tool: SLA_WARN_TOOL });
      } else {
        await cancelEvents(db, warnKey);
      }
    } else {
      await cancelEvents(db, key);
      await cancelEvents(db, warnKey);
    }
  }
}

export const ticketUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    return (await lockRecords(db, place, [id])).get(id) ?? null;
  },
  async restore(db, place, id, state) {
    if (state === null || typeof state !== 'object') {
      const row = await writeTicket(db, place, id, {}, (await databaseNow(db)).toISOString());
      return { version: Number(row.version) };
    }
    const snapshot = state as Record<string, unknown>;
    const deletedAt = typeof snapshot['deletedAt'] === 'string' ? snapshot['deletedAt'] : null;
    const fields = snapshot['fields'];
    const row = await writeTicket(db, place, id, snapshot, deletedAt, fields !== null && typeof fields === 'object' ? (fields as Record<string, unknown>) : undefined);
    return { version: Number(row.version) };
  },
  async describe(db, place, id) {
    const row = await ticketRow(db, place, id);
    return row ? `it is now "${row.subject}", ${row.status}, ${row.priority} priority${row.deleted_at ? ', in the trash' : ''}` : 'it is gone';
  },
};

export interface Policy {
  id: string;
  conversationResponseMinutes: number | null;
  tickets: z.infer<typeof SlaTarget>[];
  hours: BusinessHours;
  warnMinutes: number;
  version: number;
}

export async function policyOf(db: ClientBase, place: Place): Promise<Policy | null> {
  const row = await one<{ id: string; conversation_response_minutes: number | null; tickets: Policy['tickets']; hours: BusinessHours; warn_minutes: number; version: string }>(
    db,
    'SELECT id, conversation_response_minutes, tickets, hours, warn_minutes, version FROM sla_policies WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL',
    [place.subAccountId, place.accountId],
  );
  return row
    ? { id: row.id, conversationResponseMinutes: row.conversation_response_minutes, tickets: row.tickets, hours: row.hours, warnMinutes: row.warn_minutes, version: Number(row.version) }
    : null;
}

export function dueDates(policy: Policy | null, priority: string, openedAt: Date, pausedMinutes = 0): { responseDueAt: string | null; resolutionDueAt: string | null } {
  const target = policy?.tickets.find((t) => t.priority === priority);
  if (!policy || !target) return { responseDueAt: null, resolutionDueAt: null };
  const hours = policy.hours ?? ALWAYS_OPEN;
  const at = (minutes: number | null) => (minutes === null ? null : (addBusinessMinutes(openedAt, minutes + pausedMinutes, hours)?.toISOString() ?? null));
  return { responseDueAt: at(target.responseMinutes), resolutionDueAt: at(target.resolutionMinutes) };
}

export function pausedFor(policy: Policy | null, since: Date, until: Date): number {
  return policy ? businessMinutesBetween(since, until, policy.hours) : 0;
}

type TargetOut = { state: 'none' | 'running' | 'paused' | 'met' | 'breached'; dueAt: string | null; at: string | null };

function target(due: Date | null, at: Date | null, waiting: boolean, now: number): TargetOut {
  const dueAt = iso(due);
  const metAt = iso(at);
  if (at !== null) return { state: due !== null && at.getTime() > due.getTime() ? 'breached' : 'met', dueAt, at: metAt };
  if (due === null) return { state: 'none', dueAt, at: null };
  if (due.getTime() < now) return { state: 'breached', dueAt, at: null };
  return { state: waiting ? 'paused' : 'running', dueAt, at: null };
}

export async function ticketsOut(context: ToolContext, db: ClientBase, place: Place, list: readonly TicketRow[], now: number): Promise<z.input<typeof Ticket>[]> {
  if (list.length === 0) return [];
  const ids = list.map((t) => t.id);
  const messages = await rows<{ id: string; conversation_id: string; ticket_id: string | null; at: Date }>(
    db,
    `SELECT id, conversation_id, ticket_id, at FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND ticket_id = ANY ($3::uuid[]) AND deleted_at IS NULL ORDER BY at, id`,
    [place.subAccountId, place.accountId, ids],
  );
  const records = await findRecords(db, place, ids);
  const tags = new Map((await tagsByIds(db, place, [...new Set([...records.values()].flatMap((r) => r.tagIds))])).map((tag) => [tag.id, tag.name]));
  const defs = await loadFields(db, place, TICKET_KIND);
  const hidden = hiddenKeys(defs, context.visibility);
  const linked = await linkedRecords(db, place, ids);
  const others = await findRecords(db, place, [...linked.values()].flat().map((l) => l.id));
  const seen = await seenIds(context, place, others.values());
  return list.map((t) => {
    const record = records.get(t.id);
    return {
      id: t.id,
      conversationId: t.conversation_id,
      contactId: t.contact_id,
      subject: t.subject,
      status: t.status,
      priority: t.priority,
      assigneeId: t.assignee_id,
      tags: (record?.tagIds ?? []).map((tagId) => tags.get(tagId)).filter((name) => name !== undefined).sort((a, b) => a.localeCompare(b)),
      fields: valuesByKey(defs, record?.fields ?? {}, hidden),
      links: (linked.get(t.id) ?? []).filter((l) => seen.has(l.id)),
      messageIds: messages.filter((m) => m.ticket_id === t.id).map((m) => m.id),
      sla: {
        response: target(t.response_due_at, t.response_at, t.status === 'waiting', now),
        resolution: target(t.resolution_due_at, t.resolution_at, t.status === 'waiting', now),
      },
      createdAt: t.created_at.toISOString(),
      solvedAt: iso(t.solved_at),
      deletedAt: iso(t.deleted_at),
    };
  });
}

export async function ticketOut(context: ToolContext, db: ClientBase, place: Place, t: TicketRow, now: number): Promise<z.input<typeof Ticket>> {
  const [out] = await ticketsOut(context, db, place, [t], now);
  if (!out) throw new Error('a Ticket read back empty');
  return out;
}

export function targetState(t: TicketRow, which: 'response' | 'resolution', now: number): TargetOut {
  return which === 'response' ? target(t.response_due_at, t.response_at, t.status === 'waiting', now) : target(t.resolution_due_at, t.resolution_at, t.status === 'waiting', now);
}

export function answersTickets(kind: PrincipalKind): boolean {
  return !['live-ai-agent', 'workflow', 'workflow-ai-step', 'routine', 'system'].includes(kind);
}

export async function ticketAnswered(context: ToolContext, db: ClientBase, place: Place, ticket: TicketRow, at: string): Promise<void> {
  if (ticket.response_at !== null) return;
  await lockRecords(db, place, [ticket.id]);
  const after = await writeTicket(db, place, ticket.id, { responseAt: at }, undefined, undefined, Date.parse(at));
  logTicket(context, ticket, after);
}

export async function ticketOnInbound(context: ToolContext, db: ClientBase, place: Place, conversationId: string, at: Date): Promise<TicketRow | null> {
  const ticket = await latestTicketOf(db, place, conversationId);
  if (!ticket) return null;
  if (ticket.status === 'open') return ticket;
  const policy = await policyOf(db, place);
  if (ticket.status === 'waiting') {
    await lockRecords(db, place, [ticket.id]);
    const paused = ticket.waiting_since ? pausedFor(policy, ticket.waiting_since, at) : 0;
    const shift = (due: Date | null) => (due === null || policy === null ? iso(due) : (addBusinessMinutes(due, paused, policy.hours)?.toISOString() ?? iso(due)));
    const after = await writeTicket(db, place, ticket.id, { status: 'open', waitingSince: null, responseDueAt: shift(ticket.response_due_at), resolutionDueAt: shift(ticket.resolution_due_at) }, undefined, undefined, at.getTime());
    logTicket(context, ticket, after);
    return after;
  }
  if (ticket.status === 'solved' && ticket.solved_at && at.getTime() - ticket.solved_at.getTime() <= 7 * 86_400_000) {
    await lockRecords(db, place, [ticket.id]);
    const after = await writeTicket(db, place, ticket.id, { status: 'open', solvedAt: null, resolutionAt: null }, undefined, undefined, at.getTime());
    logTicket(context, ticket, after);
    return after;
  }
  return null;
}
