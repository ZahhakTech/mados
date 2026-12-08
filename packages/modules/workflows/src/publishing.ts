// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, namedIds, rightInWords, type AnyTool, type NamedBy, type RoleAction, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { POST_APPROVAL_TOOL, STEP_RIGHTS, TRIGGER_REFS, factPathOf, toolsOfStep, untrustedField } from './catalogue.ts';
import { aiToolOf } from './program.ts';
import { addsWithoutPause, conditions, mergeFields, references, renderDeep, type Reference } from './definition.ts';
import { Definition, type Problem, type Step } from './schemas.ts';
import type { Scope } from './store.ts';
import { closedToolReason, fieldKeysOf, mayDo, placeOf, type WorkflowsDeps } from './tools/common.ts';
import { GIVEN_TIME_FORMS, bookingStart } from './tools/acting.ts';
import { contactMergeField, findRecords, kindIn, kindSpec, loadFields, mergeKey, unknownMergeFields, unresolvedReferences, type ObjectReference, type ReferenceLookup, type UndoPlace } from '@mados/record-core';
import { own as ownKey } from '@mados/shared';
import { boundingDates, dateOf } from '@mados/shared/local-time';
import { nextScheduled, onceDate, placeZoneOf, workflowZone } from './timed.ts';

const FORM_READER = 'sites.forms.get';

const READERS: Readonly<Record<string, string>> = {
  calendarId: 'calendars.get',
  pipelineId: 'pipelines.get',
  productId: 'payments.products.get',
  formId: FORM_READER,
  surveyId: FORM_READER,
  quizId: FORM_READER,
  labelId: 'records.link-labels.get',
  templateId: 'email-templates.get',
  emailTemplateId: 'email-templates.get',
  mediaFileIds: 'media.files.get',
  smartListId: 'records.smart-lists.get',
  courseId: 'memberships.courses.get',
  offerId: 'memberships.offers.get',
  groupId: 'memberships.communities.get',
};

const CERTIFICATE_TEMPLATES: ReferenceLookup = {
  tool: 'memberships.certificates.templates.list',
  input: () => ({}),
  found: (data, id) => ((data as { templates?: readonly { id: string }[] } | null)?.templates ?? []).some((t) => t.id === id),
};
const AFFILIATE_CAMPAIGN: ReferenceLookup = { tool: 'affiliate-programs.get' };
const BADGES: ReferenceLookup = {
  tool: 'memberships.badges.list',
  input: () => ({}),
  found: (data, id) => ((data as { badges?: readonly { id: string }[] } | null)?.badges ?? []).some((b) => b.id === id),
};

const PIPELINE_STAGE: ReferenceLookup = {
  tool: 'pipelines.list',
  input: () => ({}),
  found: (data, id) => ((data as { pipelines?: readonly { stages?: readonly { id: string }[] }[] } | null)?.pipelines ?? []).some((p) => (p.stages ?? []).some((s) => s.id === id)),
};

const PRIVATE_CHANNEL: ReferenceLookup = {
  tool: 'memberships.communities.list',
  input: () => ({}),
  found: (data, id) =>
    ((data as { communities?: readonly { channels?: readonly { id: string; kind?: string }[] }[] } | null)?.communities ?? []).some((g) => (g.channels ?? []).some((c) => c.id === id && c.kind === 'private')),
};

const LIVE_AGENT: ReferenceLookup = { tool: 'live-ai-agents.get' };

const COURSE_PART = (part: 'module' | 'lesson'): ReferenceLookup => ({
  tool: 'memberships.courses.list',
  input: () => ({}),
  found: (data, id) =>
    ((data as { courses?: readonly { modules?: readonly { id: string; lessons?: readonly { id: string }[] }[] }[] } | null)?.courses ?? []).some((c) =>
      (c.modules ?? []).some((m) => (part === 'module' ? m.id === id : (m.lessons ?? []).some((l) => l.id === id))),
    ),
});

const COURSE_PART_TRIGGERS: Readonly<Record<string, 'module' | 'lesson'>> = { 'module.started': 'module', 'module.completed': 'module', 'lesson.started': 'lesson' };

export async function courseModuleProblems(context: ToolContext, scope: Scope, definition: Pick<Definition, 'triggers'>): Promise<Problem[]> {
  const named = definition.triggers.flatMap((trigger) => {
    const part = ownKey(COURSE_PART_TRIGGERS, trigger.kind);
    if (part === undefined) return [];
    const courseId = trigger.options['courseId'];
    const partId = trigger.options[part === 'module' ? 'moduleId' : 'lessonId'];
    return typeof courseId === 'string' && typeof partId === 'string' && courseId !== '' && partId !== '' ? [{ trigger, part, courseId, partId }] : [];
  });
  if (named.length === 0) return [];
  const read = await context.tools.call('memberships.courses.list', {});
  if (!read.ok) return [];
  type Named = { id: string; name: string };
  const courses = (read.data as { courses?: readonly (Named & { modules?: readonly (Named & { lessons?: readonly Named[] })[] })[] } | null)?.courses ?? [];
  const partsOf = (course: (typeof courses)[number], part: 'module' | 'lesson'): readonly Named[] => (part === 'module' ? (course.modules ?? []) : (course.modules ?? []).flatMap((m) => m.lessons ?? []));
  let sees: Promise<boolean> | undefined;
  const out: Problem[] = [];
  for (const { trigger, part, courseId, partId } of named) {
    const course = courses.find((c) => c.id === courseId);
    const holder = courses.find((c) => partsOf(c, part).some((p) => p.id === partId));
    const found = holder === undefined ? undefined : partsOf(holder, part).find((p) => p.id === partId);
    if (!course || !holder || !found || holder.id === course.id) continue;
    sees ??= mayDo(context, scope, 'memberships', 'view');
    out.push({
      stepId: null,
      triggerId: trigger.id,
      path: `definition.triggers.${trigger.id}.options.${part === 'module' ? 'moduleId' : 'lessonId'}`,
      message: (await sees)
        ? `The ${part} ${found.name} is in the course ${holder.name}, not in ${course.name}, the course this trigger names, so it can never start; choose a ${part} of ${course.name}.`
        : `The ${part} this trigger names is in another course, not in the course it names, so it can never start; choose a ${part} of the course it names.`,
    });
  }
  return out;
}

