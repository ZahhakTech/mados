// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { RECORDS_CHANGED } from '@mados/engine';
import { findRecords, loadFields, standardValues, type Place } from '@mados/record-core';
import { sameValue } from '@mados/tools';
import type { ClientBase } from 'pg';
import { CAMPAIGN_APPROVED, CAMPAIGN_REJECTED, TRIGGER_CATALOGUE, type Facts, type Fires, type Read } from './catalogue.ts';
import type { Step } from './schemas.ts';
import { isWithheld, type Need } from './sight.ts';



export interface ListenedEvent {
  eventId: string;
  type: string;
  recordKind: string | null;
  recordId: string | null;
  data: Record<string, unknown>;
  activityId: string | null;
  occurredAt: string;
}

export interface Firing {
  kind: string;
  recordKind: string | null;
  recordId: string | null;
  facts: Record<string, unknown>;
  values?: Readonly<Record<string, readonly string[]>>;
  withheld?: readonly string[];
  needs?: Readonly<Record<string, Need>>;
}

export const LISTENS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  TRIGGER_CATALOGUE.filter((spec) => spec.from.length > 0).map((spec) => [spec.kind, spec.from.map((source) => (typeof source === 'string' ? source : source.event))]),
);

const FIRES = new Map<string, { kind: string; fires: Fires }[]>();
for (const spec of TRIGGER_CATALOGUE) {
  for (const fires of spec.from) if (typeof fires !== 'string') FIRES.set(fires.event, [...(FIRES.get(fires.event) ?? []), { kind: spec.kind, fires }]);
}

export const GOAL_EVENTS: Readonly<Record<string, string>> = { booking: 'appointment.booked', click: 'email.clicked', reply: 'message.received' };
export const WAIT_EVENTS: Readonly<Record<string, string>> = {
  reply: 'message.received',
  'email-open': 'email.opened',
  'task-completed': 'task.completed',
  'appointment-booked': 'appointment.booked',
  'user-reply': 'message.user-replied',
  'link-click': 'trigger-link.clicked',
};

export const PAYMENT_SETTLED = 'payments.payment.settled';

export const CALL_OUTCOMES = ['phone.call.answered', 'calls.ended'] as const;

export const APPOINTMENT_CHANGES = ['calendars.booking.rescheduled', 'calendars.booking.cancelled'] as const;

export function waitedTypes(steps: readonly Step[]): string[] {
  const out = new Set<string>();
  const types: Readonly<Record<string, string>> = {
    'appointment.booked': 'calendars.booking.created',
    'email.clicked': 'email.clicked',
    'email.opened': 'email.opened',
    'message.received': 'conversations.message.received',
    'task.completed': 'tasks.completed',
  };
  out.add('contacts.erased');
  for (const step of steps) {
    if (step.disabled) continue;
    if (step.kind === 'goal') {
      if (step.condition.tag !== undefined) out.add(RECORDS_CHANGED);
      const kind = step.condition.event === undefined ? undefined : GOAL_EVENTS[step.condition.event];
      if (kind) out.add(types[kind] ?? kind);
    } else if (step.kind === 'ab-test') {
      const kind = GOAL_EVENTS[step.goal.event];
      if (kind) out.add(types[kind] ?? kind);
    } else if (step.kind === 'approval' && step.about === 'post') {
      out.add(CAMPAIGN_APPROVED);
      out.add(CAMPAIGN_REJECTED);
    } else if (step.kind === 'charge') {
      out.add(PAYMENT_SETTLED);
    } else if (step.kind === 'call') {
      for (const type of CALL_OUTCOMES) out.add(type);
    } else if (step.kind === 'ai-call') {
      out.add('calls.ended');
    } else if (step.kind === 'interactive') {
      out.add(types['message.received'] ?? 'conversations.message.received');
    } else if (step.kind === 'wait') {
      if (step.until?.field !== undefined) out.add(RECORDS_CHANGED);
      if (step.until?.appointment !== undefined) for (const type of APPOINTMENT_CHANGES) out.add(type);
      const kind = step.event === undefined ? undefined : WAIT_EVENTS[step.event.kind];
      const own = kind === undefined ? undefined : types[kind];
      if (kind) for (const type of own === undefined ? (LISTENS[kind] ?? []) : [own]) out.add(type);
      if (step.conditions !== undefined) out.add(RECORDS_CHANGED);
    }
  }
  return [...out];
}

