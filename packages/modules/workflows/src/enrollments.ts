// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { MOVED_SINCE, contactMergeField, findRecords, hiddenKeys, loadFields, mergeKey, ownerPartnersOf, standardValues, takeAgain, takeRecords, unseenIds, type Place, type RecordMerge, type RecordUndoTarget } from '@mados/record-core';
import { ToolError, uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { withdrawRequest } from '@mados/approvals';
import type { ChangeLine } from '@mados/outbox';
import { endEnrollments as endInEngine, moveEnrollmentRecords, moveEnrollmentsByHand, readEnrollments, type EnrollmentState } from '@mados/engine';
import { hiddenAddresses, hidesAny, normaliseEmail, withoutAddresses, withoutCopyAddresses, type HiddenAddresses } from '@mados/shared';
import { mergeFields } from './definition.ts';
import { Definition, type Enrollment, type LogEntry, type StartedBy, type Step, type WaitingOn } from './schemas.ts';
import { factsAsSeen, isWithheld, judgeOf, type Judge, type Need } from './sight.ts';
import { dbOf, iso, json, versionOf } from './store.ts';
import { followTrash, trashedReason } from './trash.ts';

export const ENROLLMENT_KIND = 'workflow-enrollment';

const runningSteps = new WeakMap<ClientBase, string>();

export function stepRunsOn(db: ClientBase, enrollmentId: string): () => void {
  const before = runningSteps.get(db);
  runningSteps.set(db, enrollmentId);
  return () => {
    if (before === undefined) runningSteps.delete(db);
    else runningSteps.set(db, before);
  };
}

export function stepRunsHere(db: ClientBase, enrollmentId: string): boolean {
  return runningSteps.get(db) === enrollmentId;
}

async function endInEngineHere(db: ClientBase, ids: readonly string[], detail: Record<string, unknown>): Promise<void> {
  const running = runningSteps.get(db);
  await endInEngine(db, ids.filter((id) => id !== running), detail);
}

export interface EnrollmentRow {
  sub_account_id: string;
  account_id: string;
  id: string;
  workflow_id: string;
  workflow_name?: string;
  version: number;
  record_kind: string | null;
  record_id: string | null;
  status: Enrollment['status'];
  current_step_id: string | null;
  waiting_on: WaitingOn | null;
  started_by: StartedBy;
  started_at: Date;
  ended_at: Date | null;
  end_reason: string | null;
  ended_by: { kind: string; id: string } | null;
  test: boolean;
  log: LogEntry[];
  row_version: string | number;
  next_run_at?: string | null;
}

export function nextRunOf(row: EnrollmentRow): string | null {
  if (row.status !== 'active') return null;
  return row.next_run_at ?? row.waiting_on?.until ?? null;
}

export const ENROLLMENT_COLUMNS =
  'e.sub_account_id, e.account_id, e.id, e.workflow_id, w.name AS workflow_name, e.version, e.record_kind, e.record_id, e.status, e.current_step_id, e.waiting_on, e.started_by, e.started_at, e.ended_at, e.end_reason, e.ended_by, e.test, e.log, e.row_version';

export const ENROLLMENT_FROM = 'workflow_enrollments e JOIN workflows w ON w.account_id = e.account_id AND w.id = e.workflow_id';

export function toEnrollment(row: EnrollmentRow): Enrollment {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    workflowName: row.workflow_name ?? '',
    version: row.version,
    record: row.record_kind === null || row.record_id === null ? null : { kind: row.record_kind, id: row.record_id },
    status: row.status,
    currentStepId: row.current_step_id,
    waitingOn: row.waiting_on,
    startedBy: row.started_by,
    startedAt: iso(row.started_at) ?? '',
    endedAt: iso(row.ended_at),
    endReason: row.end_reason,
    endedBy: row.ended_by,
    test: row.test,
  };
}

export function withSight(entry: LogEntry, sight: Readonly<Record<string, Need>> | undefined): LogEntry {
  return sight === undefined || Object.keys(sight).length === 0 ? entry : Object.assign({ ...entry }, { sight });
}

const strings = (value: unknown): string[] | undefined => (Array.isArray(value) ? value.filter((f): f is string => typeof f === 'string') : undefined);
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function needsKept(entry: LogEntry, facts: Record<string, unknown>): Record<string, Need> {
  const kept = entry as LogEntry & { sight?: unknown; holds?: unknown };
  const out: Record<string, Need> = {};
  if (isObject(kept.sight)) {
    for (const [fact, need] of Object.entries(kept.sight)) {
      if (!isObject(need)) continue;
      const fields = strings(need['fields']);
      const record = need['record'];
      out[fact] = {
        ...(fields === undefined ? {} : { fields }),
        ...(isObject(record) && typeof record['kind'] === 'string' ? { record: { kind: record['kind'], id: typeof record['id'] === 'string' ? record['id'] : '' } } : {}),
        ...(typeof need['module'] === 'string' ? { module: need['module'] } : {}),
        ...(need['keyed'] === true ? { keyed: true as const } : {}),
      };
    }
    return out;
  }
  if (isObject(kept.holds)) {
    for (const [fact, fields] of Object.entries(kept.holds)) {
      const named = strings(fields);
      if (named !== undefined) out[fact] = { fields: named };
    }
    return out;
  }
  const field = typeof facts['field'] === 'string' ? facts['field'] : null;
  if (field !== null) for (const fact of ['from', 'to', 'date']) out[fact] = { fields: [field] };
  out['name'] = { fields: ['firstName', 'lastName'] };
  return out;
}

