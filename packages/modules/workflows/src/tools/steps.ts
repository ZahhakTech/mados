// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { reachOut, type FetchAnswer } from '@mados/code-runtime';
import { databaseNow, secrets } from '@mados/db';
import { filterEnv, queryRecords, userInSubAccount, type Filter } from '@mados/record-core';
import { addDays, dateOf, instantAt, isLocalDate, isTimeZone, nextFirstDate, offsetAt, weekdayOf, type LocalDate } from '@mados/shared/local-time';
import { contactZone } from '@mados/shared/phone';
import { ToolError, uuidv7, type ToolContext } from '@mados/tools';
import { APPROVAL_COLUMNS, logApproval, type ApprovalRow } from '../approvals.ts';
import { conditions, mergeFields, render, renderDeep, text as asText, type StepValues } from '../definition.ts';
import { enrollmentsHere, type EnrollmentRow } from '../enrollments.ts';
import { HELD, LONGEST_WAIT_MS, SEND_BRANCH, waitsForSend, type Pinned } from '../program.ts';
import type { LogEntry, Step, WaitingOn } from '../schemas.ts';
import { dbOf } from '../store.ts';
import { timedNow } from '../timed.ts';
import { Refused, act, askPerson, dataOf, plainOf, type Done } from './acting.ts';
import { inWords, windowShut } from './windows.ts';
import type { WorkflowsDeps } from './common.ts';
import { POST_APPROVAL_TOOL } from '../catalogue.ts';

export interface StepRun {
  context: ToolContext;
  deps: WorkflowsDeps;
  row: EnrollmentRow;
  pinned: Pinned;
  record: Record<string, unknown>;
  values: StepValues;
  untrusted: (name: string) => boolean;
  facts: Record<string, unknown>;
  log: readonly LogEntry[];
  check: boolean;
  again: () => Promise<void>;
}

type Of<K extends Step['kind']> = Extract<Step, { kind: K }>;
type Branch = { id: string; name?: string | undefined; next?: string | null | undefined };

export function waitingAt(log: readonly LogEntry[], stepId: string): number {
  return log.findLastIndex((entry) => entry.stepId === stepId && entry.outcome === 'waiting');
}

function kept(run: StepRun, stepId: string): Record<string, unknown> {
  const entry = run.log[waitingAt(run.log, stepId)];
  const out = entry?.output;
  return out !== null && typeof out === 'object' && !Array.isArray(out) ? (out as Record<string, unknown>) : {};
}

const iso = (ms: number) => new Date(ms).toISOString();

function branchOf(branches: readonly Branch[] | undefined, names: readonly string[], at: number): Branch | undefined {
  const wanted = names.map((n) => n.toLowerCase());
  return branches?.find((b) => wanted.includes(b.id.toLowerCase()) || wanted.includes((b.name ?? '').toLowerCase())) ?? branches?.[at];
}

function waitUntil(run: StepRun, step: Step, until: number, waiting: Omit<WaitingOn, 'until'> | null, output: Record<string, unknown>, reason: string): Done {
  const at = Math.min(until, timedNow() + LONGEST_WAIT_MS);
  const replaces = run.check ? waitingAt(run.log, step.id) : -1;
  return {
    ...plainOf(waiting === null ? step.id : step.next)('waiting', reason, { output: { ...output, until: iso(until) } }),
    waiting: waiting === null ? null : { ...waiting, until: until >= timedNow() + LONGEST_WAIT_MS ? null : iso(until) },
    engineBranch: HELD.wait,
    until: iso(at),
    ...(replaces >= 0 ? { replaces } : {}),
  };
}

function goOn(run: StepRun, step: Step, outcome: LogEntry['outcome'], reason: string | null, branch: Branch | undefined, extra: Partial<Done> = {}): Done {
  const replaces = run.check ? waitingAt(run.log, step.id) : -1;
  return {
    ...plainOf(branch ? branch.next : step.next)(branch ? 'branched' : outcome, reason, extra),
    ...(branch ? { branch: branch.id } : { engineBranch: HELD.on }),
    ...(outcome === 'skipped' ? { outcome: 'skipped' as const } : {}),
    ...(replaces >= 0 ? { replaces } : {}),
  };
}

const NOT_RECORD = /^(trigger|steps)\./;

export function holdsOn(value: unknown, op: string, want: unknown): boolean {
  const list = Array.isArray(value) ? value.map((v) => (v !== null && typeof v === 'object' && 'name' in v ? asText((v as { name: unknown }).name) : asText(v))) : null;
  const textOf = list ? list.join(',') : asText(value);
  const has = (w: string) => (list ? list.some((v) => v.toLowerCase() === w) : textOf.toLowerCase() === w);
  const w = asText(want).toLowerCase();
  const micros = value !== null && typeof value === 'object' && 'amountMicros' in value && typeof value.amountMicros === 'number' ? value.amountMicros : null;
  const n = micros ?? Number(value);
  const m = Number(want);
  switch (op) {
    case 'is':
      return micros === null ? has(w) : w !== '' && micros === m;
    case 'is_not':
      return micros === null ? !has(w) : w === '' || micros !== m;
    case 'contains':
      return textOf.toLowerCase().includes(w);
    case 'starts_with':
      return textOf.toLowerCase().startsWith(w);
    case 'empty':
    case 'is_empty':
      return textOf === '';
    case 'not_empty':
      return textOf !== '';
    case 'more_than':
      return textOf !== '' && Number.isFinite(n) && Number.isFinite(m) && n > m;
    case 'less_than':
      return textOf !== '' && Number.isFinite(n) && Number.isFinite(m) && n < m;
    case 'before':
      return Date.parse(textOf) < Date.parse(asText(want));
    case 'after':
      return Date.parse(textOf) > Date.parse(asText(want));
    default:
      return false;
  }
}

async function conditionHolds(run: StepRun, condition: unknown): Promise<boolean> {
  if (condition === undefined || condition === null) return true;
  const node = condition as Record<string, unknown>;
  if (Array.isArray(node['all'])) {
    for (const part of node['all']) if (!(await conditionHolds(run, part))) return false;
    return true;
  }
  if (Array.isArray(node['any'])) {
    for (const part of node['any']) if (await conditionHolds(run, part)) return true;
    return false;
  }
  const [leaf] = conditions(condition);
  if (!leaf) return false;
  if (NOT_RECORD.test(leaf.field)) return holdsOn(run.values(leaf.field), leaf.op, leaf.value);
  const { row, context } = run;
  if (row.record_id === null || row.record_kind === null) return false;
  const db = dbOf(context);
  const env = await filterEnv(db, { subAccountId: row.sub_account_id, accountId: row.account_id }, row.record_kind, context);
  const field = leaf.field.replace(/^fields\./, '');
  if (env.hidden.has(field)) {
    throw new ToolError({
      code: 'forbidden',
      message: `The publisher's Role hides the field "${field}", so this step cannot read it to choose a branch. Someone whose Role sees it must publish the workflow again.`,
    });
  }
  try {
    const found = await queryRecords(db, env, context.visibility, { filter: { ...leaf, field } as Filter, ids: [row.record_id], limit: 1 });
    return found.broken.length === 0 && found.ids.includes(row.record_id);
  } catch (error) {
    if (error instanceof ToolError && error.body.code === 'invalid_input') return false;
    throw error;
  }
}