export function listenedTypes(triggers: readonly { kind: string }[]): string[] {
  return [...new Set(triggers.flatMap((t) => LISTENS[t.kind] ?? []))].sort();
}

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

function termsOf(data: Record<string, unknown>): boolean | null {
  if (typeof data['termsAccepted'] === 'boolean') return data['termsAccepted'];
  const answers = data['answers'];
  if (answers === null || typeof answers !== 'object' || Array.isArray(answers) || !Object.hasOwn(answers, 'terms')) return null;
  const ticked = (answers as Record<string, unknown>)['terms'];
  if (Array.isArray(ticked)) return ticked.length > 0;
  return ticked === true || (typeof ticked === 'string' && ['true', 'yes', 'on', '1', 'accepted'].includes(ticked.trim().toLowerCase()));
}

function pathOf(data: Record<string, unknown>): string | null {
  let path = str(data['path']);
  if (path === null) {
    const url = str(data['url']);
    if (url === null) return null;
    try {
      path = new URL(url).pathname;
    } catch {
      return null;
    }
  }
  return path.length > 1 ? path.replace(/\/+$/, '') || '/' : path;
}
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

async function actorOf(db: ClientBase, event: ListenedEvent): Promise<Record<string, unknown> | null> {
  if (event.activityId === null) return null;
  const { rows } = await db.query<{ principal_kind: string; principal_id: string; on_behalf_of: string | null }>(
    'SELECT principal_kind, principal_id, on_behalf_of FROM activity_log WHERE account_id = tenancy.account_id() AND id = $1',
    [event.activityId],
  );
  const row = rows[0];
  if (!row) return null;
  return { kind: row.principal_kind, id: row.principal_id, ...(row.on_behalf_of ? { onBehalfOf: row.on_behalf_of } : {}) };
}

async function changeOf(db: ClientBase, event: ListenedEvent): Promise<{ before: Record<string, unknown> | null; after: Record<string, unknown> | null; lines: number }> {
  if (event.activityId === null || event.recordId === null) return { before: null, after: null, lines: 0 };
  const { rows } = await db.query<{ before: Record<string, unknown> | null; after: Record<string, unknown> | null }>(
    `SELECT before, after FROM activity_log_lines
      WHERE account_id = tenancy.account_id() AND entry_id = $1 AND record_id = $2 AND record_kind = $3
        AND ($4::bigint IS NULL OR version_after = $4) ORDER BY line`,
    [event.activityId, event.recordId, event.recordKind, typeof event.data['version'] === 'number' ? event.data['version'] : null],
  );
  let before: Record<string, unknown> | null = null;
  let after: Record<string, unknown> | null = null;
  for (const row of rows) {
    if (row.before) before = { ...(before ?? {}), ...row.before };
    if (row.after) after = { ...(after ?? {}), ...row.after };
  }
  return { before, after, lines: rows.length };
}

function flat(state: Record<string, unknown> | null, keys: ReadonlyMap<string, string> = new Map(), within?: Map<string, string>): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (!state) return out;
  for (const [key, value] of Object.entries(state)) {
    if (['sharedState', 'tagIds', 'followerIds', 'version', 'updatedAt'].includes(key)) continue;
    if (isObject(value) && !('$secret' in value)) {
      for (const [inner, v] of Object.entries(value)) {
        const name = (key === 'fields' ? keys.get(inner) : undefined) ?? inner;
        out.set(name, v);
        if (key !== 'fields') within?.set(name, key);
      }
    } else out.set(key, value);
  }
  return out;
}

async function placeHere(db: ClientBase): Promise<Place | null> {
  const { rows } = await db.query<{ sub: string | null; account: string | null }>('SELECT tenancy.sub_account_id()::text AS sub, tenancy.account_id()::text AS account');
  const place = rows[0];
  return place?.sub && place.account ? { subAccountId: place.sub, accountId: place.account } : null;
}

async function recordShape(db: ClientBase, lineKind: string, recordId: string, withFields: boolean): Promise<{ kind: string; keys: Map<string, string> }> {
  const place = await placeHere(db);
  if (!place) return { kind: lineKind, keys: new Map() };
  const kind = (await findRecords(db, place, [recordId])).get(recordId)?.kind ?? lineKind;
  if (!withFields) return { kind, keys: new Map() };
  return { kind, keys: new Map((await loadFields(db, place, kind, { deleted: true })).map((d) => [d.id, d.key])) };
}