async function startedAsSeen(entry: LogEntry, kind: string | null, judge: Judge): Promise<{ entry: LogEntry; withheld: string[] }> {
  const plain: LogEntry = { ...entry };
  delete (plain as LogEntry & { holds?: unknown }).holds;
  delete (plain as LogEntry & { sight?: unknown }).sight;
  const input = plain.input;
  if (!isObject(input)) return { entry: plain, withheld: [] };
  const shown = await factsAsSeen(input, needsKept(entry, input), kind, judge);
  const hidden = kind === null ? new Set<string>() : await judge.hidden(kind);
  const named = Object.keys(shown.facts).filter((fact) => hidden.has(fact));
  if (shown.withheld.length === 0 && named.length === 0) return { entry: plain, withheld: [] };
  return { entry: { ...plain, input: Object.fromEntries(Object.entries(shown.facts).filter(([fact]) => !named.includes(fact))) }, withheld: [...shown.withheld, ...named] };
}

export async function logAsSeen(context: ToolContext, row: EnrollmentRow): Promise<LogEntry[]> {
  const place = { accountId: row.account_id, subAccountId: row.sub_account_id };
  const db = dbOf(context);
  const kind = row.record_kind;
  const hidden = context.visibility.hiddenFields.length === 0 || kind === null ? new Set<string>() : hiddenKeys(await loadFields(db, place, kind), context.visibility);
  const judge = judgeOf(context, place, kind === null ? new Map() : new Map([[kind, hidden]]));
  const steps = versionSteps(db, row.account_id, row.workflow_id, row.version);
  return addressesAsSeen(await recordsAsSeen(context, place, row.record_id, await logSeenWith(row.log, hidden, kind, judge, steps), steps), hiddenAddresses(context.visibility.hiddenFields));
}

const PHONE_CHANNELS: ReadonlySet<string> = new Set(['sms', 'mms', 'whatsapp', 'call']);

const textsOf = (value: unknown): string[] => (typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

function textsMasked(value: unknown, mask: (text: string) => string): unknown {
  if (typeof value === 'string') return mask(value);
  if (Array.isArray(value)) return value.map((item) => textsMasked(item, mask));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, textsMasked(item, mask)]));
  return value;
}

export function addressesAsSeen(log: readonly LogEntry[], hidden: HiddenAddresses): LogEntry[] {
  if (!hidesAny(hidden)) return [...log];
  return log.map((entry) => {
    if (entry.stepId === null) return entry;
    const input = isObject(entry.input) ? entry.input : {};
    const output = isObject(entry.output) ? entry.output : {};
    const channel = typeof output['channel'] === 'string' ? output['channel'] : typeof input['channel'] === 'string' ? input['channel'] : null;
    const email = channel === 'email';
    if (!((email && hidden.email) || (channel !== null && PHONE_CHANNELS.has(channel) && hidden.phone)) || output['direction'] === 'internal') return entry;
    const notSent = Array.isArray(output['notSentTo']) ? output['notSentTo'].flatMap((copy) => (isObject(copy) && typeof copy['address'] === 'string' ? [copy['address']] : [])) : [];
    const kept = (list: readonly string[]) => list.filter((a) => a !== '').flatMap((a) => (email ? [a, normaliseEmail(a) ?? a] : [a]));
    const copies = email ? kept([...textsOf(input['cc']), ...textsOf(input['bcc']), ...textsOf(output['cc']), ...textsOf(output['bcc']), ...notSent]) : [];
    const theirs = kept([...textsOf(input['to']), ...textsOf(output['to']), ...textsOf(output['replyTo']), ...copies]);
    if (theirs.length === 0) return entry;
    const mask = (text: string) => withoutAddresses(withoutCopyAddresses(text, copies), theirs);
    return { ...entry, input: textsMasked(entry.input, mask), output: textsMasked(entry.output, mask), reason: entry.reason === null ? null : mask(entry.reason) };
  });
}

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function idsIn(value: unknown, out: Set<string> = new Set(), depth = 0): Set<string> {
  if (out.size >= 500 || depth > 10) return out;
  if (typeof value === 'string') {
    if (UUID_TEXT.test(value)) out.add(value.toLowerCase());
  } else if (Array.isArray(value)) {
    for (const item of value) idsIn(item, out, depth + 1);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) idsIn(item, out, depth + 1);
  }
  return out;
}

const readOf = (name: string): string => name.split('|')[0]?.trim() ?? '';

