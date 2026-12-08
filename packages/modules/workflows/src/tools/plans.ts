// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { findRecords, hiddenKeys, kindSpec, loadFields, standardValues, userInSubAccount } from '@mados/record-core';
import { appLink, isAppPage, withoutSecretsOf, type ToolContext } from '@mados/tools';
import { isEmail } from '@mados/shared';
import { addDays, dateOf, instantAt, localDate } from '@mados/shared/local-time';
import { CONTACT_FIELDS, STEP_TOOLS, SENDING_KINDS } from '../catalogue.ts';
import { mergeFields, render, renderDeep } from '../definition.ts';
import { endEnrollments, enrollmentsHere, type EnrollmentRow } from '../enrollments.ts';
import { SEND_BRANCH, paysWallet, waitsForSend, type Pinned } from '../program.ts';
import type { Definition, Step } from '../schemas.ts';
import { dbOf } from '../store.ts';
import { timedNow } from '../timed.ts';
import { EMAIL_TEMPLATE_PIN } from '../publishing.ts';
import { GIVEN_TIME_FORMS, Refused, act, bookingStart, dataOf, firstStageOf, opportunityCall, opportunityIdOf, plainOf, toolInputOf, triggerBooking, visitorKeysInInput, walletWait, type Done } from './acting.ts';
import { windowZone, type StepRun } from './steps.ts';

export interface StepCall {
  tool: string;
  input: unknown;
  after?: (answers: readonly unknown[]) => unknown;
  key: string;
  visitorKeys?: readonly string[];
  kept?: (answer: unknown) => unknown;
}

export type Plan =
  | { skip: string }
  | {
      calls: StepCall[];
      removes?: number;
      done?: (answers: unknown[]) => Done | Promise<Done>;
    };

export type PlanRow = Pick<EnrollmentRow, 'id' | 'workflow_id' | 'record_id' | 'record_kind' | 'sub_account_id' | 'account_id'>;

export type Planning = Pick<StepRun, 'context' | 'deps' | 'record' | 'values' | 'untrusted' | 'facts'> & { row: PlanRow; pinned: Pick<Pinned, 'definition' | 'type' | 'pins'> };

type Of<K extends Step['kind']> = Extract<Step, { kind: K }>;
type Planner<K extends Step['kind']> = (p: Planning, step: Of<K>) => Plan | Promise<Plan>;

export const oneOrAll = (list: readonly unknown[]): unknown => (list.length === 1 ? list[0] : list);

const nth = (step: { id: string }, n: number): string => (n === 0 ? step.id : `${step.id}.${n}`);

const contactOf = (row: PlanRow): string | null => (row.record_kind === 'contact' ? row.record_id : null);