async function contactsAmong(db: ClientBase, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const place = await placeHere(db);
  if (!place) return [];
  const found = await findRecords(db, place, [...ids]);
  return ids.filter((id, i) => ids.indexOf(id) === i && found.get(id)?.kind === 'contact');
}

async function tagNames(db: ClientBase, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await db.query<{ name: string }>('SELECT name FROM tags WHERE account_id = tenancy.account_id() AND sub_account_id = tenancy.sub_account_id() AND id = ANY ($1::uuid[])', [[...ids]]);
  return rows.map((r) => r.name);
}

export async function firingsOf(db: ClientBase, event: ListenedEvent): Promise<Firing[]> {
  const data = event.data;
  const actor = await actorOf(db, event);
  if (actor?.['kind'] === 'import') return [];
  if (data['history'] === true) return [];
  const told = Object.fromEntries(Object.entries(data).filter(([key]) => key !== 'notify' && key !== 'attention'));
  const base = { ...told, ...(actor ? { actor } : {}), eventId: event.eventId, at: event.occurredAt };
  const contactId = str(data['contactId']) ?? (event.recordKind === 'contact' ? event.recordId : null);
  const onRecord = (kind: string, extra: Record<string, unknown> = {}): Firing[] =>
    event.recordId && event.recordKind ? [{ kind, recordKind: event.recordKind, recordId: event.recordId, facts: { ...base, ...extra } }] : [];
  const onContact = (kind: string, extra: Record<string, unknown> = {}): Firing[] => (contactId ? [{ kind, recordKind: 'contact', recordId: contactId, facts: { ...base, ...extra } }] : []);
  const own = { ...(actor ? { actor } : {}), eventId: event.eventId, at: event.occurredAt };
  const onContactWith = (kind: string, facts: Record<string, unknown>): Firing[] => (contactId ? [{ kind, recordKind: 'contact', recordId: contactId, facts: { ...own, contactId, ...facts } }] : []);
  const catalogued = (): Firing[] =>
    (FIRES.get(event.type) ?? []).flatMap(({ kind, fires }) => {
      if (fires.when && !fires.when(data)) return [];
      if (fires.only) return onContactWith(kind, factsOf(fires.only, event));
      const extra = factsOf(fires.plus ?? [], event);
      if (fires.on === 'record') return onRecord(kind, extra);
      if (fires.on === 'contact' || (fires.on === 'contact-or-none' && contactId)) return onContact(kind, extra);
      return [{ kind, recordKind: null, recordId: null, facts: { ...base, ...extra } }];
    });

  switch (event.type) {
    case RECORDS_CHANGED:
      return changeFirings(db, event, actor);
    case 'contacts.created': {
      const who = event.recordId === null ? {} : await contactFacts(db, event.recordId);
      return [...onRecord('contact.created', who), ...onRecord('record.created', { kind: 'contact', ...who })];
    }
    case 'tasks.created': {
      const ids = Array.isArray(data['recordIds']) ? data['recordIds'].filter((x): x is string => typeof x === 'string') : [];
      const contacts = await contactsAmong(db, ids);
      const facts = { ...own, taskId: data['taskId'] ?? event.recordId, projectId: data['projectId'] ?? null, parentId: data['parentId'] ?? null };
      return [...onRecord('record.created', { kind: event.recordKind }), ...contacts.map((id) => ({ kind: 'task.added', recordKind: 'contact', recordId: id, facts: { ...facts, contactId: id } }))];
    }
    case 'contacts.dnd.changed': {
      const channels = Array.isArray(data['channels']) ? data['channels'].map(String) : [];
      return channels.flatMap((channel) => onRecord('dnd.changed', { channel, on: data['on'] === true }));
    }
    case 'tasks.completed': {
      const ids = Array.isArray(data['recordIds']) ? data['recordIds'].map(String) : [];
      const taskId = str(data['taskId']) ?? event.recordId;
      const place = taskId === null || ids.length === 0 ? null : await placeHere(db);
      const title = place === null || taskId === null ? undefined : (await standardValues(db, place, 'task', [taskId], ['title'])).get(taskId)?.['title'];
      const told = typeof title === 'string' && title !== '' ? { title } : {};
      return ids.map((id) => ({
        kind: 'task.completed',
        recordKind: 'contact',
        recordId: id,
        facts: { ...base, taskId, ...told },
      }));
    }
    case 'conversations.message.sent': {
      const by = isObject(data['by']) ? data['by'] : actor;
      if (!by || by['kind'] !== 'user') return [];
      return onContact('message.user-replied', { actor: by });
    }
    case 'tickets.opened':
      return [...onRecord('ticket.opened'), ...onRecord('record.created', { kind: 'ticket' })];
    case 'payments.payment.settled':
      return onContact('payment.settled');
    case 'phone.call.answered':
      return onContact('call.answered');
    case 'email.clicked':
    case 'email.opened':
      return onContactWith(event.type, { emailId: data['emailId'] ?? null, messageId: data['messageId'] ?? null, templateId: data['templateId'] ?? null, ...picked(data, ['human', 'url', 'link']) });
    case 'email-events.recorded': {
      if (data['test'] === true || (data['type'] !== 'bounced' && data['type'] !== 'complained')) return [];
      const bounced = data['type'] === 'bounced';
      return onContactWith('email.event', { event: data['type'], emailId: data['emailId'] ?? null, messageId: data['messageId'] ?? null, bounce: bounced ? (data['bounce'] ?? null) : null, permanent: bounced ? data['bounce'] !== 'temporary' : null });
    }
    case 'payments.document.completed': {
      const ids = Array.isArray(data['contactIds']) ? data['contactIds'].filter((x): x is string => typeof x === 'string') : [];
      return ids.map((id) => ({ kind: 'document.completed', recordKind: 'contact', recordId: id, facts: { ...base, contactId: id } }));
    }
    case 'payments.invoice.sent':
    case 'payments.invoice.partly-paid':
    case 'payments.invoice.overdue':
    case 'payments.invoice.voided':
    case 'payments.invoice.viewed': {
      const productIds = Array.isArray(data['productIds']) ? data['productIds'].filter((x): x is string => typeof x === 'string') : [];
      const facts = {
        invoiceId: data['invoiceId'] ?? event.recordId,
        change: event.type.slice('payments.invoice.'.length),
        amount: data['amount'] ?? null,
        amountDue: data['amountDue'] ?? null,
        currency: data['currency'] ?? null,
        productIds,
        productId: productIds,
        ...(event.type === 'payments.invoice.partly-paid' ? { amountPaid: data['amountPaid'] ?? null } : {}),
        ...(event.type === 'payments.invoice.overdue' ? { amountOverdue: data['amountOverdue'] ?? null, partId: data['partId'] ?? null, dueOn: data['dueOn'] ?? null } : {}),
      };
      return onContactWith('invoice.changed', facts);
    }
    case 'payments.estimate.sent':
    case 'payments.estimate.viewed':
    case 'payments.estimate.accepted':
    case 'payments.estimate.declined': {
      const productIds = Array.isArray(data['productIds']) ? data['productIds'].filter((x): x is string => typeof x === 'string') : [];
      const facts = { estimateId: data['estimateId'] ?? event.recordId, change: event.type.slice('payments.estimate.'.length), amount: data['amount'] ?? null, currency: data['currency'] ?? null, productIds, productId: productIds };
      return onContactWith('estimate.changed', facts);
    }
    case 'memberships.comment.created': {
      const author = isObject(data['author']) ? data['author'] : null;
      const member = author !== null && author['kind'] === 'member' ? str(author['id']) : null;
      const groupId = str(data['communityId']);
      if (member === null || groupId === null) return [];
      return [{ kind: 'group.comment-created', recordKind: 'contact', recordId: member, facts: { ...own, contactId: member, groupId, postId: data['postId'] ?? null, commentId: data['commentId'] ?? event.recordId } }];
    }
    case 'memberships.level.reached': {
      const groupIds = Array.isArray(data['groupIds']) ? data['groupIds'].map(String) : [];
      return groupIds.flatMap((groupId) => onContact('leaderboard.level', { groupId }));
    }
    case 'affiliates.commission.saved': {
      const affiliate = str(data['affiliateContactId']);
      if (data['made'] !== true || data['saleKind'] !== 'sale' || data['level'] !== 1 || affiliate === null) return [];
      const facts = {
        ...own,
        contactId: affiliate,
        commissionId: data['commissionId'] ?? null,
        affiliateId: data['affiliateId'] ?? null,
        programId: data['programId'] ?? null,
        customerContactId: data['customerContactId'] ?? null,
        paymentId: data['paymentId'] ?? null,
        amount: data['saleMicros'] ?? null,
        commission: data['commissionMicros'] ?? null,
        currency: data['currency'] ?? null,
      };
      return [{ kind: 'affiliate.sale', recordKind: 'contact', recordId: affiliate, facts }];
    }
    case 'affiliates.affiliate.enrolled': {
      const facts = { affiliateId: data['affiliateId'] ?? null, programId: data['programId'] ?? null };
      return [...onContactWith('affiliate.enrolled', facts), ...(data['first'] === true ? onContactWith('affiliate.created', facts) : [])];
    }
    case 'sites.form.submitted':
      return [
        ...onContact('form.submitted', { termsAccepted: termsOf(data) }),
        ...(data['kind'] === 'survey' ? onContact('survey.answered', { surveyId: data['formId'] ?? null }) : []),
        ...(data['kind'] === 'quiz' ? onContact('quiz.scored', { quizId: data['formId'] ?? null }) : []),
      ];
    case 'sites.page.viewed':
      return onContact('page.viewed', { path: pathOf(data) });
    case 'sites.tracking.event':
      return onContactWith('website.event', {
        event: data['name'] ?? null,
        url: data['url'] ?? null,
        path: pathOf(data),
        host: data['host'] ?? null,
        properties: isObject(data['properties']) ? data['properties'] : {},
        trackedEventId: data['trackedEventId'] ?? null,
        verified: data['verified'] === true,
      });
    case CAMPAIGN_APPROVED:
    case CAMPAIGN_REJECTED: {
      const decided = { ...base, postId: data['campaignId'] ?? null, decision: event.type === CAMPAIGN_APPROVED ? 'approved' : 'rejected' };
      return [{ kind: 'campaign.decided', recordKind: null, recordId: null, facts: decided }, ...catalogued()];
    }
    default:
      return catalogued();
  }
}