function readsSteps(step: Step, from: ReadonlySet<string>): boolean {
  return mergeFields(step).some((name) => {
    const read = readOf(name);
    return [...from].some((id) => read === `steps.${id}` || read.startsWith(`steps.${id}.`));
  });
}

export const UNSEEN_RECORD_REASON = "Acts on a Record your Role can't see.";

async function recordsAsSeen(context: ToolContext, place: Place, enrolled: string | null, log: readonly LogEntry[], steps: () => Promise<readonly Step[] | null>): Promise<LogEntry[]> {
  const named = log.map((entry) => (entry.stepId === null ? new Set<string>() : idsIn([entry.input, entry.output, entry.printed ?? null])));
  const ids = new Set(named.flatMap((set) => [...set]));
  if (enrolled !== null) ids.delete(enrolled.toLowerCase());
  if (ids.size === 0) return [...log];
  const unseen = new Set([...(await unseenIds(context, place, ids))].map((id) => id.toLowerCase()));
  if (unseen.size === 0) return [...log];
  const hiddenAt = new Set(named.flatMap((set, i) => ([...set].some((id) => unseen.has(id)) ? [i] : [])));
  let first = log.length;
  for (const i of hiddenAt) first = Math.min(first, i);
  const definition = await steps();
  const reads = (stepId: string, from: ReadonlySet<string>): boolean => {
    const step = definition?.find((s) => s.id === stepId);
    if (!step) return definition === null;
    return readsSteps(step, from);
  };
  for (let grew = true; grew; ) {
    grew = false;
    const from = new Set(
      [...hiddenAt].flatMap((i) => {
        const id = log[i]?.stepId;
        return id ? [id] : [];
      }),
    );
    log.forEach((entry, i) => {
      if (hiddenAt.has(i) || entry.stepId === null || i < first || !reads(entry.stepId, from)) return;
      hiddenAt.add(i);
      grew = true;
    });
  }
  return log.map((entry, i) => {
    if (!hiddenAt.has(i)) return entry;
    const shown: LogEntry = { ...entry, input: null, output: null, reason: entry.reason === null ? null : UNSEEN_RECORD_REASON };
    delete shown.printed;
    return shown;
  });
}

function versionSteps(db: ClientBase, accountId: string, workflowId: string | null, versionNumber: number | null): () => Promise<readonly Step[] | null> {
  let read: Promise<readonly Step[] | null> | undefined;
  return () =>
    (read ??=
      workflowId === null || versionNumber === null
        ? Promise.resolve(null)
        : versionOf(db, { account_id: accountId, id: workflowId }, versionNumber)
            .then((version) => (version ? Definition.parse(version.definition).steps : null))
            .catch(() => null));
}

export async function enrollmentLoggedAs(context: ToolContext, place: Place, snapshot: unknown, hidden: ReadonlySet<string>): Promise<unknown> {
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return snapshot;
  const state = snapshot as Record<string, unknown>;
  const log = state['log'];
  if (!Array.isArray(log)) return snapshot;
  const workflowId = typeof state['workflowId'] === 'string' ? state['workflowId'] : null;
  const version = typeof state['version'] === 'number' ? state['version'] : null;
  const record = state['record'];
  const enrolled = isObject(record) && typeof record['id'] === 'string' ? record['id'] : null;
  const kind = isObject(record) && typeof record['kind'] === 'string' ? record['kind'] : null;
  const judge = judgeOf(context, place, kind === null ? new Map() : new Map([[kind, hidden]]));
  const db = dbOf(context);
  const steps = versionSteps(db, context.tenant.accountId, workflowId, version);
  const seen = await logSeenWith(log as LogEntry[], hidden, kind, judge, steps);
  return { ...state, log: addressesAsSeen(await recordsAsSeen(context, place, enrolled, seen, steps), hiddenAddresses(context.visibility.hiddenFields)) };
}

async function logSeenWith(
  log: readonly LogEntry[],
  hidden: ReadonlySet<string>,
  kind: string | null,
  judge: Judge,
  stepsOf: () => Promise<readonly Step[] | null>,
): Promise<LogEntry[]> {
  const { started, hides } = await seenRule(log, hidden, kind, judge, stepsOf);
  return started.map((entry) => (hides(entry.stepId) ? { ...entry, input: null, output: null, reason: entry.reason === null ? null : HIDDEN_REASON } : entry));
}