const TRIGGER_READERS: Readonly<Record<string, Readonly<Record<string, ReferenceLookup>>>> = {
  'certificate.issued': { templateId: CERTIFICATE_TEMPLATES },
  'badge.awarded': { badgeId: BADGES },
  'affiliate.sale': { programId: AFFILIATE_CAMPAIGN },
  'affiliate.referral': { programId: AFFILIATE_CAMPAIGN },
  'affiliate.enrolled': { programId: AFFILIATE_CAMPAIGN },
  'review.received': { sourceId: { tool: 'review-sources.get' } },
  'trigger-link.clicked': { linkId: { tool: 'links.get' } },
  'channel.access-granted': { channelId: PRIVATE_CHANNEL },
  'channel.access-revoked': { channelId: PRIVATE_CHANNEL },
  'opportunity.stage-entered': { stageId: PIPELINE_STAGE },
  'opportunity.stale': { stageId: PIPELINE_STAGE },
  'call.ended': { agentId: LIVE_AGENT },
  'ai-agent.handed-off': { agentId: LIVE_AGENT },
  'ai-agent.followed-up': { agentId: LIVE_AGENT },
  'phone-menu.reached': {
    ivrId: {
      tool: 'ivr.list',
      input: () => ({ limit: 100 }),
      found: (data, id) => ((data as { menus?: readonly { id: string }[] } | null)?.menus ?? []).some((m) => m.id === id),
      next: (data) => {
        const cursor = (data as { cursor?: unknown } | null)?.cursor;
        return typeof cursor === 'string' ? { limit: 100, cursor } : null;
      },
    },
  },
  'module.started': { moduleId: COURSE_PART('module') },
  'module.completed': { moduleId: COURSE_PART('module') },
  'lesson.started': { lessonId: COURSE_PART('lesson') },
};

const STEP_READERS: Readonly<Record<string, Readonly<Record<string, ReferenceLookup>>>> = {
  'review-request': {
    sourceId: { tool: 'review-sources.get', found: (data) => (data as { status?: string } | null)?.status === 'connected' },
    collectorId: { tool: 'testimonials.collectors.get', found: (data) => (data as { status?: string } | null)?.status === 'published' },
  },
  affiliate: { campaignId: AFFILIATE_CAMPAIGN, affiliateId: { tool: 'affiliates.get' } },
  badge: { badgeId: BADGES },
  'channel-access': { channelId: PRIVATE_CHANNEL },
  tool: { keepId: { tool: 'contacts.get' }, mergeId: { tool: 'contacts.get' } },
  'voicemail-drop': {
    recordingId: {
      tool: 'voicemail-drops.recordings.list',
      input: () => ({ limit: 100 }),
      found: (data, id) => ((data as { recordings?: readonly { id: string }[] } | null)?.recordings ?? []).some((r) => r.id === id),
      next: (data) => {
        const cursor = (data as { cursor?: unknown } | null)?.cursor;
        return typeof cursor === 'string' ? { limit: 100, cursor } : null;
      },
    },
  },
};

export const TRIGGER_OPTION_READS: readonly string[] = [
  ...new Set([...Object.values(TRIGGER_READERS), ...Object.values(STEP_READERS)].flatMap((options) => Object.values(options).flatMap((l) => ('tool' in l ? [l.tool] : [])))),
];

const exists = async (db: ClientBase, sql: string, values: unknown[]) => (await db.query(sql, values)).rows.length > 0;