const PLANS: { [K in Step['kind']]?: Planner<K> } = {
  tags: async (p, step) => {
    const targets = await targetsOf(p.context, p.row, step.target);
    if (targets.length === 0) return { skip: 'There is no linked Record to tag.' };
    const tool = step.action === 'add' ? 'records.tags.add' : 'records.tags.remove';
    const tags = step.tags.map((t) => render(t, p.values));
    return { calls: targets.map((t, n) => ({ tool, input: { recordId: t.id, tags }, key: `${step.id}.${n}` })) };
  },
  'offer-access': (p, step) => {
    const contactId = contactOf(p.row);
    if (contactId === null) return { skip: 'Offer access is given to a Contact, and this run has none.' };
    const tool = step.action === 'grant' ? 'memberships.entitlements.grant' : 'memberships.entitlements.revoke';
    return { calls: [{ tool, input: { offerId: step.offerId, contactIds: [contactId] }, key: `${step.id}.0` }] };
  },
  badge: (p, step) => {
    const contactId = contactOf(p.row);
    if (contactId === null) return { skip: 'A badge is awarded to a Contact, and this run has none.' };
    const call = step.action === 'award' ? { tool: 'memberships.badges.award', input: { badgeId: step.badgeId, contactIds: [contactId] } } : { tool: 'memberships.badges.revoke', input: { badgeId: step.badgeId, contactId } };
    return { calls: [{ ...call, key: `${step.id}.0` }] };
  },
  'channel-access': (p, step) => {
    const contactId = contactOf(p.row);
    if (contactId === null) return { skip: 'Private channel access is given to a Contact, and this run has none.' };
    const tool = step.action === 'grant' ? 'memberships.channels.access.grant' : 'memberships.channels.access.revoke';
    const input = { channelId: step.channelId, contactId };
    const done = ([output]: unknown[]): Done => {
      const said = (output as { message?: unknown } | null)?.message;
      return plainOf(step.next)('done', typeof said === 'string' && said !== '' ? said : null, { input, output });
    };
    return { calls: [{ tool, input, key: `${step.id}.0` }], done };
  },
  affiliate: async (p, step) => {
    const contactId = contactOf(p.row);
    if (contactId === null) return { skip: 'An affiliate step acts on a Contact, and this run has none.' };
    const one = (tool: string, input: unknown): Plan => ({ calls: [{ tool, input, key: `${step.id}.0` }] });
    if (step.action === 'add') return one('affiliates.create', { programId: step.campaignId, contactId });
    if (step.action === 'record-sale') {
      if (step.amount === undefined) return { skip: 'The step names no sale amount to record.' };
      return one('affiliates.sales.add', { contactId, amount: step.amount });
    }
    if (step.action === 'refer') {
      const affiliateId = step.affiliateId === undefined ? '' : String(render(step.affiliateId, p.values)).trim();
      if (affiliateId === '') return { skip: 'The step names no affiliate to refer the Contact to.' };
      return one('affiliates.referrals.record', { affiliateId, contactId });
    }
    const found = (await act(p.context, 'affiliates.list', { programId: step.campaignId, contactId }, `${step.id}.find`)) as { affiliates?: { id: string; status: string }[] };
    const affiliate = found.affiliates?.find((a) => a.status !== 'removed');
    if (!affiliate) return { skip: 'The Contact is not an affiliate in this program.' };
    if (step.action === 'update') {
      const filled = (text: string | undefined): string => (text === undefined ? '' : String(render(text, p.values)).trim());
      const coupon = filled(step.coupon);
      const payoutEmail = filled(step.payoutEmail);
      const input = { id: affiliate.id, ...(step.status === undefined ? {} : { status: step.status }), ...(coupon === '' ? {} : { coupon }), ...(payoutEmail === '' ? {} : { payoutEmail }) };
      if (Object.keys(input).length === 1) return { skip: 'An update step names nothing to change, so the affiliate was left as they are.' };
      return one('affiliates.update', input);
    }
    return one('affiliates.remove', { id: affiliate.id });
  },
  note: async (p, step) => {
    const targets = await targetsOf(p.context, p.row, step.target);
    if (targets.length === 0) return { skip: 'There is no linked Record to add the note to.' };
    return { calls: [{ tool: 'records.notes.create', input: { recordIds: targets.map((t) => t.id), body: render(step.body, p.values) }, key: `${step.id}.0` }] };
  },
  tool: async (p, step) => {
    if (mergeFields(step.input).some((name) => name.split('|')[0]?.trim() === TRIGGER_BOOKING)) {
      const named = await triggerBooking(p.context, p.row, p.values(TRIGGER_BOOKING), {
        none: 'This Enrollment did not start from an appointment, so the step had no appointment to act on.',
        noContact: "A step on the run's appointment acts for a Contact, and this run has none.",
      });
      if ('skip' in named) return named;
    }
    const called = p.deps.catalogue().find((t) => t.name === step.tool);
    const rendered = toolInputOf(called, step.input, renderDeep(step.input, p.values));
    const input = SENDING_TOOLS.has(step.tool) && p.pinned.type && rendered !== null && typeof rendered === 'object' ? { ...rendered, purpose: p.pinned.type } : rendered;
    const visitorKeys = step.tool === 'contacts.update' ? visitorKeysInInput(step.input, input, p.untrusted) : [];
    return {
      calls: [{ tool: step.tool, input, key: `${step.id}.0`, visitorKeys, kept: (answer) => (called === undefined ? answer : withoutSecretsOf(called, answer)) }],
      removes: called?.permission?.action === 'delete' ? 1 : 0,
      done: async ([output]) => plainOf(step.next)('done', null, { input, output: await wholeLinks(p.context, step.tool, output) }),
    };
  },
  send: (p, step) => sendPlan(p, step),
  task: (p, step) => actionPlan(p, step),
  'manual-action': (p, step) => actionPlan(p, step),
  assign: (p, step) => actionPlan(p, step),
  opportunity: (p, step) => (step.action === 'remove' ? removeOpportunities(p, step) : actionPlan(p, step)),
  'book-appointment': (p, step) => actionPlan(p, step),
  'appointment-status': (p, step) => actionPlan(p, step),
  invoice: (p, step) => actionPlan(p, step),
  update: async (p, step) => {
    const hiddenFrom = await hiddenCopy(p.context, p.row, step.changes);
    if (hiddenFrom !== null) {
      return { skip: `The publisher's Role does not allow seeing the hidden field "${hiddenFrom.from}", so this step cannot copy it into "${hiddenFrom.field}". Someone whose Role sees it must publish the workflow again.` };
    }
    const set: Record<string, unknown> = {};
    const visitorKeys = new Set<string>();
    for (const change of step.changes) {
      const value = change.op === 'clear' ? null : change.op === 'copy' && change.from ? (p.values(`record.${change.from}`) ?? null) : renderDeep(change.value, p.values);
      const key = CONTACT_FIELDS.has(change.field) ? change.field : `fields.${change.field}`;
      const derived = change.op === 'copy' ? p.untrusted(`record.${change.from}`) : change.op !== 'clear' && mergeFields(change.value).some(p.untrusted);
      if (derived) visitorKeys.add(key);
      else visitorKeys.delete(key);
      set[change.field] = TEXT_FIELDS.has(change.field) && (typeof value === 'number' || typeof value === 'boolean') ? String(value) : value;
    }
    const targets = await targetsOf(p.context, p.row, step.target);
    if (targets.length === 0) return { skip: 'There is no linked Record to update.' };
    const calls: StepCall[] = [];
    const add = (tool: string, input: Record<string, unknown>) => calls.push({ tool, input, key: calls.length === 0 ? step.id : `${step.id}.${calls.length + 1}`, ...(tool === 'contacts.update' ? { visitorKeys: [...visitorKeys] } : {}) });
    for (const target of targets) {
      if (target.kind !== 'contact') {
        add('records.update', { kind: target.kind, id: target.id, fields: set });
        continue;
      }
      const input: Record<string, unknown> = { id: target.id };
      const fields: Record<string, unknown> = {};
      const dnd: { channels: string[] | 'all'; on: boolean }[] = [];
      for (const [field, value] of Object.entries(set)) {
        if (field === 'dnd' || field === 'dnd.all') dnd.push({ channels: 'all', on: value === true || value === 'true' });
        else if (field.startsWith('dnd.')) dnd.push({ channels: [field.slice('dnd.'.length)], on: value === true || value === 'true' });
        else if (CONTACT_FIELDS.has(field)) input[field] = value;
        else fields[field] = value;
      }
      if (Object.keys(fields).length) input['fields'] = fields;
      if (Object.keys(input).length > 1) add('contacts.update', input);
      for (const d of dnd) add('contacts.dnd.set', { id: target.id, ...d });
    }
    const done = (answers: unknown[]): Done => ({ ...plainOf(step.next)('done'), input: calls.length === 1 ? calls[0]?.input : calls.map((c) => ({ tool: c.tool, input: c.input })), output: oneOrAll(answers) });
    return { calls, done };
  },
  delete: async (p, step) => {
    const { context, row } = p;
    const targets = await targetsOf(context, row, step.target);
    if (targets.length === 0) return { skip: 'There is no linked Record to delete.' };
    const found = await findRecords(dbOf(context), { subAccountId: row.sub_account_id, accountId: row.account_id }, targets.map((t) => t.id));
    const live = targets.filter((t) => found.get(t.id)?.deletedAt === null);
    if (live.length === 0) return { skip: 'The Record is already in the trash.' };
    const calls = live.map((target, n) => (target.kind === 'contact' ? { tool: 'contacts.delete', input: { id: target.id }, key: nth(step, n) } : { tool: 'records.delete', input: { kind: target.kind, id: target.id }, key: nth(step, n) }));
    const done = async (answers: unknown[]): Promise<Done> => {
      const others = await enrollmentsHere(dbOf(context), "e.account_id = $1 AND e.record_id = ANY ($2::uuid[]) AND e.id <> $3 AND e.status = 'active' AND NOT e.test", [row.account_id, live.map((t) => t.id), row.id], { live: false });
      await endEnrollments(context, others, 'record deleted');
      return { ...plainOf(step.next)('done'), input: live, output: oneOrAll(answers) };
    };
    return { calls, removes: live.length, done };
  },
  conversation: async (p, step) => {
    const contactId = await stepContact(p.context, p.row);
    if (contactId === null) return { skip: "A conversation step changes a Contact's conversations, and this run has none." };
    const listed = dataOf(await p.context.tools.call('conversations.list', { filter: { contactId }, limit: MOST_CONVERSATIONS })) as { conversations: { id: string }[] };
    const ids = listed.conversations.map((c) => c.id);
    if (ids.length === 0) return { calls: [], done: () => plainOf(step.next)('done', 'The Contact has no conversation yet, so none was changed.') };
    if (step.action === 'mark-read' || step.action === 'mark-unread') return { calls: [{ tool: `conversations.${step.action}`, input: { ids }, key: step.id }] };
    const change = step.action === 'close' ? { status: 'closed' } : step.action === 'reopen' ? { status: 'open' } : { starred: step.action === 'star' };
    const done = (answers: unknown[]): Done => plainOf(step.next)('done', null, { input: { ids, ...change }, output: oneOrAll(answers) });
    return { calls: ids.map((id, n) => ({ tool: 'conversations.update', input: { id, ...change }, key: nth(step, n) })), done };
  },
  'log-call': async (p, step) => {
    const contactId = await stepContact(p.context, p.row);
    if (contactId === null) return { skip: 'A call is logged on a Contact, and this run has none.' };
    const filled = (value: string | undefined): string => (value === undefined ? '' : render(value, p.values).trim());
    const said = filled(step.at);
    let at = p.context.now();
    if (said !== '') {
      const read = bookingStart(said);
      if ('problem' in read) {
        const problem = read.problem.endsWith(GIVEN_TIME_FORMS) ? `("${said}") is not a date and time in the workflow's zone (2026-12-01 14:00, or 12/01/2026 2:00 PM) or an instant with its zone (2026-12-01T14:00:00Z)` : read.problem;
        return { skip: `The call's time ${problem}, so the call was not logged.` };
      }
      at = 'start' in read ? Date.parse(read.start) : instantAt(localDate(read.local.date), read.local.time, await windowZone(p));
    }
    const length = typeof step.durationSeconds === 'number' ? step.durationSeconds : Number(filled(step.durationSeconds) || '0');
    if (!Number.isFinite(length) || length < 0) return { skip: "The call's length is not a number of seconds, so the call was not logged." };
    const number = filled(step.number);
    const outcome = filled(step.outcome);
    const note = filled(step.note);
    const input = {
      contactId,
      direction: step.direction,
      ...(number === '' ? {} : { number }),
      at: new Date(at).toISOString(),
      durationSeconds: Math.round(length),
      ...(outcome === '' ? {} : { outcome }),
      ...(note === '' ? {} : { note }),
    };
    return { calls: [{ tool: 'calls.log', input, key: step.id }] };
  },
  'voicemail-drop': (p, step) => ownToolPlan(p, step),
  'review-request': (p, step) => ownToolPlan(p, step),
};