function factsOf(facts: Facts, event: ListenedEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const entry of facts) {
    for (const [name, read] of typeof entry === 'string' ? [[entry, entry] as const] : Object.entries(entry)) out[name] = valueOf(read, event);
  }
  return out;
}

function valueOf(read: Read, event: ListenedEvent): unknown {
  if (typeof read === 'function') return read(event.data, event);
  for (const key of typeof read === 'string' ? [read] : read) if (event.data[key] !== undefined && event.data[key] !== null) return event.data[key];
  return null;
}

function picked(data: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]]));
}

async function contactFacts(db: ClientBase, contactId: string): Promise<Record<string, unknown>> {
  const { rows } = await db.query<{ sub: string | null; account: string | null }>('SELECT tenancy.sub_account_id()::text AS sub, tenancy.account_id()::text AS account');
  const place = rows[0];
  if (!place?.sub || !place.account) return {};
  const found = (await standardValues(db, { subAccountId: place.sub, accountId: place.account }, 'contact', [contactId], ['email', 'phone', 'firstName', 'lastName'])).get(contactId);
  if (!found) return {};
  const name = [found['firstName'], found['lastName']].filter((part): part is string => typeof part === 'string' && part !== '').join(' ');
  return { email: found['email'] ?? null, phone: found['phone'] ?? null, firstName: found['firstName'] ?? null, lastName: found['lastName'] ?? null, name: name === '' ? null : name };
}