const OWN: Readonly<Partial<Record<Reference['kind'], ReferenceLookup>>> = {
  workflow: {
    find: (db: ClientBase, place: UndoPlace, id: string) =>
      exists(db, 'SELECT 1 FROM workflows WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND id = $3 AND deleted_at IS NULL', [place.accountId, place.subAccountId, id]),
  },
  credential: {
    find: (db: ClientBase, place: UndoPlace, id: string) =>
      exists(db, 'SELECT 1 FROM workflow_credentials WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND id = $3 AND deleted_at IS NULL', [place.accountId, place.subAccountId, id]),
  },
  user: { staff: true },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function lookupOf(reference: Pick<Reference, 'kind' | 'triggerId' | 'stepId' | 'path'>, definition: Pick<Definition, 'triggers' | 'steps'>): ReferenceLookup | null {
  const own = OWN[reference.kind];
  if (own) return own;
  const field = [...reference.path].reverse().find((part): part is string => typeof part === 'string');
  const kind = reference.triggerId === null ? undefined : definition.triggers.find((t) => t.id === reference.triggerId)?.kind;
  const byKind = kind === undefined || field === undefined ? undefined : ownKey(ownKey(TRIGGER_READERS, kind), field);
  if (byKind !== undefined) return byKind;
  const stepKind = reference.stepId === null ? undefined : definition.steps.find((s) => s.id === reference.stepId)?.kind;
  const byStep = stepKind === undefined || field === undefined ? undefined : ownKey(ownKey(STEP_READERS, stepKind), field);
  if (byStep !== undefined) return byStep;
  if (field === 'templateId' && reference.triggerId === null) return null;
  if (field === 'channelAccountId') return reference.kind === 'channel-account' ? null : { tool: AD_ACCOUNT_READER };
  const tool = field === undefined ? undefined : ownKey(READERS, field);
  return tool === undefined ? null : { tool };
}

const AD_ACCOUNT_READER = 'ad-accounts.get';
const CHANNEL_ACCOUNT_READER = 'channel-accounts.get';

const NOT_CONNECTED: Readonly<Record<string, string>> = {
  disconnected: 'is disconnected',
  'needs-reconnect': 'needs reconnecting',
  revoked: 'had its access revoked by the provider',
};

export async function disconnectedProblems(context: ToolContext, definition: Definition): Promise<Problem[]> {
  const out: Problem[] = [];
  const read = new Map<string, { name: string; status: string } | null>();
  for (const ref of references(definition)) {
    if (ref.triggerId === null || !UUID.test(ref.value)) continue;
    const lookup = lookupOf(ref, definition);
    const tool = ref.kind === 'channel-account' ? CHANNEL_ACCOUNT_READER : lookup !== null && 'tool' in lookup ? lookup.tool : null;
    if (tool !== CHANNEL_ACCOUNT_READER && tool !== AD_ACCOUNT_READER) continue;
    const key = `${tool}\u0000${ref.value}`;
    let account = read.get(key);
    if (account === undefined) {
      const found = await context.tools.call(tool, { id: ref.value });
      const data = found.ok ? (found.data as { name?: unknown; status?: unknown }) : null;
      account = data && typeof data.name === 'string' && typeof data.status === 'string' ? { name: data.name, status: data.status } : null;
      read.set(key, account);
    }
    const state = account === null ? undefined : ownKey(NOT_CONNECTED, account.status);
    if (account === null || state === undefined) continue;
    out.push({
      stepId: null,
      triggerId: ref.triggerId,
      path: referencePath(ref),
      message: `${account.name} ${state}, so this trigger can start nothing; reconnect ${account.name}, then publish again.`,
    });
  }
  return out;
}

export interface Pin {
  kind: string;
  id: string;
  version: number;
}

export async function pinsOf(context: ToolContext, definition: Definition): Promise<Pin[]> {
  const pins: Pin[] = [];
  for (const step of definition.steps) {
    if (step.disabled || step.kind !== 'send' || step.emailTemplateId === undefined || pins.some((p) => p.id === step.emailTemplateId)) continue;
    const read = await context.tools.call('email-templates.get', { id: step.emailTemplateId });
    const version = read.ok ? (read.data as { version?: unknown }).version : undefined;
    if (typeof version === 'number') pins.push({ kind: EMAIL_TEMPLATE_PIN, id: step.emailTemplateId, version });
  }
  return pins;
}

export const EMAIL_TEMPLATE_PIN = 'email-template';

export function referencePath(reference: Pick<Reference, 'stepId' | 'triggerId' | 'path'>): string {
  const holder = reference.stepId !== null ? `definition.steps.${reference.stepId}` : `definition.triggers.${reference.triggerId ?? ''}`;
  return [holder, ...reference.path.map(String)].join('.');
}

export async function unresolvedProblems(context: ToolContext, definition: Definition): Promise<Problem[]> {
  const live = new Set(definition.steps.filter((s) => !s.disabled).map((s) => s.id));
  const refs: (ObjectReference & { ref: Reference })[] = [];
  for (const ref of references(definition)) {
    if (ref.stepId !== null && !live.has(ref.stepId)) continue;
    if (mergeFields(ref.value).length > 0) continue;
    const lookup = lookupOf(ref, definition);
    if (!lookup) continue;
    if (!UUID.test(ref.value) && !('tool' in lookup)) {
      refs.push({ path: referencePath(ref), id: ref.value, label: ref.label, lookup: { find: () => Promise.resolve(false) }, ref });
      continue;
    }
    refs.push({ path: referencePath(ref), id: ref.value, label: ref.label, lookup, ref });
  }
  return (await unresolvedReferences(context, refs)).map(({ reference, message }) => ({ stepId: reference.ref.stepId, triggerId: reference.ref.triggerId, path: reference.path, message }));
}

export async function savedInputProblems(context: ToolContext, deps: WorkflowsDeps, definition: Definition, prefix: string): Promise<{ path: string; message: string }[]> {
  const out: { path: string; message: string }[] = [];
  for (const [i, step] of definition.steps.entries()) {
    if (step.disabled) continue;
    const saved = step.kind === 'tool' ? { tool: step.tool, input: step.input, at: 'input' } : step.kind === 'ai' && step.task === 'agent' && step.agent ? { tool: aiToolOf(step), input: step.agent, at: 'agent' } : null;
    if (saved === null) continue;
    const checker = deps.catalogue().find((t) => t.name === saved.tool)?.checkedBy;
    if (checker === undefined) continue;
    const read = await context.tools.call(checker, saved.input);
    if (!read.ok) continue;
    for (const problem of (read.data as { problems?: { path: string; message: string }[] }).problems ?? []) {
      out.push({ path: `${prefix}.steps.${i}.${saved.at}.${problem.path}`, message: problem.message });
    }
  }
  return out;
}

export async function channelPairProblems(context: ToolContext, definition: Definition, prefix: string): Promise<{ path: string; message: string }[]> {
  const pairs: { path: string; channel: string; id: string }[] = [];
  definition.triggers.forEach((trigger, i) => {
    const channel = trigger.options['channel'];
    const id = trigger.options['channelAccountId'];
    if (typeof channel === 'string' && typeof id === 'string') pairs.push({ path: `${prefix}.triggers.${i}.options.channelAccountId`, channel, id });
  });
  definition.steps.forEach((step, i) => {
    const fields = step as unknown as Record<string, unknown>;
    const channel = fields['channel'];
    const id = fields['channelAccountId'];
    if (typeof channel === 'string' && typeof id === 'string') pairs.push({ path: `${prefix}.steps.${i}.channelAccountId`, channel, id });
  });
  const out: { path: string; message: string }[] = [];
  for (const pair of pairs) {
    if (!UUID.test(pair.id) || mergeFields(pair.id).length > 0) continue;
    const read = await context.tools.call('channel-accounts.get', { id: pair.id });
    if (!read.ok) continue;
    const account = read.data as { channel: string; name: string };
    const same = account.channel === pair.channel || (pair.channel === 'mms' && account.channel === 'sms');
    if (!same) out.push({ path: pair.path, message: `${account.name} is a ${account.channel} Channel account, not ${pair.channel}; choose a ${pair.channel} account or the ${account.channel} Channel.` });
  }
  return out;
}

export async function unknownSenders(context: ToolContext, definition: Definition, prefix: string): Promise<(Problem & { path: string })[]> {
  const named: { path: string; id: string; stepId: string | null; triggerId: string | null }[] = [];
  definition.triggers.forEach((trigger, i) => {
    const id = trigger.options['channelAccountId'];
    const other = (TRIGGER_REFS[trigger.kind] ?? []).some((ref) => ref.option === 'channelAccountId' && ref.binding !== 'channel-account');
    if (typeof id === 'string' && !other) named.push({ path: `${prefix}.triggers.${i}.options.channelAccountId`, id, stepId: null, triggerId: trigger.id });
  });
  definition.steps.forEach((step, i) => {
    const id = (step as unknown as Record<string, unknown>)['channelAccountId'];
    if (typeof id === 'string' && !step.disabled) named.push({ path: `${prefix}.steps.${i}.channelAccountId`, id, stepId: step.id, triggerId: null });
  });
  for (const [channel, id] of Object.entries(definition.settings.senders.channelAccountIds)) named.push({ path: `${prefix}.settings.senders.channelAccountIds.${channel}`, id, stepId: null, triggerId: null });
  const out: (Problem & { path: string })[] = [];
  const read = new Map<string, boolean>();
  for (const one of named) {
    if (mergeFields(one.id).length > 0) continue;
    let missing = read.get(one.id);
    if (missing === undefined) {
      const found = UUID.test(one.id) ? await context.tools.call('channel-accounts.get', { id: one.id }) : null;
      missing = found === null || (!found.ok && found.error.code === 'not_found');
      read.set(one.id, missing);
    }
    if (missing) out.push({ path: one.path, stepId: one.stepId, triggerId: one.triggerId, message: `The Channel account named at ${one.path} is not in this Sub-account, or was deleted; choose another.` });
  }
  return out;
}

async function loopsThroughOthers(db: ClientBase, scope: Scope, workflowId: string, definition: Definition): Promise<Problem[]> {
  const adds = new Map<string, string[]>();
  const addsOf = async (id: string): Promise<string[]> => {
    const known = adds.get(id);
    if (known) return known;
    const { rows } = await db.query<{ definition: unknown }>(
      `SELECT v.definition FROM workflows w JOIN workflow_versions v ON v.account_id = w.account_id AND v.workflow_id = w.id AND v.number = w.live_version
        WHERE w.account_id = $1 AND w.sub_account_id IS NOT DISTINCT FROM $2 AND w.id = $3 AND w.deleted_at IS NULL AND w.status IN ('published', 'paused')`,
      [scope.accountId, scope.subAccountId, id],
    );
    const found = rows[0] ? addsWithoutPause(Definition.parse(rows[0].definition)).map((a) => a.workflowId) : [];
    adds.set(id, found);
    return found;
  };
  const out: Problem[] = [];
  for (const add of addsWithoutPause(definition)) {
    if (add.workflowId === workflowId || !UUID.test(add.workflowId)) continue;
    const seen = new Set<string>();
    const queue = [add.workflowId];
    let loops = false;
    while (queue.length && !loops) {
      const id = queue.shift() as string;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const next of await addsOf(id)) {
        if (next === workflowId) loops = true;
        else if (UUID.test(next)) queue.push(next);
      }
    }
    if (loops) {
      out.push({
        stepId: add.stepId,
        triggerId: null,
        path: `definition.steps.${add.stepId}`,
        message: 'This step adds Records to a workflow that adds them back to this one with no wait between, so they would loop without pause; put a wait before this step.',
      });
    }
  }
  return out;
}