async function seenRule(
  log: readonly LogEntry[],
  hidden: ReadonlySet<string>,
  kind: string | null,
  judge: Judge,
  stepsOf: () => Promise<readonly Step[] | null>,
): Promise<{ started: LogEntry[]; readsHidden: (name: string) => boolean; hides: (stepId: string | null) => boolean }> {
  const started: LogEntry[] = [];
  const withheld: string[] = [];
  for (const entry of log) {
    if (entry.stepId !== null) {
      if (!entry.visitorData) started.push(entry);
      else {
        const shown = { ...entry };
        delete shown.visitorData;
        started.push(shown);
      }
      continue;
    }
    const seen = await startedAsSeen(entry, kind, judge);
    started.push(seen.entry);
    for (const fact of seen.withheld) withheld.push(fact);
  }
  if (hidden.size === 0 && withheld.length === 0) return { started, readsHidden: () => false, hides: () => false };
  const hiddenAs = new Set([...hidden].map(mergeKey));
  const namesHidden = (name: string): boolean => {
    const read = readOf(name);
    if (read === 'trigger' || read.startsWith('trigger.')) {
      const fact = read === 'trigger' ? '' : read.slice('trigger.'.length);
      return withheld.length > 0 && (fact === '' || isWithheld(withheld, fact) || withheld.some((w) => w.startsWith(`${fact}.`)));
    }
    if (!read.startsWith('record.') && !read.startsWith('contact.')) return false;
    const standard = contactMergeField(read);
    const reads = standard?.name === 'contact.name' ? ['firstName', 'lastName'] : [standard?.key ?? ''];
    return [...reads, read.replace(/^(record|contact)\.(fields\.)?/, '').split(/[.|]/)[0] ?? ''].some((key) => key !== '' && hiddenAs.has(mergeKey(key)));
  };
  const steps = await stepsOf();
  const named = (step: Step): boolean => {
    const copies = step.kind === 'update' ? step.changes.flatMap((c) => (c.op === 'copy' && typeof c.from === 'string' ? [c.from.replace(/^fields\./, '')] : [])) : [];
    return mergeFields(step).some(namesHidden) || copies.some((key) => key !== '' && hiddenAs.has(mergeKey(key)));
  };
  const unseen = new Set((steps ?? []).filter(named).map((step) => step.id));
  for (let grew = unseen.size > 0; grew; ) {
    grew = false;
    for (const step of steps ?? []) {
      if (unseen.has(step.id) || !readsSteps(step, unseen)) continue;
      unseen.add(step.id);
      grew = true;
    }
  }
  const hides = (stepId: string | null): boolean => stepId !== null && (steps === null || unseen.has(stepId));
  const readsHidden = (name: string): boolean => {
    if (namesHidden(name)) return true;
    const read = readOf(name);
    if (!read.startsWith('steps.')) return false;
    return hides(read.split('.')[1] ?? '');
  };
  return { started, readsHidden, hides };
}

export async function mergeFieldsHiddenFrom(reader: ToolContext, row: EnrollmentRow): Promise<(name: string) => boolean> {
  const place = { accountId: row.account_id, subAccountId: row.sub_account_id };
  const kind = row.record_kind;
  const hidden = reader.visibility.hiddenFields.length === 0 || kind === null ? new Set<string>() : hiddenKeys(await loadFields(dbOf(reader), place, kind), reader.visibility);
  const judge = judgeOf(reader, place, kind === null ? new Map() : new Map([[kind, hidden]]));
  return (await seenRule(row.log, hidden, kind, judge, versionSteps(dbOf(reader), row.account_id, row.workflow_id, row.version))).readsHidden;
}

export const HIDDEN_REASON = "Uses a field your Role can't see.";

export const KEPT_IN_TRASH = 'keptInTrash';

export const holdsKeptAnswer = (output: unknown): boolean => isObject(output) && output[KEPT_IN_TRASH] !== undefined;

export const withoutKeptAnswer = (entry: LogEntry): LogEntry => (holdsKeptAnswer(entry.output) ? { ...entry, output: null } : entry);

function stateOf(row: EnrollmentRow) {
  return json({ ...toEnrollment(row), log: row.log.map(withoutKeptAnswer) });
}

export function logEnrollment(context: ToolContext, before: EnrollmentRow | null, after: EnrollmentRow): void {
  context.activity.change({
    recordKind: ENROLLMENT_KIND,
    recordId: after.id,
    subAccountId: after.sub_account_id,
    before: before === null ? null : (stateOf(before) as unknown as Record<string, never>),
    after: stateOf(after) as unknown as Record<string, never>,
    versionBefore: before === null ? null : Number(before.row_version),
    versionAfter: Number(after.row_version),
  });
  enrollmentEvents(context, before, after);
}

export const ENROLLMENT_STARTED = 'workflows.enrollment.started';
export const STEP_ERRORED = 'workflows.step.errored';

const ERRED = new Set<LogEntry['outcome']>(['failed', 'stopped']);

export function enrollmentEvents(context: ToolContext, before: EnrollmentRow | null, after: EnrollmentRow): void {
  if (after.test) return;
  const subAccountId = after.sub_account_id;
  if (before === null) {
    context.activity.event({
      type: ENROLLMENT_STARTED,
      schemaVersion: 1,
      subAccountId,
      data: {
        enrollmentId: after.id,
        workflowId: after.workflow_id,
        startedBy: after.started_by.kind,
        triggerId: after.started_by.triggerId,
        contactId: after.record_kind === 'contact' ? after.record_id : null,
        at: iso(after.started_at),
      },
    });
  }
  const added = after.log.slice(before === null ? 0 : before.log.length);
  added.forEach((entry, n) => {
    if (entry.stepId === null || !ERRED.has(entry.outcome)) return;
    context.activity.event({
      type: STEP_ERRORED,
      schemaVersion: 1,
      subAccountId,
      data: { errorId: `${after.id}:${(before?.log.length ?? 0) + n}`, enrollmentId: after.id, workflowId: after.workflow_id, stepId: entry.stepId, outcome: entry.outcome, at: entry.at },
    });
  });
}