async function changeFirings(db: ClientBase, event: ListenedEvent, actor: Record<string, unknown> | null): Promise<Firing[]> {
  if (event.recordId === null || event.recordKind === null) return [];
  const { before, after, lines } = await changeOf(db, event);
  if (lines === 0 || after === null) return [];
  const base = { ...(actor ? { actor } : {}), eventId: event.eventId, at: event.occurredAt };
  if (event.recordKind === 'note') {
    const body = str(after['body']) ?? '';
    const ids = Array.isArray(after['recordIds']) ? after['recordIds'].map(String) : [];
    const facts = { ...base, body, noteId: event.recordId };
    if (before === null) return ids.map((id) => ({ kind: 'note.added', recordKind: 'contact', recordId: id, facts }));
    const live = (state: Record<string, unknown>) => (state['deletedAt'] ?? null) === null;
    if (!live(before) || !live(after) || (str(before['body']) ?? '') === body) return [];
    return ids.map((id) => ({ kind: 'note.changed', recordKind: 'contact', recordId: id, facts }));
  }
  if (event.recordKind === 'link') return linkFirings(db, before, after, base);
  const record = await recordShape(db, event.recordKind, event.recordId, before !== null && isObject(after['fields']));
  const out: Firing[] = [];
  const on = (kind: string, facts: Record<string, unknown>, values?: Readonly<Record<string, readonly string[]>>) =>
    out.push({ kind, recordKind: record.kind, recordId: event.recordId, facts: { ...base, ...facts }, ...(values ? { values } : {}) });
  const tagsBefore = Array.isArray(before?.['tagIds']) ? (before['tagIds'] as unknown[]).map(String) : [];
  const tagsAfter = Array.isArray(after['tagIds']) ? (after['tagIds'] as unknown[]).map(String) : null;
  if (tagsAfter !== null) {
    for (const tag of await tagNames(db, tagsAfter.filter((id) => !tagsBefore.includes(id)))) on('tag.added', { tag, kind: record.kind });
    for (const tag of await tagNames(db, tagsBefore.filter((id) => !tagsAfter.includes(id)))) on('tag.removed', { tag, kind: record.kind });
  }
  if (before !== null) {
    const within = new Map<string, string>();
    const was = flat(before, record.keys, within);
    const now = flat(after, record.keys, within);
    for (const [field, to] of now) {
      const from = was.get(field);
      const part = within.get(field);
      const holds = part === undefined ? [field] : [field, part];
      if (!sameValue(from, to)) on('record.field-changed', { field, from: from ?? null, to: to ?? null, kind: record.kind }, { from: holds, to: holds });
    }
    const score = after['engagementScore'];
    if (record.kind === 'contact' && typeof score === 'number') {
      const was = typeof before['engagementScore'] === 'number' ? before['engagementScore'] : 0;
      if (was !== score) on('engagement-score.changed', { from: was, to: score, change: score - was });
    }
  }
  return out;
}