export async function ifElse(run: StepRun, step: Of<'if-else'>): Promise<Done> {
  let taken: Branch | undefined;
  for (const branch of step.branches) {
    if (await conditionHolds(run, branch.condition)) {
      taken = branch;
      break;
    }
  }
  taken ??= step.branches.at(-1);
  return goOn(run, step, 'branched', null, taken);
}

export function split(run: StepRun, step: Of<'split'> | Of<'ab-test'>): Done {
  const total = step.branches.reduce((sum, b) => sum + b.percent, 0);
  let roll = Math.random() * (total || 1);
  let taken = step.branches.at(-1);
  for (const branch of step.branches) {
    roll -= branch.percent;
    if (roll < 0 && branch.percent > 0) {
      taken = branch;
      break;
    }
  }
  return goOn(run, step, 'branched', null, taken);
}

export function router(run: StepRun, step: Of<'router'>): Done {
  const value = render(step.value, run.values, true).toLowerCase();
  const taken = step.branches.find((b) => (b.values ?? []).some((v) => v.toLowerCase() === value)) ?? step.branches.find((b) => b.values === undefined);
  if (!taken) return { ...plainOf(null)('skipped', `No branch takes the value "${value}".`), stops: true };
  return goOn(run, step, 'branched', null, taken, { input: { value } });
}

const CONTACT_FIELDS = new Set(['firstName', 'lastName', 'email', 'phone', 'type', 'city', 'companyName', 'dateOfBirth', 'address', 'timeZone', 'source']);

const empty = (value: unknown) => value === undefined || value === null || value === '';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function format(op: string, inputs: unknown[], options: Record<string, unknown>): unknown {
  const first = inputs[0];
  switch (op) {
    case 'date.format': {
      const date = new Date(String(first));
      if (Number.isNaN(date.getTime())) throw new Error(`"${String(first)}" is not a date.`);
      const pattern = typeof options['format'] === 'string' ? options['format'] : 'YYYY-MM-DD';
      const parts: Record<string, string> = {
        YYYY: String(date.getUTCFullYear()),
        MMMM: MONTHS[date.getUTCMonth()] ?? '',
        MMM: (MONTHS[date.getUTCMonth()] ?? '').slice(0, 3),
        MM: String(date.getUTCMonth() + 1).padStart(2, '0'),
        DD: String(date.getUTCDate()).padStart(2, '0'),
        D: String(date.getUTCDate()),
      };
      return pattern.replace(/YYYY|MMMM|MMM|MM|DD|D/g, (token) => parts[token] ?? token);
    }
    case 'text.upper':
      return asText(first).toUpperCase();
    case 'text.lower':
      return asText(first).toLowerCase();
    case 'text.trim':
      return asText(first).trim();
    case 'text.split':
      return asText(first).split(typeof options['separator'] === 'string' ? options['separator'] : ',').map((s) => s.trim());
    case 'number.round':
      return Number(Number(first).toFixed(typeof options['places'] === 'number' ? options['places'] : 0));
    case 'number.add':
      return inputs.reduce<number>((sum, v) => sum + Number(v), 0);
    case 'number.subtract':
      return inputs.slice(1).reduce<number>((left, v) => left - Number(v), Number(first));
    case 'number.multiply':
      return inputs.reduce<number>((product, v) => product * Number(v), 1);
    case 'number.divide': {
      if (inputs.slice(1).some((v) => Number(v) === 0)) throw new Error('A number cannot be divided by zero; nothing was written.');
      return inputs.slice(1).reduce<number>((left, v) => left / Number(v), Number(first));
    }
    case 'list.join':
      return (Array.isArray(first) ? first : inputs).map(String).join(typeof options['separator'] === 'string' ? options['separator'] : ', ');
    case 'list.count':
      return Array.isArray(first) ? first.length : inputs.length;
    default:
      throw new Error(`There is no formatter "${op}".`);
  }
}

export async function formatter(run: StepRun, step: Of<'formatter'>): Promise<Done> {
  const plain = plainOf(step.next);
  const inputs = step.inputs.map((i) => renderDeep(i, run.values));
  const shown = { inputs, options: step.options };
  if (step.op.startsWith('number.')) {
    const bad = inputs.find((v) => !empty(v) && !Number.isFinite(Number(v)));
    if (bad !== undefined) return plain('skipped', `"${asText(bad)}" is not a number, so ${step.op} cannot use it; nothing was written.`, { input: shown });
  }
  let value: unknown;
  if (step.op.startsWith('date.') && empty(inputs[0])) value = null;
  else {
    try {
      value = format(step.op, inputs, step.options);
    } catch (error) {
      return plain('skipped', error instanceof Error ? error.message : String(error), { input: shown });
    }
  }
  const output = { [step.output]: value };
  if (step.writeTo !== undefined && !empty(value) && run.row.record_id !== null && run.row.record_kind !== null) {
    const id = run.row.record_id;
    if (run.row.record_kind === 'contact') {
      const input = CONTACT_FIELDS.has(step.writeTo) ? { id, [step.writeTo]: value } : { id, fields: { [step.writeTo]: value } };
      const key = CONTACT_FIELDS.has(step.writeTo) ? step.writeTo : `fields.${step.writeTo}`;
      await act(run.context, 'contacts.update', input, step.id, undefined, mergeFields(step.inputs).some(run.untrusted) ? [key] : []);
    } else await act(run.context, 'records.update', { kind: run.row.record_kind, id, fields: { [step.writeTo]: value } }, step.id);
  }
  return plain('done', null, { input: shown, output });
}

const MOST_ROUNDS = 1_000;

export function loop(run: StepRun, step: Of<'loop'>): Done {
  const plain = plainOf(step.next);
  const raw = step.times !== undefined ? Array.from({ length: Math.min(step.times, MOST_ROUNDS) }, (_, n) => n + 1) : renderDeep(step.over ?? '', run.values);
  const items: unknown[] = Array.isArray(raw) ? raw : empty(raw) ? [] : [raw];
  const count = step.times ?? items.length;
  const last = run.log.findLastIndex((entry) => entry.stepId === step.id);
  const before = last >= 0 ? run.log[last] : undefined;
  const going = before?.branch === null && before.outcome === 'done' && typeof (before.output as { index?: unknown } | null)?.index === 'number' && (before.output as { round?: unknown }).round === true;
  const index = going ? ((before?.output as { index: number }).index + 1) : 0;
  const rounds = Math.min(items.length, MOST_ROUNDS);
  const trim = going ? { trimTo: last } : {};
  if (items.length === 0) return { ...plain('skipped', 'The list is empty, so the loop was skipped.', { input: { over: step.over ?? null, items: 0 } }), engineBranch: HELD.on };
  if (index >= rounds) {
    const reason =
      count > MOST_ROUNDS
        ? `The loop stopped after 1,000 rounds, the most one loop runs; ${count - MOST_ROUNDS} of its ${count} items were not reached.`
        : `The loop went through all ${items.length} item${items.length === 1 ? '' : 's'}.`;
    return { ...plain('done', reason, { input: { items: count }, output: { rounds } }), engineBranch: HELD.on };
  }
  return { ...plain('done', `Round ${index + 1} of ${rounds}.`, { output: { item: items[index] ?? null, index, round: true } }), engineBranch: HELD.body, next: step.body, ...trim };
}