export function logEntry(now: number, stepId: string | null, outcome: LogEntry['outcome'], reason: string | null, extra: Partial<LogEntry> = {}): LogEntry {
  return { stepId, at: new Date(now).toISOString(), outcome, branch: null, reason, input: null, output: null, messageId: null, ...extra };
}

export async function findEnrollments(db: ClientBase, where: string, values: unknown[], options: { live?: boolean } = {}): Promise<EnrollmentRow[]> {
  const { rows } = await db.query<EnrollmentRow>(`SELECT ${ENROLLMENT_COLUMNS} FROM ${ENROLLMENT_FROM} WHERE e.deleted_at IS NULL AND ${where}`, values);
  return options.live === false ? rows : withEngineState(db, rows);
}

export async function enrollmentsHere(db: ClientBase, where: string, values: unknown[], options: { live?: boolean; sourceBusinessId?: string } = {}): Promise<EnrollmentRow[]> {
  const source = options.sourceBusinessId;
  const business = source === undefined ? 'tenancy.sub_account_id()' : `$${values.length + 1}::uuid`;
  const { rows } = await db.query<EnrollmentRow>(
    `SELECT ${ENROLLMENT_COLUMNS} FROM workflow_enrollments e LEFT JOIN workflows w ON w.account_id = e.account_id AND w.id = e.workflow_id
      WHERE e.deleted_at IS NULL AND e.sub_account_id = ${business} AND ${where}`,
    source === undefined ? values : [...values, source],
  );
  return options.live === false ? rows : withEngineState(db, rows);
}

const RUN_MOVING = "This Enrollment's Record is being merged. The step runs again.";

async function runRecords(db: ClientBase, row: EnrollmentRow): Promise<string[]> {
  if (row.record_id === null || row.record_kind === null) return [];
  if (row.record_kind === 'contact') {
    const partners = await ownerPartnersOf(db, { subAccountId: row.sub_account_id, accountId: row.account_id }, [row.record_id]);
    return [row.record_id, ...[...partners].filter((id) => id !== row.record_id).sort()];
  }
  if (row.record_kind !== 'opportunity') return [row.record_id];
  const found = await standardValues(db, { subAccountId: row.sub_account_id, accountId: row.account_id }, 'opportunity', [row.record_id], ['contactId'], { trash: true });
  const contactId = found.get(row.record_id)?.['contactId'];
  return typeof contactId === 'string' && contactId !== '' ? [row.record_id, contactId] : [row.record_id];
}

export async function takeEnrollment(db: ClientBase, accountId: string, enrollmentId: string, writes: (row: EnrollmentRow) => Promise<boolean>, sourceBusinessId?: string): Promise<EnrollmentRow | undefined> {
  const where = 'e.account_id = $1 AND e.id = $2';
  return await takeAgain(db, RUN_MOVING, async () => {
    const seen = (await enrollmentsHere(db, where, [accountId, enrollmentId], { live: false, ...(sourceBusinessId === undefined ? {} : { sourceBusinessId }) }))[0];
    if (!seen) return undefined;
    const ids = await runRecords(db, seen);
    await takeRecords(db, { subAccountId: seen.sub_account_id, accountId: seen.account_id }, ids, (await writes(seen)) ? ids : []);
    const row = (await enrollmentsHere(db, `${where} FOR UPDATE OF e`, [accountId, enrollmentId], { live: false, ...(sourceBusinessId === undefined ? {} : { sourceBusinessId }) }))[0];
    if (!row) return undefined;
    const now = await runRecords(db, row);
    return now.length === ids.length && now.every((id, n) => id === ids[n]) ? row : MOVED_SINCE;
  });
}