function crosses(direction: unknown, threshold: unknown, from: unknown, to: unknown): boolean {
  const line = Number(threshold);
  if (typeof from !== 'number' || typeof to !== 'number' || threshold === undefined || threshold === null || threshold === '' || !Number.isFinite(line)) return false;
  if (direction === 'above') return from < line && to >= line;
  if (direction === 'below') return from >= line && to < line;
  return false;
}

async function linkFirings(db: ClientBase, before: Record<string, unknown> | null, after: Record<string, unknown>, base: Record<string, unknown>): Promise<Firing[]> {
  const live = (state: Record<string, unknown> | null) => state !== null && (state['deletedAt'] ?? null) === null;
  const kind = !live(before) && live(after) ? 'record.linked' : live(before) && !live(after) ? 'record.unlinked' : null;
  const fromId = str(after['fromId']);
  const toId = str(after['toId']);
  if (kind === null || fromId === null || toId === null) return [];
  const { rows } = await db.query<{ id: string; kind: string }>('SELECT id, kind FROM records WHERE account_id = tenancy.account_id() AND sub_account_id = tenancy.sub_account_id() AND id = ANY ($1::uuid[])', [[fromId, toId]]);
  const kindOf = new Map(rows.map((r) => [r.id, r.kind]));
  const fromKind = kindOf.get(fromId);
  const toKind = kindOf.get(toId);
  if (fromKind === undefined || toKind === undefined) return [];
  const facts = { ...base, fromId, toId, fromKind, toKind, labelId: str(after['labelId']) };
  return [
    { kind, recordKind: fromKind, recordId: fromId, facts: { ...facts, side: 'from' } },
    { kind, recordKind: toKind, recordId: toId, facts: { ...facts, side: 'to' } },
  ];
}

const NOT_FACTS = new Set(['offsetMinutes', 'offsetDays', 'at', 'yearly', 'mapping', 'keep', 'mayAddContacts', 'requireSignature', 'every', 'days', 'smartListId', 'afterMinutes', 'includeUnverified']);

const lower = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : value);