export async function planOf(p: Planning, step: Step): Promise<Plan | null> {
  const planner = PLANS[step.kind] as ((p: Planning, step: Step) => Plan | Promise<Plan>) | undefined;
  return planner === undefined ? null : await planner(p, step);
}

const TRIGGER_BOOKING = 'trigger.bookingId';

const TEXT_FIELDS: ReadonlySet<string> = new Set(['firstName', 'lastName', 'email', 'phone', 'type', 'city', 'companyName', 'timeZone', 'source']);

const MOST_REMOVED = 100;
const MOST_CONVERSATIONS = 50;

function ownToolPlan(p: Planning, step: Step): Plan {
  const { row } = p;
  const tool = STEP_TOOLS[step.kind]?.[0];
  if (!tool) return { skip: `A ${step.kind} step does not run here yet; the Enrollment went on.` };
  const own = Object.fromEntries(Object.entries(step).filter(([key]) => !['id', 'kind', 'name', 'disabled', 'next', 'branches'].includes(key)));
  const offered = {
    ...(renderDeep(own, p.values) as Record<string, unknown>),
    ...(row.record_id === null ? {} : { recordId: row.record_id }),
    ...(row.record_kind === 'contact' && row.record_id !== null ? { contactId: row.record_id } : {}),
    ...(SENDING_KINDS.has(step.kind) ? { purpose: p.pinned.type === '' ? 'marketing' : p.pinned.type } : {}),
  };
  const takes = p.deps.catalogue().find((t) => t.name === tool)?.input.shape;
  const input = takes ? Object.fromEntries(Object.entries(offered).filter(([key]) => Object.hasOwn(takes, key))) : offered;
  const branches = (step as { branches?: { id: string; next?: string | null }[] }).branches;
  const plain = plainOf((step as { next?: string | null }).next);
  const done = ([output]: unknown[]): Done => {
    const unsent = notActed(output);
    if (unsent !== null) {
      if (unsent.wallet && paysWallet(step)) return walletWait(step, unsent.reason, timedNow());
      return { ...plain('skipped', unsent.reason, { input, output }), ...(branches?.length ? { stops: true } : {}) };
    }
    const drop = output as { status?: unknown; awaitingReport?: unknown; messageId?: unknown };
    if (waitsForSend(step) && drop.status === 'queued' && drop.awaitingReport === true && typeof drop.messageId === 'string') {
      return plain('waiting', 'Waiting for the carrier to say whether it left the recording.', { input, output, messageId: drop.messageId, next: step.id, engineBranch: SEND_BRANCH.sending });
    }
    const first = branches?.[0];
    return { ...plain(first ? 'branched' : 'done', null, { input, output }), ...(first ? { branch: first.id, next: first.next ?? null } : {}) };
  };
  return { calls: [{ tool, input, key: `${step.id}.0` }], done };
}