const FORM_OPTIONS = ['formId', 'surveyId', 'quizId'] as const;

async function missingQuestions(context: ToolContext, options: Record<string, unknown>, questions: ReadonlySet<string>): Promise<string[]> {
  if (questions.size === 0) return [];
  const formId = FORM_OPTIONS.map((o) => options[o]).find((v): v is string => typeof v === 'string' && UUID.test(v));
  if (formId === undefined) return [];
  const read = await context.tools.call(FORM_READER, { id: formId });
  if (!read.ok) return [];
  const form = read.data as { name?: unknown; fields?: { key?: unknown }[] };
  const keys = new Set((form.fields ?? []).map((f) => f.key));
  const name = typeof form.name === 'string' ? form.name : 'the form';
  return [...questions].filter((q) => !keys.has(q)).map((q) => `The question ${q} is no longer on ${name}; choose another question for this trigger's filter.`);
}

export async function lookedUpProblems(context: ToolContext, deps: WorkflowsDeps, scope: Scope, workflowId: string, definition: Definition): Promise<Problem[]> {
  const db = context.db as ClientBase;
  const out: Problem[] = [
    ...(await unresolvedProblems(context, definition)),
    ...(await disconnectedProblems(context, definition)),
    ...(await courseModuleProblems(context, scope, definition)),
    ...(await loopsThroughOthers(db, scope, workflowId, definition)),
    ...(await toolInputReferences(context, deps, definition)),
    ...(await kindProblems(db, scope, definition)),
    ...(scope.subAccountId === null ? [] : (await unknownSenders(context, definition, 'definition')).map(({ stepId, triggerId, path, message }) => ({ stepId, triggerId, path, message }))),
  ];
  const keys = await fieldKeysOf(db, scope);
  for (const trigger of definition.triggers) {
    const at = `definition.triggers.${trigger.id}`;
    const kind = trigger.options['kind'];
    const keysHere = typeof kind === 'string' && kind !== 'contact' ? await fieldKeysOf(db, scope, kind) : keys;
    const named = new Set<string>();
    if (trigger.kind === 'record.field-changed' || trigger.kind === 'record.date') {
      const field = trigger.options['field'];
      if (typeof field === 'string') named.add(field);
    }
    const questions = new Set<string>();
    for (const condition of conditions(trigger.filter)) {
      const fact = factPathOf(trigger.kind, condition.field);
      if (fact === null) named.add(condition.field.replace(/^fields\./, ''));
      else if (fact.startsWith('answers.')) questions.add(fact.slice('answers.'.length).split('.')[0] ?? '');
    }
    if (keysHere) for (const field of named) if (!keysHere.has(field)) out.push({ stepId: null, triggerId: trigger.id, path: at, message: `The field ${field} no longer exists; choose another field for this trigger.` });
    for (const problem of await missingQuestions(context, trigger.options, questions)) out.push({ stepId: null, triggerId: trigger.id, path: `${at}.filter`, message: problem });
  }
  for (const step of definition.steps) {
    if (step.disabled) continue;
    if (step.kind === 'copy-contact') {
      const target = step.toSubAccountId;
      const reachable = scope.subAccountId === null && await context.reaches?.(target);
      const mayCreate = reachable && (await context.checkFor?.({ tool: 'contacts.create', subAccountId: target }))?.outcome === 'allow';
      if (!mayCreate) out.push({ stepId: step.id, triggerId: null, path: `definition.steps.${step.id}.toSubAccountId`, message: scope.subAccountId === null ? 'Choose a business in which you can create Contacts.' : 'Copy Contact is available only in an Account workflow.' });
    }
    if (step.kind === 'if-else') {
      for (const branch of step.branches) {
        for (const condition of conditions(branch.condition)) {
          if (/^(trigger|steps)\./.test(condition.field)) continue;
          const field = condition.field.replace(/^fields\./, '');
          if (keys && !keys.has(field)) out.push({ stepId: step.id, triggerId: null, path: `definition.steps.${step.id}.branches`, message: `The field ${field} no longer exists; the branch cannot test it.` });
        }
      }
    }
    if (step.kind === 'wait' && step.conditions !== undefined) {
      for (const condition of conditions(step.conditions.filter)) {
        if (/^(trigger|steps)\./.test(condition.field)) continue;
        const field = condition.field.replace(/^fields\./, '');
        if (keys && !keys.has(field)) out.push({ stepId: step.id, triggerId: null, path: `definition.steps.${step.id}.conditions`, message: `The field ${field} no longer exists; the wait cannot test it.` });
      }
    }
    if (step.kind === 'goal' && step.condition.tag !== undefined && scope.subAccountId !== null) {
      const { rows: tags } = await db.query<{ live: boolean }>(
        'SELECT bool_or(deleted_at IS NULL) AS live FROM tags WHERE sub_account_id = $1 AND account_id = $2 AND lower(name) = lower($3)',
        [scope.subAccountId, scope.accountId, step.condition.tag],
      );
      if (tags[0]?.live === false) out.push({ stepId: step.id, triggerId: null, path: `definition.steps.${step.id}.condition.tag`, message: `The tag ${step.condition.tag} this goal waits for was deleted; choose another tag.` });
    }
    if (step.kind === 'phone-menu') {
      const numberIds = definition.triggers.flatMap((t) => (t.kind === 'phone-menu.option' && typeof t.options['channelAccountId'] === 'string' ? [t.options['channelAccountId']] : []));
      const read = numberIds.length === 0 ? null : await context.tools.call('ivr.options.check', { numberIds, option: step.transferTo.option });
      if (read?.ok) {
        for (const problem of (read.data as { problems?: { message: string }[] }).problems ?? []) out.push({ stepId: step.id, triggerId: null, path: `definition.steps.${step.id}.transferTo.option`, message: problem.message });
      }
    }
    if (step.kind !== 'tool') continue;
    const at = `definition.steps.${step.id}`;
    const closed = closedToolReason(deps.catalogue)(step.tool);
    if (closed) {
      out.push({ stepId: step.id, triggerId: null, path: `${at}.tool`, message: closed });
      continue;
    }
    const tool = deps.catalogue().find((t) => t.name === step.tool);
    if (!tool) continue;
    for (const entry of (await toolInputProblems(db, scope, step.id, tool, step.input))) out.push(entry);
  }
  return out;
}