export async function withEngineState(db: ClientBase, rows: EnrollmentRow[]): Promise<EnrollmentRow[]> {
  const active = rows.filter((r) => r.status === 'active' && !r.test);
  if (active.length === 0) return rows;
  let states: EnrollmentState[];
  try {
    await db.query('SAVEPOINT engine_state');
    states = await readEnrollments(db, { ids: active.map((r) => r.id), limit: 1000 });
    await db.query('RELEASE SAVEPOINT engine_state');
  } catch {
    await db.query('ROLLBACK TO SAVEPOINT engine_state');
    return rows;
  }
  const byId = new Map(states.map((s) => [s.id, s]));
  const heldOn = active.filter((r) => r.record_id !== null && byId.get(r.id)?.status === 'held');
  const trashed = new Set(
    heldOn.length === 0
      ? []
      : (
          await db.query<{ id: string }>(
            `SELECT r.id FROM records r JOIN unnest($1::uuid[], $2::uuid[]) AS x(sub, id) ON r.sub_account_id = x.sub AND r.id = x.id
              WHERE r.account_id = $3 AND r.deleted_at IS NOT NULL`,
            [heldOn.map((r) => r.sub_account_id), heldOn.map((r) => r.record_id), heldOn[0]?.account_id],
          )
        ).rows.map((r) => r.id),
  );
  return rows.map((row) => {
    const state = byId.get(row.id);
    if (!state || row.status !== 'active') return row;
    const nextRunAt = state.status === 'waiting' ? state.waitingUntil : null;
    let waiting: WaitingOn | null = row.waiting_on;
    if (state.status === 'stopped' && state.problem?.code === 'approval_required') waiting = { kind: 'approval', until: null, reason: state.problem.message, requestId: state.problem.approvalId ?? null };
    else if (state.status === 'stopped') waiting = { kind: 'problem', until: null, reason: state.problem?.message ?? 'A step cannot run.', requestId: null };
    else if (state.status === 'waiting' && state.waitingFor?.kind === 'approval') waiting = { kind: 'approval', until: null, reason: state.waitingFor.message, requestId: state.waitingFor.id };
    else if (state.status === 'waiting' && state.waitingFor) waiting = { kind: 'provider', until: state.waitingUntil, reason: state.waitingFor.message, requestId: null };
    else if (state.status === 'held') waiting = { kind: 'paused', until: null, reason: row.record_id !== null && trashed.has(row.record_id) ? trashedReason(row.record_kind) : 'The workflow is paused.', requestId: null };
    return { ...row, waiting_on: waiting, next_run_at: nextRunAt };
  });
}


export async function endEnrollments(context: ToolContext, rows: readonly EnrollmentRow[], reason: string): Promise<EnrollmentRow[]> {
  const db = dbOf(context);
  const by = { kind: context.tenant.principal.kind, id: context.tenant.principal.id };
  const out: EnrollmentRow[] = [];
  for (const row of rows) {
    const log = [...row.log, logEntry(context.now(), row.current_step_id, 'ended', reason)];
    const { rows: updated } = await db.query<EnrollmentRow>(
      `UPDATE workflow_enrollments e SET status = 'ended', ended_at = now(), end_reason = $4, ended_by = $5, waiting_on = NULL, log = $6, row_version = row_version + 1
         FROM workflows w WHERE w.account_id = e.account_id AND w.id = e.workflow_id
          AND e.sub_account_id = $1 AND e.account_id = $2 AND e.id = $3 AND e.status = 'active'
       RETURNING ${ENROLLMENT_COLUMNS}`,
      [row.sub_account_id, row.account_id, row.id, reason, JSON.stringify(by), JSON.stringify(log)],
    );
    const next = updated[0];
    if (!next) continue;
    logEnrollment(context, row, next);
    out.push(next);
  }
  await withdrawWaits(db, out.map((r) => r.id), reason);
  await endInEngineHere(db, out.map((r) => r.id), { reason, by });
  return out;
}

export async function withdrawWaits(db: ClientBase, ids: readonly string[], reason: string): Promise<void> {
  if (ids.length === 0) return;
  let states: EnrollmentState[];
  try {
    await db.query('SAVEPOINT engine_waits');
    states = await readEnrollments(db, { ids: [...ids], limit: 1000 });
    await db.query('RELEASE SAVEPOINT engine_waits');
  } catch {
    await db.query('ROLLBACK TO SAVEPOINT engine_waits');
    return;
  }
  for (const { approvalId } of states) {
    if (approvalId === null) continue;
    await db.query('SAVEPOINT approval_withdraw');
    try {
      await withdrawRequest(db, approvalId, `Its Enrollment ended (${reason}), so the step it asks about will not run.`);
      await db.query('RELEASE SAVEPOINT approval_withdraw');
    } catch {
      await db.query('ROLLBACK TO SAVEPOINT approval_withdraw');
    }
  }
}

export const MERGED_REASON = 'merged';

export const UNPUBLISHED_REASON = 'workflow unpublished';