const WALLET_BLOCKS: ReadonlySet<string> = new Set(['wallet-empty', 'daily_cap', 'monthly_cap']);

export function notActed(output: unknown): { reason: string; wallet: boolean } | null {
  if (output === null || typeof output !== 'object' || Array.isArray(output)) return null;
  const o = output as { status?: unknown; statusDetail?: unknown; blockedReason?: unknown };
  if (o.status !== 'blocked' && o.status !== 'failed' && o.status !== 'skipped') return null;
  const reason = typeof o.statusDetail === 'string' && o.statusDetail !== '' ? o.statusDetail : `It was ${o.status}.`;
  return { reason, wallet: o.status === 'blocked' && typeof o.blockedReason === 'string' && WALLET_BLOCKS.has(o.blockedReason) };
}

const PAGE_PATHS: Readonly<Record<string, readonly string[]>> = { 'calendars.links.create': ['url'] };

async function wholeLinks(context: ToolContext, tool: string, output: unknown): Promise<unknown> {
  const fields = PAGE_PATHS[tool];
  if (!fields || output === null || typeof output !== 'object' || Array.isArray(output)) return output;
  const answer = output as Record<string, unknown>;
  const paths = fields.flatMap((field) => {
    const path = answer[field];
    return typeof path === 'string' && path.startsWith('/') && isAppPage(path) ? [[field, path] as const] : [];
  });
  if (paths.length === 0) return output;
  const theme = await context.tools.call('brands.theme.get', {});
  const host = theme.ok ? (theme.data as { appHost?: unknown }).appHost : null;
  if (typeof host !== 'string' || host === '') return output;
  return { ...answer, ...Object.fromEntries(paths.map(([field, path]) => [field, appLink(host, path)])) };
}

export const SENDING_TOOLS: ReadonlySet<string> = new Set(['conversations.send', 'email.send', 'calls.start', 'voicemail-drops.send', 'review-requests.send', 'live-ai-agents.outbound.start']);

export const MESSAGE_SKIPS = new Set(['blocked', 'failed', 'cancelled']);