function lookupOfNamed(names: NamedBy): ReferenceLookup {
  if ('staff' in names) return { staff: true };
  if ('read' in names) return { tool: names.read };
  return {
    find: async (db: ClientBase, place: UndoPlace, id: string) => {
      if (place.subAccountId === null) return true;
      if (!UUID.test(id)) return false;
      const record = (await findRecords(db, { accountId: place.accountId, subAccountId: place.subAccountId }, [id])).get(id);
      return record !== undefined && record.deletedAt === null;
    },
  };
}

const NAMED_LABEL = (names: NamedBy, field: string): string => ('staff' in names ? 'a User' : 'record' in names ? 'a Record' : `the ${field}`);

async function toolInputReferences(context: ToolContext, deps: WorkflowsDeps, definition: Definition): Promise<Problem[]> {
  const refs: (ObjectReference & { stepId: string })[] = [];
  const namedAlready = new Set(references(definition).map((r) => referencePath(r)));
  for (const step of definition.steps) {
    if (step.disabled || step.kind !== 'tool') continue;
    const tool = deps.catalogue().find((t) => t.name === step.tool);
    if (!tool) continue;
    for (const named of namedIds(tool.input, step.input)) {
      if (mergeFields(named.id).length > 0) continue;
      if (namedAlready.has(`definition.steps.${step.id}.input.${named.path.join('.')}`)) continue;
      const field = [...named.path].reverse().find((part): part is string => typeof part === 'string') ?? 'id';
      refs.push({ path: `definition.steps.${step.id}.input.${named.path.join('.')}`, id: named.id, label: NAMED_LABEL(named.names, field), lookup: lookupOfNamed(named.names), stepId: step.id });
    }
  }
  if (refs.length === 0) return [];
  return (await unresolvedReferences(context, refs)).map(({ reference, message }) => ({ stepId: reference.stepId, triggerId: null, path: reference.path, message }));
}