const UNIT_MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;
const FOR_MS = { seconds: 1_000, ...UNIT_MS } as const;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function factStart(facts: Record<string, unknown>): number | null {
  const start = facts['startTime'] ?? facts['start'] ?? facts['startsAt'];
  const at = typeof start === 'string' ? Date.parse(start) : Number.NaN;
  return Number.isNaN(at) ? null : at;
}

interface SeriesOccurrence {
  originalDate?: unknown;
  state?: unknown;
  start?: unknown;
  status?: unknown;
}

type AppointmentNow = { cancelled: true } | { cancelled: false; start: number };

async function appointmentNow(run: StepRun): Promise<AppointmentNow | null> {
  const id = run.facts['bookingId'];
  const date = run.facts['occurrenceDate'];
  const named = typeof date === 'string' && date !== '';
  if (typeof id !== 'string' || id === '' || run.row.record_kind !== 'contact' || run.row.record_id === null) return null;
  const read = await run.context.tools.call('calendars.bookings.get', { id, ...(named ? { occurrenceDate: date } : {}) });
  if (!read.ok) return read.error.code === 'not_found' || (named && read.error.code === 'invalid_input') ? { cancelled: true } : null;
  const booking = read.data as { contactId?: unknown; status?: unknown; start?: unknown; timeZone?: unknown; series?: unknown; occurrences?: unknown };
  if (booking.contactId !== run.row.record_id) return null;
  if (booking.status === 'cancelled') return { cancelled: true };
  let start = typeof booking.start === 'string' ? Date.parse(booking.start) : Number.NaN;
  if (!named && booking.series !== null && booking.series !== undefined && Array.isArray(booking.occurrences)) {
    const from = factStart(run.facts);
    if (from === null) return null;
    const occurrences = booking.occurrences as SeriesOccurrence[];
    const day = typeof booking.timeZone === 'string' && isTimeZone(booking.timeZone) ? dateOf(from, booking.timeZone) : null;
    const startOf = (o: SeriesOccurrence) => (typeof o.start === 'string' ? Date.parse(o.start) : Number.NaN);
    const gone = (o: SeriesOccurrence) => o.state === 'cancelled' || o.status === 'cancelled';
    const own = occurrences.find((o) => o.originalDate === day) ?? occurrences.find((o) => !gone(o) && startOf(o) >= from);
    if (own === undefined || gone(own)) return { cancelled: true };
    start = startOf(own);
  }
  return Number.isNaN(start) ? null : { cancelled: false, start };
}

const CANCELLED = 'appointment cancelled';

export async function lateSend(run: StepRun, step: Of<'send'>): Promise<Done | null> {
  const tiedOf = (id: string | null) => {
    const found = run.pinned.definition.steps.find((s) => s.id === id);
    return found?.kind === 'wait' ? found.until?.appointment : undefined;
  };
  const latest = run.log.findLast((entry) => tiedOf(entry.stepId) !== undefined);
  if (latest === undefined) return null;
  const booking = await appointmentNow(run);
  const plain = plainOf(step.next);
  if (booking?.cancelled === true) return { ...plain('skipped', 'Not sent: the appointment was cancelled, so the Enrollment ended.'), next: null, ended: CANCELLED };
  const start = booking === null ? factStart(run.facts) : booking.start;
  const offset = tiedOf(latest.stepId)?.offsetMinutes ?? 0;
  if (offset < 0 && start !== null && start <= timedNow()) {
    return plain('skipped', `Not sent: the appointment had already started (${inWords(start, await windowZone(run))}), so this reminder before it was skipped.`);
  }
  return null;
}

function untilOf(run: StepRun, step: Of<'wait'>, now: number, zone: string): number | { none: string } {
  const until = step.until ?? {};
  if (until.at !== undefined) return Date.parse(until.at);
  if (until.field !== undefined) {
    const raw = run.values(`record.${until.field.name}`) ?? run.values(`record.fields.${until.field.name}`);
    const day = asText(raw).slice(0, 10);
    if (!isLocalDate(day)) return { none: `The field ${until.field.name} holds no date to wait for.` };
    return instantAt(addDays(day, until.field.offsetDays), until.time ?? '09:00', zone);
  }
  if (until.appointment !== undefined) {
    const at = factStart(run.facts);
    if (at === null) return { none: 'There is no appointment to wait for.' };
    return at + until.appointment.offsetMinutes * 60_000;
  }
  let day: LocalDate = dateOf(now, zone);
  for (let i = 0; i < 9; i++, day = addDays(day, 1)) {
    if (until.weekday !== undefined && WEEKDAYS[weekdayOf(day)] !== until.weekday) continue;
    const at = instantAt(day, until.time ?? '00:00', zone);
    if (at > now) return at;
  }
  return { none: 'The wait names no time to wait for.' };
}

const EVENT_WORDS = {
  reply: 'a reply',
  'email-open': 'the email to be opened',
  'task-completed': 'the Task to be completed',
  'appointment-booked': 'an appointment',
  'user-reply': "a User's reply to the Contact",
  'link-click': 'a click on the link',
} as const;

type Recurring = NonNullable<NonNullable<Of<'wait'>['until']>['recurring']>;

export async function windowZone(run: Pick<StepRun, 'context' | 'record'> & { pinned: Pick<Pinned, 'definition'> }): Promise<string> {
  const named: string = run.pinned.definition.settings.timeZone;
  if (named !== 'contact' && named !== 'sub-account' && isTimeZone(named)) return named;
  const own = named === 'sub-account' ? null : contactZone(run.record, run.context.now());
  if (own !== null) return own;
  const setting = await run.context.tools.call('settings.get', { key: 'general.time-zone' });
  const value = setting.ok ? (setting.data as { value?: unknown }).value : undefined;
  return typeof value === 'string' && isTimeZone(value) ? value : 'UTC';
}

export function daysLater(now: number, days: number, zone: string): number {
  const wall = new Date(now + offsetAt(now, zone)).toISOString();
  return instantAt(addDays(dateOf(now, zone), days), wall.slice(11, 19), zone);
}

function opensOn(recurring: Recurring, day: LocalDate): boolean {
  if (recurring.every === 'day') return true;
  if (recurring.every === 'week') return (recurring.days ?? []).some((d) => d === WEEKDAYS[weekdayOf(day)]);
  const last = Number(addDays(nextFirstDate(day, 'month'), -1).slice(8, 10));
  return Number(day.slice(8, 10)) === Math.min(recurring.dayOfMonth ?? 1, last);
}

export function nextWindow(recurring: Recurring, zone: string, now: number): { at: number; open: boolean } | null {
  let day: LocalDate = dateOf(now, zone);
  for (let i = 0; i < 400; i++, day = addDays(day, 1)) {
    if (!opensOn(recurring, day)) continue;
    const opens = instantAt(day, recurring.time, zone);
    if (opens > now) return { at: opens, open: false };
    if (recurring.closes !== undefined && recurring.closes > recurring.time && now < instantAt(day, recurring.closes, zone)) return { at: now, open: true };
  }
  return null;
}

function windowWords(recurring: Recurring): string {
  const names: Readonly<Record<string, string>> = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
  const days = (recurring.days ?? []).map((d) => names[d] ?? d);
  const on = recurring.every === 'day' ? 'every day' : recurring.every === 'week' ? `every ${days.length > 1 ? `${days.slice(0, -1).join(', ')} and ${days.at(-1) ?? ''}` : (days[0] ?? 'week')}` : `on day ${recurring.dayOfMonth ?? 1} of every month`;
  return `${on} at ${recurring.time}${recurring.closes === undefined ? '' : ` to ${recurring.closes}`}`;
}