function equal(fact: unknown, want: unknown): boolean {
  if (Array.isArray(fact)) return fact.some((f) => equal(f, want));
  if (Array.isArray(want)) return want.some((w) => equal(fact, w));
  if (typeof fact === 'number' || typeof want === 'number') return Number(fact) === Number(want);
  return lower(fact) === lower(want);
}

function matches(body: unknown, match: unknown): boolean {
  if (!isObject(match)) return true;
  const phrase = typeof match['phrase'] === 'string' ? match['phrase'].trim().toLowerCase() : '';
  if (phrase === '') return true;
  const text = typeof body === 'string' ? body.trim().toLowerCase() : '';
  switch (match['type']) {
    case 'exact':
    case 'is':
      return text === phrase;
    case 'starts':
    case 'starts-with':
    case 'startsWith':
      return text.startsWith(phrase);
    case 'not-contains':
      return !text.includes(phrase);
    default:
      return text.includes(phrase);
  }
}

export function optionsHold(options: Record<string, unknown>, firing: Firing): boolean {
  if (firing.kind === 'website.event' && firing.facts['verified'] !== true && options['includeUnverified'] !== true) return false;
  for (const [name, want] of Object.entries(options)) {
    if (want === undefined || want === null || want === '' || NOT_FACTS.has(name)) continue;
    if (isWithheld(firing.withheld, name)) return false;
    if (name === 'productId' && firing.kind.startsWith('coupon.')) {
      const products = firing.facts['productIds'];
      if (isWithheld(firing.withheld, 'productIds') || !Array.isArray(products)) return false;
      if (firing.kind !== 'coupon.expired' || products.length > 0) {
        if (!equal(products, want)) return false;
      }
      continue;
    }
    if (name === 'match') {
      if (!matches(firing.facts['body'], want)) return false;
      continue;
    }
    if (name === 'kind') {
      if (!equal(firing.facts['kind'] ?? firing.recordKind, want)) return false;
      continue;
    }
    if (name === 'minScore') {
      const score = firing.facts['score'];
      if (typeof score !== 'number' || score < Number(want)) return false;
      continue;
    }
    if (name === 'crosses' && firing.kind === 'engagement-score.changed') {
      if (isWithheld(firing.withheld, 'from') || isWithheld(firing.withheld, 'to')) return false;
      if (!crosses(want, options['threshold'], firing.facts['from'], firing.facts['to'])) return false;
      continue;
    }
    if (name === 'threshold' && firing.kind === 'engagement-score.changed') continue;
    if (name === 'minRating' || name === 'maxRating') {
      const rating = firing.facts['rating'];
      if (typeof rating !== 'number' || (name === 'minRating' ? rating < Number(want) : rating > Number(want))) return false;
      continue;
    }
    if (name === 'verifiedOnly') {
      if (want === true && firing.facts['verified'] !== true) return false;
      continue;
    }
    if (name === 'minSeconds') {
      if (Number(firing.facts['seconds'] ?? 0) < Number(want)) return false;
      continue;
    }
    if (name === 'enrol') {
      if (firing.facts['side'] !== undefined && firing.facts['side'] !== want) return false;
      continue;
    }
    if (name === 'termsRequired') {
      if (want === true && firing.facts['termsAccepted'] !== true) return false;
      continue;
    }
    if (name === 'url' && firing.kind === 'website.event') {
      const part = typeof want === 'string' ? want.split(/[?#]/)[0]?.trim().toLowerCase() ?? '' : '';
      const url = typeof firing.facts['url'] === 'string' ? firing.facts['url'].toLowerCase() : '';
      if (part !== '' && !url.includes(part)) return false;
      continue;
    }
    if (name === 'path') {
      if (Object.hasOwn(firing.facts, 'path') && !equal(firing.facts['path'], typeof want === 'string' ? pathOf({ path: want }) : want)) return false;
      continue;
    }
    if (name === 'permanentOnly') {
      if (want === true && firing.facts['permanent'] !== true) return false;
      continue;
    }
    if (name === 'courseId' && firing.kind === 'offer.granted') {
      const courses = firing.facts['courseIds'];
      if (!Array.isArray(courses) || !courses.some((c) => equal(c, want))) return false;
      continue;
    }
    if (name === 'humanOnly') {
      if (want === true && firing.facts['human'] === false) return false;
      continue;
    }
    if (!Object.hasOwn(firing.facts, name)) continue;
    if (!equal(firing.facts[name], want)) return false;
  }
  return true;
}