async function sendPlan(p: Planning, step: Of<'send'>): Promise<Plan> {
  const { context, row, pinned, values, facts } = p;
  const { definition } = pinned;
  const to =
    row.record_kind === 'contact'
      ? { contactId: row.record_id }
      : typeof facts['conversationId'] === 'string'
        ? { conversationId: facts['conversationId'] }
        : typeof facts['contactId'] === 'string'
          ? { contactId: facts['contactId'] }
          : await recordContact(context, row);
  if (to === null) return { skip: 'There is no Contact to send to.' };
  const address = step.address === undefined ? undefined : render(step.address, values, true).trim();
  if (address === '') return { skip: `There is no ${step.channel === 'email' ? 'email address' : 'address'} in ${step.address ?? 'the field'} to send to.` };
  const channelAccountId = step.channelAccountId ?? definition.settings.senders.channelAccountIds[step.channel];
  const pin = step.emailTemplateId === undefined ? undefined : pinned.pins?.find((one) => one.kind === EMAIL_TEMPLATE_PIN && one.id === step.emailTemplateId);
  const email = step.channel === 'email';
  const cc = email ? copiesOf(step.cc, values) : [];
  const bcc = email ? copiesOf(step.bcc, values).filter((a) => !cc.some((c) => c.toLowerCase() === a.toLowerCase())) : [];
  const input: Record<string, unknown> = {
    ...to,
    ...(address === undefined ? {} : { to: address }),
    channel: step.channel,
    ...(step.body !== undefined ? { body: render(step.body, values) } : {}),
    ...(step.subject !== undefined ? { subject: oneLine(render(step.subject, values)) } : {}),
    ...(channelAccountId ? { channelAccountId } : {}),
    ...(step.from ? { from: render(step.from, values) } : step.channel === 'email' && definition.settings.senders.email ? { from: render(definition.settings.senders.email, values) } : {}),
    ...fromNameOf(step, definition, values),
    ...(step.templateId ? { templateId: step.templateId } : {}),
    ...(step.variables ? { variables: Object.fromEntries(Object.entries(step.variables).map(([name, value]) => [name, render(value, values)])) } : {}),
    ...(step.emailTemplateId ? { emailTemplateId: step.emailTemplateId } : {}),
    ...(pin ? { emailTemplateVersion: pin.version } : {}),
    ...(step.mediaFileIds?.length ? { mediaFileIds: step.mediaFileIds } : {}),
    ...(email && cc.length ? { cc } : {}),
    ...(email && bcc.length ? { bcc } : {}),
    ...(email && step.emailTemplateId && step.previewText?.trim() ? { previewText: render(step.previewText, values) } : {}),
    ...(pinned.type ? { purpose: pinned.type } : {}),
  };
  const done = async ([answer]: unknown[]): Promise<Done> => {
    const plain = plainOf(step.next);
    const message = answer as { id?: string; status?: string; statusDetail?: string | null; conversationId?: string };
    const messageId = typeof message.id === 'string' ? message.id : null;
    if (definition.settings.markAsRead && messageId !== null && typeof message.conversationId === 'string' && !(message.status && MESSAGE_SKIPS.has(message.status))) {
      try {
        await act(context, 'conversations.mark-read', { ids: [message.conversationId] }, `${step.id}.read`);
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
      }
    }
    if (message.status && MESSAGE_SKIPS.has(message.status)) return plain('skipped', message.statusDetail ?? `The message was ${message.status}.`, { input, output: message, messageId });
    const notSent = notSentOf(input, message);
    if (waitsForSend(step) && messageId !== null && message.status === 'queued') {
      return plain('waiting', ['Sending: waiting for the provider to take the message.', notSent].filter(Boolean).join(' '), { input, output: message, messageId, next: step.id, engineBranch: SEND_BRANCH.sending });
    }
    return plain('done', notSent, { input, output: message, messageId });
  };
  return { calls: [{ tool: 'conversations.send', input, key: step.id }], done };
}

const oneLine = (value: string): string => value.replace(/\p{Cc}+/gu, ' ');

export function notSentOf(input: unknown, message: unknown): string | null {
  const asked = (input ?? {}) as { channel?: unknown; cc?: unknown; bcc?: unknown };
  if (asked.channel !== 'email' || (asked.cc === undefined && asked.bcc === undefined)) return null;
  const sent = (message ?? {}) as { status?: unknown; notSentTo?: unknown };
  if (MESSAGE_SKIPS.has(String(sent.status)) || !Array.isArray(sent.notSentTo)) return null;
  const words = (sent.notSentTo as unknown[]).flatMap((copy) => {
    const { address, why } = (copy ?? {}) as { address?: unknown; why?: unknown };
    return typeof address === 'string' && typeof why === 'string' ? [`Not sent to ${address} (${why}).`] : [];
  });
  return words.length > 0 ? words.join(' ') : null;
}

function copiesOf(entries: readonly string[] | undefined, values: (name: string) => unknown): string[] {
  const out: string[] = [];
  for (const entry of entries ?? []) {
    for (const part of render(entry, values).split(',')) {
      const address = part.trim();
      if (isEmail(address) && !out.some((kept) => kept.toLowerCase() === address.toLowerCase())) out.push(address);
    }
  }
  return out;
}