async function kindProblems(db: ClientBase, scope: Scope, definition: Definition): Promise<Problem[]> {
  if (scope.subAccountId === null) return [];
  const out: Problem[] = [];
  for (const step of definition.steps) {
    if (step.disabled) continue;
    const s = step as unknown as Record<string, unknown>;
    const named: [string, unknown][] = [];
    if (step.kind === 'find-create') named.push([`definition.steps.${step.id}.recordKind`, step.recordKind]);
    for (const field of ['target', 'to'] as const) {
      const at = s[field];
      if (at !== null && typeof at === 'object' && 'linked' in at) named.push([`definition.steps.${step.id}.${field}.linked.kind`, (at as { linked?: { kind?: unknown } }).linked?.kind]);
    }
    for (const [path, kind] of named) {
      if (typeof kind !== 'string' || kind === '') continue;
      if ((await kindIn(db, placeOf(scope), kind)) === null) out.push({ stepId: step.id, triggerId: null, path, message: `The Record kind ${kind} named at ${path} is not in this Sub-account, or was deleted; choose another.` });
    }
  }
  return out;
}

async function toolInputProblems(db: ClientBase, scope: Scope, stepId: string, tool: AnyTool, input: Record<string, unknown>): Promise<Problem[]> {
  const fields = scope.subAccountId === null ? [] : await loadFields(db, placeOf(scope), 'contact');
  const types = new Map<string, string>(fields.map((f) => [f.key, f.type]));
  const typesByName = new Map<string, string>(fields.map((f) => [mergeKey(f.key), f.type]));
  const unknownKeys = new Set<string>();
  for (const [key, value] of Object.entries(input)) {
    if (mergeFields(value).some((name) => !name.startsWith('record.') && !name.startsWith('contact.'))) unknownKeys.add(key);
  }
  const contactType = (name: string): string | undefined => {
    const standard = contactMergeField(name);
    if (standard) return standard.key === 'dateOfBirth' ? 'date' : 'text';
    return typesByName.get(mergeKey(name.replace(/^contact\.(fields\.)?/, '')));
  };
  const sample = (name: string): unknown => {
    if (name === 'record.id' || name === 'contact.id') return '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
    const field = name.replace(/^record\.(fields\.)?/, '');
    const type = name.startsWith('contact.') ? contactType(name) : name.startsWith('record.fields.') ? types.get(field) : field === 'dateOfBirth' || field === 'createdAt' ? 'date' : 'text';
    if (type === 'number' || type === 'money') return 1;
    if (type === 'date') return '2026-01-01';
    return 'text';
  };
  const parsed = boundingDates(() => tool.input.safeParse(renderDeep(input, sample)));
  if (parsed.success) return [];
  return parsed.error.issues
    .filter((issue) => !unknownKeys.has(String(issue.path[0])))
    .map((issue) => {
      const name = issue.path.map(String).join('.');
      return { stepId, triggerId: null, path: `definition.steps.${stepId}.input.${name}`, message: `The input ${name} of ${tool.name} does not fit what the step gives it: ${/[.!?]$/.test(issue.message) ? issue.message : `${issue.message}.`}` };
    });
}