export async function followEnrollmentMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  const db = dbOf(context);
  const moving = await enrollmentsHere(db, `e.account_id = $1 AND e.record_id = $2 AND e.status = 'active' ORDER BY e.id FOR UPDATE OF e`, [place.accountId, merge.mergedId], { live: false });
  if (moving.length === 0) return;
  const kept = await db.query<{ workflow_id: string }>(
    `SELECT DISTINCT workflow_id FROM workflow_enrollments WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND status = 'active' AND NOT test AND deleted_at IS NULL`,
    [place.subAccountId, place.accountId, merge.keptId],
  );
  const running = new Set(kept.rows.map((r) => r.workflow_id));
  const by = { kind: context.tenant.principal.kind, id: context.tenant.principal.id };
  const ended: string[] = [];
  const moved: string[] = [];
  for (const row of moving) {
    const values = [place.subAccountId, place.accountId, row.id];
    if (!row.test && running.has(row.workflow_id)) {
      const log = [...row.log, logEntry(context.now(), row.current_step_id, 'ended', MERGED_REASON)];
      await db.query(
        `UPDATE workflow_enrollments SET status = 'ended', ended_at = now(), end_reason = $4, ended_by = $5, waiting_on = NULL, log = $6, row_version = row_version + 1
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [...values, MERGED_REASON, JSON.stringify(by), JSON.stringify(log)],
      );
      ended.push(row.id);
      const next = (await enrollmentsHere(db, 'e.account_id = $1 AND e.id = $2', [place.accountId, row.id], { live: false }))[0];
      if (next) logEnrollment(context, row, next);
    } else {
      const moves = await recordMoves(db, place.accountId, row.id);
      await db.query('UPDATE workflow_enrollments SET record_id = $4, row_version = row_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [...values, merge.keptId]);
      moved.push(row.id);
      const move = uuidv7();
      context.activity.change({
        recordKind: ENROLLMENT_RECORD_KIND,
        recordId: row.id,
        subAccountId: row.sub_account_id,
        before: { record: { kind: row.record_kind, id: merge.mergedId }, move },
        after: { record: { kind: row.record_kind, id: merge.keptId }, move },
        versionBefore: moves,
        versionAfter: moves + 1,
      });
    }
  }
  await moveEnrollmentRecords(db, moved, merge.keptId);
  await withdrawWaits(db, ended, MERGED_REASON);
  await endInEngineHere(db, ended, { reason: MERGED_REASON, by });
}

export const ENROLLMENT_RECORD_KIND = 'workflow-enrollment-record';

async function recordMoves(db: ClientBase, accountId: string, enrollmentId: string): Promise<number> {
  const { rows } = await db.query<{ n: string | null }>(
    'SELECT max(version_after)::text AS n FROM activity_log_lines WHERE account_id = $1 AND record_kind = $2 AND record_id = $3',
    [accountId, ENROLLMENT_RECORD_KIND, enrollmentId],
  );
  return Number(rows[0]?.n ?? 0);
}

function isRecordLine(value: unknown): value is { record: { kind: string | null; id: string }; move?: unknown } {
  if (value === null || typeof value !== 'object' || !('record' in value)) return false;
  const record = value.record;
  return record !== null && typeof record === 'object' && typeof (record as { id?: unknown }).id === 'string';
}

async function recordMovesOf(db: ClientBase, accountId: string, enrollmentId: string, was: { record: { id: string }; move?: unknown }): Promise<{ from: string; to: string }[]> {
  const { rows } = await db.query<{ before: unknown; after: unknown }>(
    'SELECT before, after FROM activity_log_lines WHERE account_id = $1 AND record_kind = $2 AND record_id = $3 ORDER BY version_after, line',
    [accountId, ENROLLMENT_RECORD_KIND, enrollmentId],
  );
  const told = rows.flatMap((row) => (isRecordLine(row.before) && isRecordLine(row.after) ? [{ move: row.before.move, from: row.before.record.id, to: row.after.record.id }] : []));
  if (typeof was.move === 'string') return told.filter((line) => line.move === was.move).slice(0, 1);
  const unnamed = told.filter((line) => typeof line.move !== 'string');
  const moves: { from: string; to: string }[] = [];
  for (const left of unnamed.filter((line) => line.to === was.record.id).reverse()) {
    const first = unnamed.find((line) => (line.from === left.from && line.to === left.to) || (line.from === left.to && line.to === left.from));
    if (first && !moves.some((m) => m.from === first.from && m.to === first.to)) moves.push({ from: first.from, to: first.to });
  }
  return moves;
}

async function movedBack(db: ClientBase, place: Place, enrollmentId: string, was: { record: { id: string }; move?: unknown }): Promise<string | null> {
  const moves = await recordMovesOf(db, place.accountId, enrollmentId, was);
  if (moves.length === 0) return null;
  const { rows: now } = await db.query<{ record_id: string | null }>('SELECT record_id FROM workflow_enrollments WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, enrollmentId]);
  if (now[0]?.record_id !== was.record.id) return null;
  const found = await findRecords(db, place, [...new Set(moves.flatMap((m) => [m.from, m.to]))]);
  const live = (id: string): boolean => found.get(id)?.deletedAt === null;
  for (const own of moves) {
    const to = was.record.id === own.to ? own.from : own.to;
    if (!live(to)) continue;
    if (to === own.to && live(own.from)) continue;
    return to;
  }
  return null;
}

export const enrollmentRecordUndoTarget: RecordUndoTarget = {
  judgesItself: true,
  async lockVersion(db, place, id) {
    const { rows } = await db.query('SELECT 1 FROM workflow_enrollments WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return rows.length === 0 ? null : recordMoves(db, place.accountId, id);
  },
  async restore(db, place, id) {
    return { version: (await recordMoves(db, place.accountId, id)) + 1 };
  },
  async afterUndo(context, place, items) {
    const db = dbOf(context);
    for (const item of items) {
      if (!isRecordLine(item.was)) continue;
      const to = await movedBack(db, place, item.recordId, item.was);
      if (to === null) continue;
      await db.query('UPDATE workflow_enrollments SET record_id = $4, row_version = row_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, item.recordId, to]);
      await moveEnrollmentRecords(db, [item.recordId], to);
      await followTrash(db, place, [], [to]);
    }
  },
};

function isState(value: unknown): value is Enrollment & { log: LogEntry[] } {
  return value !== null && typeof value === 'object' && 'status' in value && 'log' in value;
}

export const enrollmentUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const { rows } = await db.query<{ row_version: string }>('SELECT row_version FROM workflow_enrollments WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return rows[0] ? Number(rows[0].row_version) : null;
  },
  async restore(db, place, id, state, was) {
    const values = [place.subAccountId, place.accountId, id];
    if (state === null) {
      const { rows: found } = await db.query<{ log: LogEntry[] }>('SELECT log FROM workflow_enrollments WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', values);
      if ((found[0]?.log ?? []).some((entry) => entry.stepId !== null)) {
        throw new ToolError({
          code: 'invalid_input',
          message: 'This Enrollment has already run steps, so its enrolment cannot be undone; remove the Record from the workflow instead.',
          fields: [{ path: 'entryId', message: 'The Enrollment already ran steps; remove it instead.' }],
        });
      }
      const { rows } = await db.query<{ row_version: string }>(
        'UPDATE workflow_enrollments SET deleted_at = now(), row_version = row_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING row_version',
        values,
      );
      await withdrawWaits(db, [id], 'enrolment undone');
      await endInEngineHere(db, [id], { reason: 'enrolment undone' });
      return { version: Number(rows[0]?.row_version ?? 0) };
    }
    if (!isState(state)) throw new Error('not an Enrollment line');
    await db.query('UPDATE workflow_enrollments SET deleted_at = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', values);
    const { rows: now } = await db.query<{ status: string; end_reason: string | null }>('SELECT status, end_reason FROM workflow_enrollments WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', values);
    if (state.status === 'active' && now[0]?.status !== 'active' && now[0]?.end_reason === MERGED_REASON && state.record !== null) {
      const { rows } = await db.query<{ row_version: string }>(
        'UPDATE workflow_enrollments SET record_kind = $4, record_id = $5, row_version = row_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING row_version',
        [...values, state.record.kind, state.record.id],
      );
      return { version: Number(rows[0]?.row_version ?? 0) };
    }
    if (state.status === 'active' && now[0]?.status !== 'active' && now[0]?.end_reason === UNPUBLISHED_REASON) {
      const { rows } = await db.query<{ row_version: string }>('UPDATE workflow_enrollments SET row_version = row_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING row_version', values);
      return { version: Number(rows[0]?.row_version ?? 0), put: { before: was as ChangeLine['before'], after: was as ChangeLine['after'] } };
    }
    if (state.status === 'active' && now[0]?.status !== 'active') {
      throw new ToolError({
        code: 'invalid_input',
        message: 'An Enrollment that ended cannot be resumed; enrol the Record in the workflow again to start it from the beginning.',
        fields: [{ path: 'entryId', message: 'An ended Enrollment cannot be resumed; enrol the Record again instead.' }],
      });
    }
    const { rows: at } = await db.query<{ current_step_id: string | null }>('SELECT current_step_id FROM workflow_enrollments WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', values);
    if (state.status === 'active' && now[0]?.status === 'active' && state.currentStepId !== null && at[0]?.current_step_id !== state.currentStepId) {
      const kind = state.waitingOn?.kind ?? null;
      const waits = state.log.filter((entry) => entry.stepId === state.currentStepId && entry.outcome === 'waiting');
      const acted = waits.some((entry) => entry.messageId !== null) || (kind === 'paused' && !waits.some((entry) => holdsKeptAnswer(entry.output)));
      const again = (kind === null || kind === 'wait' || kind === 'send-window' || kind === 'problem' || kind === 'paused') && !acted;
      const back = again ? await moveEnrollmentsByHand(db, [id], state.currentStepId) : [];
      if (back.length === 0) {
        throw new ToolError({
          code: 'invalid_input',
          message: 'This move cannot be undone: the step the Enrollment left had already asked or sent something, or a step of it is running now. Move the Enrollment to the step again instead.',
          fields: [{ path: 'entryId', message: 'The move cannot be undone; move the Enrollment again instead.' }],
        });
      }
    }
    const { rows } = await db.query<{ row_version: string }>(
      `UPDATE workflow_enrollments SET status = $4, current_step_id = $5, waiting_on = $6, ended_at = $7, end_reason = $8, ended_by = $9, log = $10,
          record_kind = coalesce($11, record_kind), record_id = coalesce($12::uuid, record_id), row_version = row_version + 1
        WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING row_version`,
      [
        ...values,
        state.status,
        state.currentStepId,
        state.waitingOn === null ? null : JSON.stringify(state.waitingOn),
        state.endedAt,
        state.endReason,
        state.endedBy === null ? null : JSON.stringify(state.endedBy),
        JSON.stringify(state.log),
        state.record?.kind ?? null,
        state.record?.id ?? null,
      ],
    );
    return { version: Number(rows[0]?.row_version ?? 0) };
  },
};