function fromNameOf(step: Of<'send'>, definition: Definition, values: (name: string) => unknown): { fromName?: string } {
  const named = step.fromName ?? (step.channel === 'email' ? (definition.settings.senders.fromName ?? undefined) : undefined);
  const name = named === undefined ? '' : oneLine(render(named, values)).trim();
  return name === '' ? {} : { fromName: name };
}

type ActionStep = Of<'task' | 'manual-action' | 'assign' | 'opportunity' | 'book-appointment' | 'appointment-status' | 'invoice'>;

async function actionPlan(p: Planning, step: ActionStep): Promise<Plan> {
  const action = await actionCalls(p, step);
  if ('skip' in action) return action;
  const calls: StepCall[] = action.calls.map((call, n) => ({ ...call, key: nth(step, n) }));
  const [first] = calls;
  const done = (answers: unknown[]): Done => ({
    ...plainOf(step.next)('done', action.note ?? null),
    input: calls.length === 1 && first !== undefined && first.after === undefined ? first.input : calls.map((c) => c.tool),
    output: answers[0] ?? null,
  });
  return { calls, done };
}

async function actionCalls(p: Planning, step: ActionStep): Promise<{ skip: string } | { calls: Omit<StepCall, 'key'>[]; note?: string }> {
  const { context, row, record, values } = p;
  const db = () => dbOf(context);
  const place = { subAccountId: row.sub_account_id, accountId: row.account_id };
  const owner = typeof record['ownerId'] === 'string' ? record['ownerId'] : null;
  const members = async (ids: readonly string[]) => {
    const kept: string[] = [];
    const left: string[] = [];
    for (const id of ids) {
      const user = await userInSubAccount(db(), place, id);
      if (user.ok) kept.push(id);
      else left.push(`${user.name || id} is no longer a User of this Sub-account, so was skipped`);
    }
    return { kept, note: left.length ? `${left.join('; ')}.` : undefined };
  };
  const inTurn = async (ids: readonly string[]) => {
    const { kept, note } = await members(ids);
    if (kept.length === 0) return { userId: null, note };
    const { rows } = await db().query<{ n: string }>(
      `SELECT count(*)::text AS n FROM workflow_enrollments WHERE account_id = $1 AND workflow_id = $2 AND id <> $3 AND log @> jsonb_build_array(jsonb_build_object('stepId', $4::text))`,
      [row.account_id, row.workflow_id, row.id, step.id],
    );
    const turn = Number(rows[0]?.n ?? 0);
    const userId = ids[turn % ids.length];
    return kept.includes(userId ?? '') ? { userId: userId ?? null, note } : { userId: kept[turn % kept.length] ?? null, note };
  };
  const unit = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;
  const idOf = (out: unknown) => {
    const o = out as { id?: unknown };
    return typeof o.id === 'string' ? o.id : '';
  };
  switch (step.kind) {
    case 'task': {
      const chosen = step.assignee === 'owner' ? { userId: owner, note: undefined } : 'userId' in step.assignee ? { userId: step.assignee.userId, note: undefined } : await inTurn(step.assignee.turns);
      if (chosen.userId === null) return { skip: chosen.note ?? 'The Record has no owner to give the Task to.' };
      const { kept, note } = await members([chosen.userId]);
      if (kept.length === 0) return { skip: note ?? 'The Task has no one to go to.' };
      const input = {
        title: render(step.title, values),
        ...(step.description === undefined ? {} : { description: render(step.description, values) }),
        recordIds: [row.record_id],
        assigneeIds: kept,
        ...(step.dueIn === undefined ? {} : { dueAt: new Date(context.now() + step.dueIn.amount * unit[step.dueIn.unit]).toISOString() }),
      };
      return { calls: [{ tool: 'tasks.create', input }], ...(chosen.note === undefined ? {} : { note: chosen.note }) };
    }
    case 'manual-action': {
      const assignee = step.assignee ?? 'owner';
      const chosen = assignee === 'owner' ? { userId: owner, note: undefined } : 'userId' in assignee ? { userId: assignee.userId, note: undefined } : await inTurn(assignee.turns);
      const { kept } = chosen.userId === null ? { kept: [] as string[] } : await members([chosen.userId]);
      const input = {
        contactId: row.record_id,
        kind: step.action,
        ...(step.action === 'sms' && step.message !== undefined ? { message: render(step.message, values) } : {}),
        ...(kept[0] === undefined ? {} : { assigneeId: kept[0] }),
        workflowId: row.workflow_id,
        enrollmentId: row.id,
      };
      return { calls: [{ tool: 'conversations.manual-actions.create', input }], ...(chosen.note === undefined ? {} : { note: chosen.note }) };
    }
    case 'assign': {
      if (step.action === 'clear-owner') return { calls: [{ tool: 'records.owner.set', input: { recordId: row.record_id, ownerId: null } }] };
      if (step.action === 'add-followers' || step.action === 'remove-followers') {
        const { kept, note } = await members(step.userIds ?? []);
        if (kept.length === 0) return { skip: note ?? 'The step names no one.' };
        return { calls: [{ tool: step.action === 'add-followers' ? 'records.followers.add' : 'records.followers.remove', input: { recordId: row.record_id, userIds: kept } }], ...(note === undefined ? {} : { note }) };
      }
      if (step.keepExisting && owner !== null) return { skip: 'The Record already has an owner, and the step keeps it.' };
      const chosen = step.turns ? await inTurn(step.userIds ?? []) : await members((step.userIds ?? []).slice(0, 1)).then((m) => ({ userId: m.kept[0] ?? null, note: m.note }));
      if (chosen.userId === null) return { skip: chosen.note ?? 'The step names no one to own the Record.' };
      return { calls: [{ tool: 'records.owner.set', input: { recordId: row.record_id, ownerId: chosen.userId } }], ...(chosen.note === undefined ? {} : { note: chosen.note }) };
    }
    case 'opportunity': {
      const several = step.allowSeveral || p.pinned.definition.settings.allowMultipleOpportunities;
      const made = opportunityCall(await firstStageOf(context, step, several), row.record_id, record, values, several);
      const status = step.status;
      if (status === undefined || status === 'open') return { calls: [made] };
      return { calls: [made, { tool: 'opportunities.status.set', input: { status }, after: (answers) => ({ id: opportunityIdOf(answers[0]), status }) }] };
    }
    case 'book-appointment': {
      if (row.record_kind !== 'contact' || row.record_id === null) return { skip: 'An appointment is booked for a Contact, and this run has none.' };
      let when: { start: string } | { local: { date: string; time: string } };
      if (step.when === 'given') {
        const said = step.start === undefined ? '' : render(step.start, values).trim();
        const given = bookingStart(said);
        if ('problem' in given) return { skip: `The time to book ${given.problem}, so no appointment was booked.` };
        when = given;
      } else {
        const from = dateOf(context.now() - unit.days, 'UTC');
        const offered = dataOf(await context.tools.call('calendars.slots.list', { calendarId: step.calendarId, from, to: addDays(from, 61) })) as { slots: { start: string }[] };
        const next = offered.slots.find((slot) => Date.parse(slot.start) > context.now());
        if (!next) return { skip: 'The Calendar has no open time in the next 60 days, so no appointment was booked.' };
        when = { start: next.start };
      }
      const book = { tool: 'calendars.bookings.create', input: { calendarId: step.calendarId, contactId: row.record_id, ...when } };
      const status = step.status;
      if (status === undefined || status.toLowerCase() === 'booked') return { calls: [book] };
      if (!(await statusHere(context, status))) return { skip: `"${status}" is no appointment status here any more, so no appointment was booked. Choose another in the step.` };
      return { calls: [book, { tool: 'calendars.bookings.update', input: { status }, after: (answers) => ({ id: idOf(answers[0]), status }) }] };
    }
    case 'appointment-status': {
      let target: { id: string; occurrenceDate?: string };
      if (step.appointment === 'trigger') {
        const named = await triggerBooking(context, row, values(TRIGGER_BOOKING));
        if ('skip' in named) return named;
        const occurrence = values('trigger.occurrenceDate');
        target = { id: named.id, ...(typeof occurrence === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(occurrence) ? { occurrenceDate: occurrence } : {}) };
      } else {
        if (row.record_kind !== 'contact' || row.record_id === null) return { skip: "An appointment's status is set for a Contact, and this run has none." };
        const listed = dataOf(await context.tools.call('calendars.bookings.list', { contactId: row.record_id, filter: 'upcoming', limit: 50, ...(step.calendarId === undefined ? {} : { calendarIds: [step.calendarId] }) })) as { bookings: { id: string; start: string; series: { id: string } | null }[] };
        let next: { id: string; start: number; occurrenceDate?: string } | undefined;
        for (const booking of listed.bookings) {
          let found: { id: string; start: number; occurrenceDate?: string } | undefined;
          if (booking.series === null) found = { id: booking.id, start: Date.parse(booking.start) };
          else {
            const read = dataOf(await context.tools.call('calendars.bookings.get', { id: booking.id })) as { occurrences: { originalDate: string; state: string; start: string | null; end: string | null }[] };
            const live = read.occurrences
              .flatMap((o) => (o.state === 'cancelled' || o.start === null || o.end === null || Date.parse(o.end) <= context.now() ? [] : [{ occurrenceDate: o.originalDate, start: Date.parse(o.start) }]))
              .sort((a, b) => a.start - b.start)[0];
            if (live !== undefined) found = { id: booking.id, ...live };
          }
          if (found !== undefined && (next === undefined || found.start < next.start)) next = found;
        }
        if (next === undefined) return { skip: `The Contact has no upcoming appointment${step.calendarId === undefined ? '' : ' on that Calendar'}.` };
        target = { id: next.id, ...(next.occurrenceDate === undefined ? {} : { occurrenceDate: next.occurrenceDate }) };
      }
      if (step.status.toLowerCase() === 'cancelled') return { calls: [{ tool: 'calendars.bookings.cancel', input: target }] };
      return { calls: [{ tool: 'calendars.bookings.update', input: { ...target, status: step.status } }] };
    }
    case 'invoice': {
      const lines = step.items.map((item) => ({ description: render(item.name, values), quantity: item.quantity, unitAmount: item.unitPrice }));
      const day = (days: number) => new Date(context.now() + days * unit.days).toISOString().slice(0, 10);
      if (step.document === 'estimate') {
        return { calls: [
          { tool: 'payments.estimates.create', input: { contactIds: [row.record_id], lines, expiresOn: day(step.dueInDays ?? 30) } },
          { tool: 'payments.estimates.send', input: { channels: step.channels }, after: (answers) => ({ id: idOf(answers[0]), channels: step.channels }) },
        ] };
      }
      if (step.document !== 'invoice') return { skip: 'A recurring invoice is not sent from a workflow yet.' };
      return { calls: [
        { tool: 'payments.invoices.create', input: { contactId: row.record_id, lines, ...(step.dueInDays === undefined ? {} : { dueOn: day(step.dueInDays) }) } },
        { tool: 'payments.invoices.send', input: { channels: step.channels }, after: (answers) => ({ ids: [idOf(answers[0])], channels: step.channels }) },
      ] };
    }
  }
}