type Advance = NonNullable<Of<'wait'>['advanceWindow']>;

const advanceOf = (advance: Advance): Recurring => ({ every: advance.days === undefined ? 'day' : 'week', ...(advance.days === undefined ? {} : { days: advance.days }), time: advance.opens, closes: advance.closes });

const withinWords = (within: { amount: number; unit: string }): string => `${within.amount} ${within.amount === 1 ? within.unit.replace(/s$/, '') : within.unit}`;

async function waitForConditions(run: StepRun, step: Of<'wait'>, conditions: NonNullable<Of<'wait'>['conditions']>): Promise<Done> {
  const now = timedNow();
  const state = run.check ? kept(run, step.id) : {};
  const within = conditions.within;
  const until = within === undefined ? now + LONGEST_WAIT_MS + 60_000 : typeof state['until'] === 'string' ? Date.parse(state['until']) : now + within.amount * UNIT_MS[within.unit];
  if (await conditionHolds(run, conditions.filter)) {
    const reason = run.check ? 'The Record now meets the conditions, so the Enrollment went on.' : 'The Record already met the conditions, so the Enrollment went on at once.';
    return goOn(run, step, 'done', reason, branchOf(step.branches, ['happened', 'met', 'yes'], 0), { output: { met: true } });
  }
  if (within !== undefined && now >= until) {
    return goOn(run, step, 'done', `The Record did not meet the conditions within ${withinWords(within)}, so the Enrollment went on without them.`, branchOf(step.branches, ['timed-out', 'timeout', 'not-met', 'no'], 1), { output: { met: false } });
  }
  const reason =
    within === undefined
      ? 'Waiting until the Record meets the conditions; it is looked at again each time the Record changes.'
      : `Waiting until the Record meets the conditions, at the latest until ${inWords(until, await windowZone(run))}; it is looked at again each time the Record changes.`;
  return waitUntil(run, step, until, { kind: 'event', reason, requestId: null }, { conditions: true }, reason);
}

export async function waitFor(run: StepRun, step: Of<'wait'>): Promise<Done> {
  const now = timedNow();
  if (step.conditions !== undefined) return waitForConditions(run, step, step.conditions);
  if (step.until?.recurring !== undefined) {
    const recurring = step.until.recurring;
    const zone = await windowZone(run);
    const first = step.branches?.[0];
    const planned = run.check ? kept(run, step.id)['until'] : undefined;
    if (typeof planned === 'string' && Date.parse(planned) > now + 1_000) {
      const reason = `Waiting for the window (${windowWords(recurring)}) to open: ${inWords(Date.parse(planned), zone)}.`;
      return waitUntil(run, step, Date.parse(planned), { kind: 'wait', reason, requestId: null }, { zone }, reason);
    }
    if (run.check) return goOn(run, step, 'done', `The window (${windowWords(recurring)}, ${zone} time) opened, so the Enrollment went on.`, first);
    const next = nextWindow(recurring, zone, now);
    if (next === null) return goOn(run, step, 'skipped', `The window (${windowWords(recurring)}) never opens, so the Enrollment went on.`, first);
    if (next.open) return goOn(run, step, 'done', `The window (${windowWords(recurring)}, ${zone} time) was open, so the Enrollment went on at once.`, first);
    const reason = `Waiting for the window (${windowWords(recurring)}) to open: ${inWords(next.at, zone)}.`;
    return waitUntil(run, step, next.at, { kind: 'wait', reason, requestId: null }, { zone }, reason);
  }
  if (step.event !== undefined) {
    const event = step.event;
    const state = run.check ? kept(run, step.id) : {};
    const until = run.check && typeof state['until'] === 'string' ? Date.parse(state['until']) : now + event.within.amount * UNIT_MS[event.within.unit];
    const what = EVENT_WORDS[event.kind];
    if (state['met'] !== undefined && state['met'] !== null) return goOn(run, step, 'done', `Got ${what} in time.`, branchOf(step.branches, ['happened', 'replied', 'yes', 'opened', 'completed', 'booked', 'clicked'], 0), { output: { met: state['met'] } });
    if (now >= until) return goOn(run, step, 'done', `No ${what.replace(/^(a|the) /, '')} came in time.`, branchOf(step.branches, ['timed-out', 'no-reply', 'no', 'timeout', 'not-opened', 'not-clicked'], 1));
    const since = typeof state['since'] === 'string' ? state['since'] : (await databaseNow(dbOf(run.context))).toISOString();
    const by = inWords(until, await windowZone(run));
    return waitUntil(run, step, until, { kind: 'event', reason: `Waiting for ${what} until ${by}.`, requestId: null }, { since, event: event.kind }, `Waits for ${what} until ${by}.`);
  }
  const state = run.check ? kept(run, step.id) : {};
  const zone = await windowZone(run);
  const timed = step.until !== undefined || step.for === undefined ? null : step.for.unit === 'days' ? daysLater(now, step.for.amount, zone) : now + step.for.amount * FOR_MS[step.for.unit];
  const tied = step.until?.appointment;
  const appointment = tied === undefined ? undefined : (state['appointment'] as { cancelled?: boolean; start?: unknown } | undefined);
  const booking = tied === undefined ? null : await appointmentNow(run);
  if (booking !== null ? booking.cancelled : appointment?.cancelled === true) {
    const replaces = waitingAt(run.log, step.id);
    return { ...plainOf(null)('done', 'The appointment was cancelled, so the Enrollment ended.'), ended: CANCELLED, ...(replaces >= 0 ? { replaces } : {}) };
  }
  const heard = typeof appointment?.start === 'string' ? Date.parse(appointment.start) : Number.NaN;
  const start = tied === undefined ? null : booking?.cancelled === false ? booking.start : !Number.isNaN(heard) ? heard : factStart(run.facts);
  const moved = tied !== undefined && start !== null ? start + tied.offsetMinutes * 60_000 : null;
  const until =
    moved !== null && !Number.isNaN(moved)
      ? moved
      : run.check && step.until?.field === undefined && typeof state['until'] === 'string'
        ? Date.parse(state['until'])
        : (timed ?? untilOf(run, step, now, zone));
  const first = step.branches?.[0];
  if (typeof until !== 'number' || Number.isNaN(until)) return goOn(run, step, 'skipped', `${typeof until === 'number' ? 'The wait names no time to wait for.' : until.none} The Enrollment went on.`, first);
  if (until <= now + 1_000) {
    if (tied !== undefined && tied.offsetMinutes < 0 && start !== null && start <= now) {
      return goOn(run, step, 'skipped', `The appointment had already started (${inWords(start, zone)}), so the wait before it was skipped.`, first);
    }
    const opening = step.advanceWindow === undefined ? null : nextWindow(advanceOf(step.advanceWindow), zone, now);
    if (opening !== null && !opening.open) {
      const why = `The wait is over, but outside the hours it may go on in (${windowWords(advanceOf(step.advanceWindow as Advance))}); the Enrollment goes on ${inWords(opening.at, zone)}.`;
      return waitUntil(run, step, opening.at, { kind: 'wait', reason: why, requestId: null }, { advance: true, zone }, why);
    }
    const reason = run.check ? 'The wait is over.' : `The date had passed (${inWords(until, zone)}), so the Enrollment went on at once.`;
    return goOn(run, step, 'done', reason, first);
  }
  return waitUntil(run, step, until, { kind: 'wait', reason: `Waiting until ${inWords(until, zone)}.`, requestId: null }, appointment ? { appointment } : {}, `Waits until ${inWords(until, zone)}.`);
}