const RECORD_PROPERTIES: ReadonlySet<string> = new Set([
  'id',
  'version',
  'firstName',
  'lastName',
  'email',
  'phone',
  'emails',
  'phones',
  'handles',
  'type',
  'city',
  'companyName',
  'dateOfBirth',
  'photoFileId',
  'address',
  'timeZone',
  'source',
  'dnd',
  'ownerId',
  'followerIds',
  'tags',
  'fields',
  'createdAt',
  'deletedAt',
]);

function workflowFills(name: string): boolean {
  if (/^(trigger|steps|enrollment)\./.test(name)) return true;
  return name.startsWith('record.') && RECORD_PROPERTIES.has(name.slice('record.'.length).split('.')[0] ?? '');
}

export async function mergeFieldWarnings(context: ToolContext, scope: Scope, definition: Definition): Promise<Problem[]> {
  const steps = definition.steps.filter((s) => !s.disabled).map((step) => ({ step, fields: [...new Set(mergeFields(step))] }));
  const all = steps.flatMap((s) => s.fields);
  if (all.length === 0) return [];
  const open = [...unsignedHookWarnings(definition, steps), ...websiteFactWarnings(definition)];
  const laterKnown = (name: string) => scope.subAccountId === null && contactMergeField(name) === undefined && /^(contact\.|record\.|custom_values\.)/i.test(name);
  const unknown = new Set(await unknownMergeFields(context, all, { also: (name) => workflowFills(name) || laterKnown(name) }));
  const unknownOnes = steps.flatMap(({ step, fields }) =>
    fields
      .filter((f) => unknown.has(f))
      .map((f) => ({
        stepId: step.id,
        triggerId: null,
        path: `definition.steps.${step.id}`,
        message: `{{${f}}} in step ${step.id} is not a merge field we know, so it will be empty (or its fallback) when the step runs. Check its spelling, or add the custom field first.`,
      })),
  );
  return [...unknownOnes, ...open];
}

function unsignedHookWarnings(definition: Definition, steps: readonly { step: Step; fields: readonly string[] }[]): Problem[] {
  const unsigned = definition.triggers.filter((t) => t.kind === 'inbound-webhook' && t.options['requireSignature'] !== true);
  if (unsigned.length === 0) return [];
  const which = unsigned.length === 1 ? `the inbound webhook ${unsigned[0]?.id ?? ''}` : `the inbound webhooks ${unsigned.map((t) => t.id).join(', ')}`;
  return steps
    .filter(({ fields }) => fields.some((f) => f.startsWith('trigger.')))
    .map(({ step, fields }) => ({
      stepId: step.id,
      triggerId: null,
      path: `definition.steps.${step.id}`,
      message: `Step ${step.id} takes ${fields.filter((f) => f.startsWith('trigger.')).map((f) => `{{${f}}}`).join(', ')} from the request that starts the run, and ${which} ${unsigned.length === 1 ? 'takes' : 'take'} requests without a signature, so anyone who has the address chooses what this step acts on. Turn on "require signature" for the webhook, or use the enrolled Contact's own fields instead.`,
    }));
}

function websiteFactWarnings(definition: Definition): Problem[] {
  const kinds = definition.triggers.map((t) => t.kind);
  return definition.steps
    .filter((step) => !step.disabled)
    .flatMap((step) => {
      const parts = step.kind === 'send' ? [step.address, step.cc, step.bcc] : step.kind === 'tool' ? [step.input] : step.kind === 'webhook' ? [step.url] : [];
      const named = [...new Set(mergeFields(parts))].filter((name) => untrustedField(kinds, name));
      if (named.length === 0) return [];
      return [
        {
          stepId: step.id,
          triggerId: null,
          path: `definition.steps.${step.id}`,
          message: `Step ${step.id} sends to or acts on ${named.map((f) => `{{${f}}}`).join(', ')}, which a website's visitor sent: anyone can send any value there, so they choose what this step does. Use the enrolled Contact's own fields instead.`,
        },
      ];
    });
}

const AGENT_READER = 'live-ai-agents.get';
const NUMBERS_READER = 'channel-accounts.list';

export const READINESS_READS: readonly string[] = [AGENT_READER, NUMBERS_READER, 'settings.get'];

const TEXT_CHANNELS: ReadonlySet<string> = new Set(['sms', 'mms']);

function needsPhoneNumber(step: Step): boolean {
  switch (step.kind) {
    case 'call':
    case 'ai-call':
    case 'voicemail-drop':
      return true;
    case 'send':
    case 'interactive':
      return TEXT_CHANNELS.has(step.channel);
    case 'review-request':
      return step.channels?.includes('sms') ?? step.channel === 'sms';
    case 'invoice':
      return step.channels.includes('sms');
    default:
      return false;
  }
}