async function statusHere(context: ToolContext, status: string): Promise<boolean> {
  const listed = dataOf(await context.tools.call('calendars.statuses.list', {})) as { statuses: { name: string }[] };
  return listed.statuses.some((s) => s.name.toLowerCase() === status.toLowerCase() && s.name !== 'held' && s.name !== 'cancelled');
}

async function removeOpportunities(p: Planning, step: Of<'opportunity'>): Promise<Plan> {
  const plain = plainOf(step.next);
  const contactId = await stepContact(p.context, p.row);
  if (contactId === null) return { skip: 'An Opportunity is removed for a Contact, and this run has none.' };
  const find = { pipelineId: step.pipelineId, filter: opportunitiesOf(contactId), limit: MOST_REMOVED, count: false };
  const listed = dataOf(await p.context.tools.call('opportunities.list', find)) as { opportunities: { id: string }[] };
  if (listed.opportunities.length === 0) return { calls: [], done: () => plain('done', 'The Contact has no Opportunity in this pipeline, so none was removed.', { input: find }) };
  const calls = listed.opportunities.map((o, n) => ({ tool: 'opportunities.delete', input: { id: o.id }, key: nth(step, n), kept: (answer: unknown) => keptOf(answer as FoundOpportunity) }));
  return { calls, removes: calls.length, done: (answers) => plain('done', null, { input: calls.map((c) => c.input), output: oneOrAll(answers) }) };
}