export async function drip(run: StepRun, step: Of<'drip'>): Promise<Done> {
  const now = timedNow();
  const interval = step.every.amount * UNIT_MS[step.every.unit];
  const pace = `at most ${step.batchSize} every ${withinWords(step.every)}`;
  if (run.row.test) return goOn(run, step, 'done', `A test is let through the drip at once (${pace}).`, undefined);
  if (run.check) {
    const planned = kept(run, step.id)['release'];
    const at = typeof planned === 'string' ? Date.parse(planned) : Number.NaN;
    if (!Number.isNaN(at) && at > now + 1_000) {
      const reason = `Waiting for its batch (${pace}), let on ${inWords(at, await windowZone(run))}.`;
      return waitUntil(run, step, at, { kind: 'wait', reason, requestId: null }, { release: iso(at) }, reason);
    }
    if (!Number.isNaN(at) && at + interval > now) return goOn(run, step, 'done', `Let on with its batch (${pace}).`, undefined, { output: { release: iso(at) } });
  }
  const at = await batchPlace(run, step, now, interval);
  if (at <= now + 1_000) return goOn(run, step, 'done', `Let on at once with its batch (${pace}).`, undefined, { output: { release: iso(at) } });
  const reason = `Waiting for its batch (${pace}), let on ${inWords(at, await windowZone(run))}.`;
  return waitUntil(run, step, at, { kind: 'wait', reason, requestId: null }, { release: iso(at) }, reason);
}

async function batchPlace(run: StepRun, step: Of<'drip'>, now: number, interval: number): Promise<number> {
  const db = dbOf(run.context);
  const { row } = run;
  const key = [row.sub_account_id, row.account_id, row.workflow_id, step.id];
  await db.query(
    'INSERT INTO workflow_drip_batches (sub_account_id, account_id, workflow_id, step_id, release_at, taken) VALUES ($1, $2, $3, $4, $5, 0) ON CONFLICT DO NOTHING',
    [...key, iso(now)],
  );
  const { rows } = await db.query<{ release_at: Date; taken: number }>(
    'SELECT release_at, taken FROM workflow_drip_batches WHERE sub_account_id = $1 AND account_id = $2 AND workflow_id = $3 AND step_id = $4 FOR UPDATE',
    key,
  );
  const newest = rows[0];
  if (newest === undefined) throw new Error("a drip step's batch row came back empty");
  const last = newest.release_at.getTime();
  const joins = newest.taken < step.batchSize && last + interval > now;
  const at = joins ? last : Math.max(last + interval, now);
  await db.query('UPDATE workflow_drip_batches SET release_at = $5, taken = $6 WHERE sub_account_id = $1 AND account_id = $2 AND workflow_id = $3 AND step_id = $4', [
    ...key,
    iso(at),
    joins ? newest.taken + 1 : 1,
  ]);
  return at;
}

export function choiceOf(step: Of<'interactive'>, body: unknown): number | null {
  const text = asText(body).trim().toLowerCase();
  if (text === '') return null;
  const n = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (Number.isInteger(n) && n >= 1 && n <= step.choices.length) return n - 1;
  const at = step.choices.findIndex((choice) => choice.trim().toLowerCase() === text);
  return at >= 0 ? at : null;
}

export async function interactive(run: StepRun, step: Of<'interactive'>): Promise<Done> {
  const { context, row, values } = run;
  const now = timedNow();
  const noAnswer = () => branchOf(step.branches, ['no-answer', 'no answer', 'timeout', 'none'], step.choices.length);
  const held = run.check && kept(run, step.id)['window'] === true;
  if (run.check && !held) {
    const state = kept(run, step.id);
    const met = state['met'];
    const index = met !== null && typeof met === 'object' ? (met as { index?: unknown }).index : undefined;
    if (typeof index === 'number' && step.choices[index] !== undefined) {
      const choice = step.choices[index];
      return goOn(run, step, 'done', `The answer was ${choice}.`, branchOf(step.branches, [choice], index), { output: { choice } });
    }
    const until = typeof state['until'] === 'string' ? Date.parse(state['until']) : now;
    if (now >= until) return goOn(run, step, 'done', `No answer came within ${step.waitMinutes} minutes.`, noAnswer());
    const by = inWords(until, await windowZone(run));
    return waitUntil(run, step, until, { kind: 'event', reason: `Waiting for an answer until ${by}.`, requestId: null }, state, `Waits for an answer until ${by}.`);
  }
  if (row.record_kind !== 'contact' || row.record_id === null) return goOn(run, step, 'skipped', 'There is no Contact to ask.', noAnswer());
  const shut = await windowShut(context, row, run.pinned, run.record);
  if (shut) return waitUntil(run, step, Date.parse(shut.until), { kind: 'send-window', reason: shut.reason, requestId: null }, { window: true }, shut.reason);
  const body = render(step.body, values);
  const buttons = step.channel === 'live-chat';
  const channelAccountId = step.channelAccountId ?? run.pinned.definition.settings.senders.channelAccountIds[step.channel];
  const input = {
    contactId: row.record_id,
    channel: step.channel,
    body: buttons ? body : [body, ...step.choices.map((choice, n) => `${n + 1} ${choice}`)].join('\n'),
    ...(buttons ? { buttons: step.choices.map((choice) => ({ text: choice, value: choice })) } : { replies: true }),
    ...(channelAccountId ? { channelAccountId } : {}),
    ...(run.pinned.type ? { purpose: run.pinned.type } : {}),
  };
  const message = (await act(context, 'conversations.send', input, step.id)) as { id?: unknown };
  const until = now + step.waitMinutes * 60_000;
  const since = (await databaseNow(dbOf(context))).toISOString();
  const by = inWords(until, await windowZone(run));
  return {
    ...waitUntil(run, step, until, { kind: 'event', reason: `Waiting for an answer until ${by}.`, requestId: null }, { since, messageId: typeof message.id === 'string' ? message.id : null }, `Asked; waits for an answer until ${by}.`),
    input,
    messageId: typeof message.id === 'string' ? message.id : null,
  };
}

function hasTag(run: StepRun, tag: string): boolean {
  const tags = run.record['tags'];
  return Array.isArray(tags) && tags.some((t) => asText(t !== null && typeof t === 'object' && 'name' in t ? (t as { name: unknown }).name : t).toLowerCase() === tag.toLowerCase());
}

export function goal(run: StepRun, step: Of<'goal'>): Done {
  const met = step.condition.tag !== undefined && hasTag(run, step.condition.tag);
  if (met || (run.check && kept(run, step.id)['met'] !== undefined)) return goOn(run, step, 'done', 'The goal is met.', undefined);
  const what = step.condition.tag !== undefined ? `the tag ${step.condition.tag}` : `a ${step.condition.event ?? 'goal event'}`;
  if (step.whenUnmet === 'continue') return goOn(run, step, 'done', `The goal (${what}) is not met; the Enrollment went on.`, undefined);
  if (step.whenUnmet === 'end') return { ...plainOf(null)('done', `The goal (${what}) is not met, so the Enrollment ended.`), engineBranch: HELD.end, ended: 'goal not met', ...(run.check ? { replaces: waitingAt(run.log, step.id) } : {}) };
  return waitUntil(run, step, timedNow() + LONGEST_WAIT_MS, { kind: 'event', reason: `Waiting until the goal is met: ${what}.`, requestId: null }, {}, `Waits until the goal is met: ${what}.`);
}