export async function readinessWarnings(context: ToolContext, scope: Scope, definition: Definition): Promise<Problem[]> {
  const steps = definition.steps.filter((s) => !s.disabled);
  const at = (step: { id: string }, message: string): Problem => ({ stepId: step.id, triggerId: null, path: `definition.steps.${step.id}`, message });
  const out: Problem[] = steps.flatMap((step) => {
    if (step.kind !== 'book-appointment' || step.when !== 'given' || step.start === undefined || mergeFields(step.start).length > 0) return [];
    const given = bookingStart(step.start);
    return 'problem' in given ? [at(step, `The time to book in step ${step.id} ${given.problem}, so the step will book nothing. Give ${GIVEN_TIME_FORMS}.`)] : [];
  });
  for (const trigger of definition.triggers) {
    const day = trigger.kind === 'schedule' ? onceDate(trigger.options) : null;
    if (day === null) continue;
    const zone = workflowZone(definition, await placeZoneOf(context));
    if (nextScheduled(trigger.options, zone, context.now()) !== null) continue;
    const at = typeof trigger.options['at'] === 'string' ? ` at ${trigger.options['at']}` : '';
    out.push({ stepId: null, triggerId: trigger.id, path: `definition.triggers.${trigger.id}.options.date`, message: `This schedule runs once on ${day}${at} (${zone}), which has passed, so it starts no one. Choose a day still to come.` });
  }
  if (scope.subAccountId === null) return out;
  for (const step of steps) {
    if (step.kind !== 'ai-call') continue;
    const read = await context.tools.call(AGENT_READER, { id: step.agentId });
    if (!read.ok && read.error.code !== 'not_found') continue;
    const agent = read.ok ? (read.data as { name?: string; status?: string }) : null;
    if (agent === null) out.push(at(step, `The Live AI agent step ${step.id} calls with is not found, so the step will fail.`));
    else if (agent.status !== 'live') out.push(at(step, `${agent.name ?? 'The Live AI agent'} is not live yet, so step ${step.id} will fail until it is published.`));
  }
  const phoning = steps.filter(needsPhoneNumber);
  if (phoning.length > 0) {
    const listed = await context.tools.call(NUMBERS_READER, { channel: 'sms' });
    const numbers = listed.ok ? ((listed.data as { channelAccounts?: { status?: string }[] }).channelAccounts ?? []).filter((a) => a.status !== 'disconnected') : [];
    if (listed.ok && numbers.length === 0) for (const step of phoning) out.push(at(step, `This Sub-account has no phone number yet, so step ${step.id} cannot call or text. Buy one in Settings › Phone numbers.`));
  }
  return out;
}


export async function lackedRight(context: ToolContext, deps: WorkflowsDeps, scope: Scope, step: Step, every = false): Promise<{ module: string; action: RoleAction } | null> {
  const needs: { module: string; action: RoleAction }[] = [...(STEP_RIGHTS[step.kind] ?? [])];
  const catalogue = deps.catalogue();
  const names = step.kind === 'tool' ? [step.tool] : every ? toolsOfStep(step) : step.kind === 'approval' && step.about === 'post' ? [POST_APPROVAL_TOOL] : [];
  for (const name of names) {
    const tool = catalogue.find((t) => t.name === name);
    if (tool) needs.push(tool.permission);
  }
  if (every && step.kind === 'find-create' && step.create !== undefined) needs.push({ module: kindSpec(step.recordKind).module, action: 'create' });
  if (step.kind === 'book-appointment' && step.status !== undefined && step.status.toLowerCase() !== 'booked') needs.push({ module: 'calendars', action: 'edit' });
  if (step.kind === 'opportunity' && step.action === 'remove') needs.push({ module: 'opportunities', action: 'delete' });
  if (step.kind === 'send' && (step.mediaFileIds?.length ?? 0) > 0) needs.push({ module: 'media', action: 'view' });
  if (step.kind === 'ai' && step.task === 'agent' && step.agent?.liveAgentId !== undefined) for (const need of STEP_RIGHTS['ai-call'] ?? []) needs.push(need);
  for (const need of needs) if (!(await mayDo(context, scope, need.module, need.action))) return need;
  return null;
}

export const stoppedKey = (workflowId: string): string => `workflow-stopped:${workflowId}`;

export const rightWords = (right: { module: string; action: RoleAction }): string => rightInWords(right.module, right.action);

export async function requireStepRights(context: ToolContext, deps: WorkflowsDeps, scope: Scope, definition: Definition): Promise<void> {
  const missing: { path: string; message: string }[] = [];
  for (const step of definition.steps) {
    if (step.disabled) continue;
    const need = await lackedRight(context, deps, scope, step);
    if (need) missing.push({ path: `steps.${step.id}`, message: `Your Role does not allow you to ${rightWords(need)}, which step ${step.id} needs.` });
  }
  if (missing.length) {
    throw new ToolError({ code: 'forbidden', message: missing.map((m) => m.message).join(' '), fields: missing });
  }
}

export async function undatedOnceWarnings(context: ToolContext, definition: Definition): Promise<Problem[]> {
  const undated = definition.triggers.filter((t) => t.kind === 'schedule' && t.options['every'] === 'once' && onceDate(t.options) === null);
  if (undated.length === 0) return [];
  const zone = workflowZone(definition, await placeZoneOf(context));
  return undated.flatMap((trigger) => {
    const at = nextScheduled(trigger.options, zone, context.now());
    if (at === null) return [];
    const time = typeof trigger.options['at'] === 'string' ? ` at ${trigger.options['at']}` : '';
    return [{ stepId: null, triggerId: trigger.id, path: `definition.triggers.${trigger.id}.options.date`, message: `This schedule runs once and names no day, as it did when this version was published: it runs on ${dateOf(at, zone)}${time} (${zone}). A new publish of it needs a day.` }];
  });
}