export interface FoundOpportunity {
  id: string;
  name?: unknown;
  pipelineId?: unknown;
  stageId?: unknown;
  status?: unknown;
}

export function keptOf(found: FoundOpportunity): Record<string, unknown> {
  return { id: found.id, name: found.name ?? null, pipelineId: found.pipelineId ?? null, stageId: found.stageId ?? null, status: found.status ?? null };
}

export function opportunitiesOf(contactId: string, status?: string): Record<string, unknown> {
  const contact = { field: 'contactId', op: 'is', value: contactId };
  return status === undefined ? contact : { all: [contact, { field: 'status', op: 'is', value: status }] };
}

async function hiddenCopy(context: ToolContext, row: PlanRow, changes: readonly { field: string; op: string; from?: string | undefined }[]): Promise<{ field: string; from: string } | null> {
  if (context.visibility.hiddenFields.length === 0) return null;
  const copies = changes.filter((c): c is { field: string; op: string; from: string } => c.op === 'copy' && typeof c.from === 'string');
  if (copies.length === 0) return null;
  const defs = await loadFields(dbOf(context), { accountId: row.account_id, subAccountId: row.sub_account_id }, row.record_kind);
  const hidden = hiddenKeys(defs, context.visibility);
  const found = copies.find((c) => hidden.has(c.from.startsWith('fields.') ? c.from.slice('fields.'.length) : c.from));
  return found ? { field: found.field, from: found.from } : null;
}

export async function targetsOf(context: ToolContext, row: PlanRow, target: unknown): Promise<{ id: string; kind: string }[]> {
  const linked = target !== null && typeof target === 'object' && 'linked' in target ? (target as { linked: { labelId?: string; kind?: string } }).linked : null;
  if (row.record_id === null || row.record_kind === null) return [];
  if (!linked) return [{ id: row.record_id, kind: row.record_kind }];
  const read = await context.tools.call('records.links.list', { recordId: row.record_id });
  const links = dataOf(read) as { links: { labelId: string | null; other: { id: string; kind: string } }[] };
  return links.links
    .filter((l) => (linked.labelId === undefined || l.labelId === linked.labelId) && (linked.kind === undefined || l.other.kind === linked.kind))
    .map((l) => ({ id: l.other.id, kind: l.other.kind }));
}

export async function stepContact(context: ToolContext, row: PlanRow): Promise<string | null> {
  if (row.record_id === null) return null;
  if (row.record_kind === 'contact') return row.record_id;
  return (await recordContact(context, row))?.contactId ?? null;
}

async function recordContact(context: ToolContext, row: PlanRow): Promise<{ contactId: string } | null> {
  if (row.record_kind === null || row.record_id === null || kindSpec(row.record_kind).columns?.['contactId'] === undefined) return null;
  const found = await standardValues(dbOf(context), { subAccountId: row.sub_account_id, accountId: row.account_id }, row.record_kind, [row.record_id], ['contactId']);
  const id = found.get(row.record_id)?.['contactId'];
  return typeof id === 'string' && id !== '' ? { contactId: id } : null;
}