export async function approval(run: StepRun, step: Of<'approval'>): Promise<Done> {
  if (step.about === 'post') return postApproval(run, step);
  const { context, row } = run;
  const db = dbOf(context);
  const place = { subAccountId: row.sub_account_id, accountId: row.account_id };
  if (!run.check) {
    const left: string[] = [];
    for (const id of step.approverIds) {
      const user = await userInSubAccount(db, place, id);
      if (!user.ok) left.push(user.name || id);
    }
    if (left.length === step.approverIds.length) {
      return { ...plainOf(null)('skipped', `No approver this step names is still a User of this Sub-account (${left.join(', ')}), so there is no one to ask.`), stops: true };
    }
    const request = (await act(context, 'workflows.approvals.request', { enrollmentId: row.id, stepId: step.id }, step.id)) as { id: string };
    const until = timedNow() + step.waitHours * 3_600_000;
    const subject = render(step.subject, run.values);
    return waitUntil(run, step, until, { kind: 'approval', reason: `Waiting for approval: ${subject}`, requestId: request.id }, { requestId: request.id }, `Asked for approval: ${subject}`);
  }
  const state = kept(run, step.id);
  const requestId = typeof state['requestId'] === 'string' ? state['requestId'] : null;
  const until = typeof state['until'] === 'string' ? Date.parse(state['until']) : timedNow();
  const { rows } = await db.query<ApprovalRow>(`SELECT ${APPROVAL_COLUMNS} FROM workflow_approval_requests WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [row.sub_account_id, row.account_id, requestId]);
  const request = rows[0];
  const out = (r: ApprovalRow) => ({ requestId: r.id, status: r.status, comment: r.comment, decidedBy: r.decided_by });
  if (request?.status === 'approved') return goOn(run, step, 'done', 'Approved.', branchOf(step.branches, ['approved', 'approve', 'yes'], 0), { output: out(request) });
  if (request?.status === 'rejected') return goOn(run, step, 'done', `Rejected${request.comment ? `: ${request.comment}` : '.'}`, branchOf(step.branches, ['rejected', 'reject', 'no'], 1), { output: out(request) });
  if (request && request.status === 'waiting' && timedNow() < until) {
    return waitUntil(run, step, until, { kind: 'approval', reason: `Waiting for approval: ${request.subject}`, requestId: request.id }, { requestId: request.id }, `Asked for approval: ${request.subject}`);
  }
  if (request?.status === 'waiting') {
    const { rows: expired } = await db.query<ApprovalRow>(
      `UPDATE workflow_approval_requests SET status = 'expired', version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${APPROVAL_COLUMNS}`,
      [row.sub_account_id, row.account_id, request.id],
    );
    if (expired[0]) {
      logApproval(context, request, expired[0]);
    }
  }
  return goOn(run, step, 'done', `Nobody answered within ${step.waitHours} hours.`, branchOf(step.branches, ['no-answer', 'expired', 'timeout'], 2), { output: request ? { ...out(request), status: 'expired' } : null });
}

async function postApproval(run: StepRun, step: Of<'approval'>): Promise<Done> {
  const { context } = run;
  if (!run.check) {
    const postId = typeof run.facts['postId'] === 'string' ? run.facts['postId'] : null;
    if (postId === null) return { ...plainOf(null)('skipped', 'This run has no social post to approve: its trigger is not a social post trigger.'), stops: true };
    const subject = render(step.subject, run.values);
    const request = (await act(context, POST_APPROVAL_TOOL, { id: postId, approverIds: step.approverIds, message: subject }, step.id)) as { requestId?: unknown; id?: unknown };
    const requestId = typeof request.requestId === 'string' ? request.requestId : typeof request.id === 'string' ? request.id : null;
    if (requestId === null) throw new Error('campaigns.approval.request answered no request id');
    const until = timedNow() + step.waitHours * 3_600_000;
    return waitUntil(run, step, until, { kind: 'approval', reason: `Waiting for approval of the post: ${subject}`, requestId }, { requestId, postId, subject }, `Asked for approval of the post: ${subject}`);
  }
  const state = kept(run, step.id);
  const requestId = typeof state['requestId'] === 'string' ? state['requestId'] : null;
  const until = typeof state['until'] === 'string' ? Date.parse(state['until']) : timedNow();
  const decided = state['decided'] !== null && typeof state['decided'] === 'object' ? (state['decided'] as Record<string, unknown>) : null;
  const out = (status: string) => ({ requestId, postId: state['postId'] ?? null, status, comment: decided?.['comment'] ?? null, decidedBy: decided?.['decidedBy'] ?? null });
  if (decided?.['decision'] === 'approved') return goOn(run, step, 'done', 'The post was approved.', branchOf(step.branches, ['approved', 'approve', 'yes'], 0), { output: out('approved') });
  if (decided?.['decision'] === 'rejected') {
    const comment = typeof decided['comment'] === 'string' && decided['comment'] !== '' ? decided['comment'] : null;
    return goOn(run, step, 'done', `The post was rejected${comment ? `: ${comment}` : '.'}`, branchOf(step.branches, ['rejected', 'reject', 'no'], 1), { output: out('rejected') });
  }
  if (timedNow() < until) {
    const subject = typeof state['subject'] === 'string' ? state['subject'] : render(step.subject, run.values);
    return waitUntil(run, step, until, { kind: 'approval', reason: `Waiting for approval of the post: ${subject}`, requestId }, { requestId, postId: state['postId'] ?? null, subject }, `Asked for approval of the post: ${subject}`);
  }
  return goOn(run, step, 'done', `Nobody decided on the post within ${step.waitHours} hours.`, branchOf(step.branches, ['no-answer', 'expired', 'timeout'], 2), { output: out('waiting') });
}

export async function otherWorkflows(run: StepRun, step: Of<'workflow'>, targets: { id: string; kind: string }[]): Promise<Done> {
  const plain = plainOf(step.next);
  const { context, row } = run;
  if (targets.length === 0) return plain('skipped', 'There is no linked Record to act on.');
  const ids = targets.map((t) => t.id);
  if (step.action === 'add') {
    const done: unknown[] = [];
    const refused: string[] = [];
    let setup = false;
    for (const [n, workflowId] of (step.workflowIds ?? []).entries()) {
      try {
        done.push(await act(context, 'workflows.enrol', { workflowId, recordIds: ids }, `${step.id}.${n}`));
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        refused.push(error.message);
        setup ||= error.setup;
      }
    }
    if (done.length === 0) return plain('skipped', refused.join(' ') || 'The step names no workflow.', { input: { workflowIds: step.workflowIds ?? [], recordIds: ids }, ...(setup ? { setup: true as const } : {}) });
    return plain('done', refused.length ? refused.join(' ') : null, { input: { workflowIds: step.workflowIds ?? [], recordIds: ids }, output: done.length === 1 ? done[0] : done });
  }
  const db = dbOf(context);
  const only = step.action === 'remove' ? (step.workflowIds ?? []) : null;
  const active = await enrollmentsHere(db, "e.account_id = $1 AND e.record_id = ANY ($2::uuid[]) AND e.status = 'active' AND NOT e.test AND e.workflow_id <> $3", [row.account_id, ids, row.workflow_id], { live: false });
  const leaving = active.filter((e) => only === null || only.includes(e.workflow_id)).map((e) => e.id);
  if (leaving.length === 0) return plain('done', 'The Record is in no other workflow to take it out of.');
  const out = await act(context, 'workflows.enrollments.remove', { ids: leaving }, step.id);
  return plain('done', null, { input: { ids: leaving }, output: out });
}

const WEBHOOK_TIMEOUT_MS = 10_000;
const WEBHOOK_ANSWER_BYTES = 1024 * 1024;
const WEBHOOK_TRIES = 3;
const CREDENTIAL_PURPOSE = 'workflows.credential';

interface CredentialRow {
  id: string;
  kind: 'bearer' | 'basic' | 'header' | 'oauth2';
  secret_id: string | null;
  refresh_url: string | null;
  refresh_token_id: string | null;
  expires_at: Date | null;
}

const MASK = '********';

function queryMasked(url: string): string {
  const at = url.indexOf('?');
  return at === -1 ? url : `${url.slice(0, at)}?${MASK}`;
}

interface Opened {
  id: string;
  kind: CredentialRow['kind'];
  secret: string;
  refresh: { url: string; token: string } | null;
}

async function openCredential(run: StepRun, credentialId: string): Promise<Opened | { problem: string }> {
  const db = dbOf(run.context);
  const { rows } = await db.query<CredentialRow>(
    'SELECT id, kind, secret_id, refresh_url, refresh_token_id, expires_at FROM workflow_credentials WHERE account_id = $1 AND id = $2 AND deleted_at IS NULL',
    [run.row.account_id, credentialId],
  );
  const credential = rows[0];
  if (!credential?.secret_id) return { problem: 'The credential this step names is gone; choose another and publish again.' };
  const secret = await secrets.get(db, credential.secret_id, CREDENTIAL_PURPOSE);
  if (secret === null) return { problem: 'The credential this step names has no secret stored.' };
  let refresh: Opened['refresh'] = null;
  if (credential.kind === 'oauth2' && credential.expires_at !== null && credential.expires_at.getTime() <= timedNow() + 30_000 && credential.refresh_url && credential.refresh_token_id) {
    const token = await secrets.get(db, credential.refresh_token_id, CREDENTIAL_PURPOSE);
    if (token === null) return { problem: "The credential's refresh token is missing; store the credential again." };
    refresh = { url: credential.refresh_url, token };
  }
  return { id: credential.id, kind: credential.kind, secret, refresh };
}

function credentialHeaders(kind: CredentialRow['kind'], secret: string): [string, string][] {
  switch (kind) {
    case 'bearer':
    case 'oauth2':
      return [['authorization', `Bearer ${secret}`]];
    case 'basic':
      return [['authorization', `Basic ${Buffer.from(secret).toString('base64')}`]];
    case 'header': {
      const at = secret.indexOf(':');
      return at > 0 ? [[secret.slice(0, at).trim().toLowerCase(), secret.slice(at + 1).trim()]] : [['authorization', secret]];
    }
  }
}

function tokenOf(answer: FetchAnswer): { token: string; expiresIn: number | null } | { problem: string } {
  let token: { access_token?: unknown; expires_in?: unknown } = {};
  try {
    token = JSON.parse(Buffer.from(answer.body).toString('utf8')) as typeof token;
  } catch {
  }
  if (answer.status < 200 || answer.status >= 300 || typeof token.access_token !== 'string') return { problem: `The token could not be refreshed: its address answered ${answer.status}.` };
  return { token: token.access_token, expiresIn: typeof token.expires_in === 'number' ? token.expires_in : null };
}

const NOT_CONNECTED = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND']);

function neverSent(error: unknown): boolean {
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 4; at = at.cause, depth++) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === 'string' && NOT_CONNECTED.has(code)) return true;
    if (/\bconnect (ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)\b|\bgetaddrinfo (EAI_AGAIN|ENOTFOUND)\b/.test(at.message)) return true;
  }
  return false;
}

export async function webhook(run: StepRun, step: Of<'webhook'>): Promise<Done> {
  const success = branchOf(step.branches, ['success', 'ok'], 0);
  const failure = branchOf(step.branches, ['failure', 'failed', 'error'], 1);
  const state = run.check ? kept(run, step.id) : {};
  const tries = (typeof state['tries'] === 'number' ? state['tries'] : 0) + 1;
  const eventId = typeof state['eventId'] === 'string' ? state['eventId'] : uuidv7();
  const url = render(step.url, run.values);
  const body = step.body === undefined ? undefined : JSON.stringify(renderDeep(step.body, run.values));
  const headers: [string, string][] = Object.entries(step.headers).map(([name, value]) => [name.toLowerCase(), render(value, run.values, true)]);
  if (body !== undefined && !headers.some(([name]) => name === 'content-type')) headers.push(['content-type', 'application/json']);
  headers.push(['webhook-id', eventId]);
  const shown = { method: step.method, url: queryMasked(url), headers: Object.fromEntries(headers.map(([n]) => [n, MASK])), ...(body === undefined ? {} : { body: JSON.parse(body) as unknown }) };
  const failed = (reason: string): Done => goOn(run, step, 'failed', reason, failure, { input: shown });
  const network = run.deps.network;
  if (!network) return failed('Webhook steps cannot reach the internet here.');
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return failed(`"${queryMasked(url)}" is not a web address.`);
  }
  const reach = (to: string, init: { method: string; headers: [string, string][]; body?: Buffer }) =>
    reachOut(
      { network, allowHosts: new Set([new URL(to).hostname]), blocked: [], maxResponseBytes: WEBHOOK_ANSWER_BYTES, signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) },
      { url: to, method: init.method, headers: init.headers, body: init.body ?? null },
    );
  if (run.context.grantId !== undefined && !run.check) {
    const limit = await run.context.tools.call('send-limits.get', { grantId: run.context.grantId });
    const on = limit.ok ? (limit.data as { effective?: unknown }).effective === 'on' : limit.error.code !== 'unknown_tool';
    if (on) await askPerson(run.context, run.row, step, 'send-outside-limit', `A webhook request (${step.method} ${url}) from a workflow an agent published, under its Send limit.`);
  }
  const credential = step.credentialId === undefined ? null : await openCredential(run, step.credentialId);
  if (credential !== null && 'problem' in credential) return failed(credential.problem);
  let answer: FetchAnswer | { error: unknown };
  let fresh: { token: string; expiresIn: number | null } | null = null;
  try {
    answer = await run.context.outside(async () => {
      let secret = credential?.secret ?? null;
      if (credential?.refresh) {
        const got = tokenOf(
          await reach(credential.refresh.url, {
            method: 'POST',
            headers: [['content-type', 'application/x-www-form-urlencoded']],
            body: Buffer.from(new URLSearchParams({ grant_type: 'refresh_token', refresh_token: credential.refresh.token }).toString()),
          }),
        );
        if ('problem' in got) throw new Refused(got.problem);
        fresh = got;
        secret = got.token;
      }
      const sent = credential && secret !== null ? [...headers, ...credentialHeaders(credential.kind, secret)] : headers;
      return reach(url, { method: step.method, headers: sent, ...(body === undefined ? {} : { body: Buffer.from(body) }) });
    }, step.safeToRepeat ? { again: 'checks-first' } : { again: { never: 'its author did not mark the webhook safe to repeat, and a request that may have arrived is not sent again' } });
  } catch (error) {
    if (error instanceof Refused) return failed(error.message);
    answer = { error };
  }
  const renewed = fresh as { token: string; expiresIn: number | null } | null;
  if (renewed !== null && credential !== null) {
    const db = dbOf(run.context);
    const secretId = await secrets.put(db, { purpose: CREDENTIAL_PURPOSE, value: renewed.token });
    await db.query('UPDATE workflow_credentials SET secret_id = $3, expires_at = $4, version = version + 1 WHERE account_id = $1 AND id = $2', [
      run.row.account_id,
      credential.id,
      secretId,
      renewed.expiresIn === null ? null : new Date(timedNow() + renewed.expiresIn * 1000),
    ]);
  }
  const again = (reason: string): Done => {
    if (tries >= WEBHOOK_TRIES) return failed(`${reason} It was tried ${WEBHOOK_TRIES} times.`);
    const seconds = 2 ** (tries - 1);
    const until = timedNow() + 1_000 * seconds;
    return waitUntil(run, step, until, null, { eventId, tries }, `${reason} Trying again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`);
  };
  if ('error' in answer) {
    const error = answer.error;
    const message = error instanceof Error ? error.message : String(error);
    if (/private|loopback|link-local/i.test(message)) return failed(`Private address not allowed: ${host} points at a private address, which webhook steps never reach.`);
    if (/refused|not a web address|https only|user name|does not resolve|not one of the hosts/i.test(message) && !/ECONNREFUSED|connection/i.test(message)) return failed(message);
    if (neverSent(error)) return again(`${host} could not be reached (${message}).`);
    const what = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError' || /timed? ?out|abort/i.test(message)) ? 'did not answer in time' : `cut the connection (${message})`;
    return step.safeToRepeat ? again(`${host} ${what}.`) : failed(`${host} ${what}. Its outcome is unknown: the request may have arrived, so it is not sent again.`);
  }
  const textBody = Buffer.from(answer.body).toString('utf8');
  let parsed: unknown = textBody;
  try {
    parsed = textBody === '' ? null : (JSON.parse(textBody) as unknown);
  } catch {
  }
  const output = { status: answer.status, body: parsed };
  if (answer.status >= 300 && answer.status < 400) {
    const location = answer.headers.find(([name]) => name.toLowerCase() === 'location')?.[1];
    return failed(`${host} answered with a redirect (${answer.status}${location ? ` to ${location}` : ''}), which webhook steps do not follow.`);
  }
  if (answer.status === 429 || answer.status >= 500) return again(`${host} answered ${answer.status}.`);
  if (answer.status >= 400) return goOn(run, step, 'failed', `${host} answered ${answer.status}.`, failure, { input: shown, output });
  return goOn(run, step, 'done', null, success, { input: shown, output });
}

export async function commentReply(run: StepRun, step: Of<'comment-reply'>): Promise<Done> {
  const plain = plainOf(step.next);
  const { facts, context } = run;
  const conversationId = typeof facts['conversationId'] === 'string' ? facts['conversationId'] : null;
  if (conversationId === null || typeof facts['commentId'] !== 'string') return plain('skipped', 'There is no comment to reply to: the run did not start from a comment.');
  const base = {
    conversationId,
    commentId: facts['commentId'],
    ...(typeof facts['channel'] === 'string' ? { channel: facts['channel'] } : {}),
    ...(typeof facts['channelAccountId'] === 'string' ? { channelAccountId: facts['channelAccountId'] } : {}),
    ...(run.pinned.type ? { purpose: run.pinned.type } : {}),
  };
  const parts: { reply: 'public' | 'private'; body: string }[] = [];
  if (step.publicReply) parts.push({ reply: 'public', body: render(step.publicReply, run.values) });
  if (step.privateMessage) parts.push({ reply: 'private', body: render(step.privateMessage, run.values) });
  if (parts.length === 0) return plain('skipped', 'The step has no reply to send.');
  const sent: unknown[] = [];
  const refused: string[] = [];
  for (const part of parts) {
    try {
      sent.push(await act(context, 'conversations.send', { ...base, reply: part.reply, body: part.body }, `${step.id}.${part.reply}`));
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      refused.push(`The ${part.reply} reply was not sent: ${error.message}`);
    }
  }
  const input = parts.map((p) => ({ ...base, ...p }));
  if (sent.length === 0) return plain('skipped', refused.join(' '), { input });
  const output = sent.length === 1 ? sent[0] : sent;
  const queued = (sent as { id?: unknown; status?: unknown }[]).find((m) => m.status === 'queued' && typeof m.id === 'string');
  if (queued !== undefined && waitsForSend(step)) {
    return plain('waiting', 'Sending: waiting for the network to take the reply.', { input, output, messageId: queued.id as string, next: step.id, engineBranch: SEND_BRANCH.sending });
  }
  return plain('done', refused.length ? refused.join(' ') : null, { input, output });
}

export async function channelWindow(run: StepRun, step: Of<'channel-window'>): Promise<Done> {
  const { context, row, facts } = run;
  const open = branchOf(step.branches, ['open'], 0);
  const closed = branchOf(step.branches, ['closed'], 1);
  const contactId = row.record_kind === 'contact' ? row.record_id : typeof facts['contactId'] === 'string' ? facts['contactId'] : null;
  const rules = (dataOf(await context.tools.call('channels.list', { channel: step.channel })) as { channels: { replyWindowHours: number | null }[] }).channels[0];
  const hours = rules?.replyWindowHours ?? null;
  if (hours === null) return goOn(run, step, 'done', `${step.channel} has no reply window.`, open);
  if (contactId === null) return goOn(run, step, 'done', 'There is no Contact whose window to check.', closed);
  const accountId = step.channelAccountId ?? run.pinned.definition.settings.senders.channelAccountIds[step.channel];
  const filter = { contactId, channel: step.channel, ...(accountId ? { channelAccountId: accountId } : {}) };
  const listed = dataOf(await context.tools.call('conversations.list', { filter, limit: 50 })) as { conversations: { id: string }[] };
  let last = Number.NEGATIVE_INFINITY;
  for (const conversation of listed.conversations) {
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const got = dataOf(await context.tools.call('conversations.messages.list', { conversationId: conversation.id, limit: 200, ...(cursor ? { cursor } : {}) })) as {
        messages: { direction: string; channelAccountId: string | null; at: string; comment: unknown }[];
        cursor: string | null;
      };
      for (const m of got.messages) if (m.direction === 'inbound' && m.comment === null && (accountId === undefined || m.channelAccountId === accountId)) last = Math.max(last, Date.parse(m.at));
      cursor = got.cursor;
      if (cursor === null) break;
    }
  }
  const age = timedNow() - last;
  const input = { channel: step.channel, channelAccountId: accountId ?? null, lastWrote: Number.isFinite(last) ? iso(last) : null };
  if (age <= hours * 3_600_000) return goOn(run, step, 'done', `The ${hours}-hour window is open.`, open, { input });
  return goOn(run, step, 'done', Number.isFinite(last) ? `The ${hours}-hour window is closed: the person last wrote more than ${hours} hours ago.` : `The ${hours}-hour window is closed: the person never wrote.`, closed, { input });
}
