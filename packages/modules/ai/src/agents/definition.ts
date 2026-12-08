// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isPublicAddress } from '@mados/shared/network';
import { BoundedInstant, BoundedLocalDate, dateOf, instantAt, isNamedTimeZone, type LocalDate, weekdayOf } from '@mados/shared/local-time';
import ipaddr from 'ipaddr.js';
import * as z from 'zod';
import { toolName } from '@mados/tools';

export function agentReach(tools: readonly string[], hasKnowledge: boolean): string[] {
  const reach = new Set(tools);
  reach.add('live-ai-agents.handoff');
  if (hasKnowledge) reach.add('knowledge-bases.search');
  if (reach.has('calendars.bookings.create') || reach.has('calendars.bookings.reschedule')) reach.add('calendars.slots.list');
  if (tools.includes('calendars.bookings.reschedule') || tools.includes('calendars.bookings.cancel')) reach.add('calendars.bookings.list');
  if (reach.has('calendars.bookings.create')) reach.add('calendars.bookings.details-link');
  if (reach.has('calendars.bookings.create')) reach.add('calendars.bookings.reschedule');
  return [...reach];
}

export const LIVE_AGENT_TOOLS = [
  'conversations.send',
  'knowledge-bases.search',
  'calendars.slots.list',
  'calendars.bookings.create',
  'calendars.bookings.list',
  'calendars.bookings.cancel',
  'calendars.bookings.reschedule',
  'live-ai-agents.handoff',
  'live-ai-agents.verify.send-code',
  'live-ai-agents.verify.check-code',
  'payments.payment-link.send',
  'contacts.update',
  'records.tags.add',
  'records.tags.remove',
  'workflows.enrol',
] as const;

export const PRIVATE_READS: ReadonlySet<string> = new Set(['calendars.bookings.list']);

export const STANDARD_FIELDS = ['firstName', 'lastName', 'email', 'phone', 'city', 'companyName', 'dateOfBirth', 'address', 'timeZone', 'type', 'source'] as const;

export const Id = z.uuid();
export const Instant = BoundedInstant;
export const Locale = z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/);
export const Purpose = z.union([z.literal('marketing'), z.string().regex(/^informational:[a-z0-9-]+$/)]);
export const Money = z.object({ amountMicros: z.number().int(), currency: z.string().length(3) });

const TimeZone = z.string().refine(isNamedTimeZone, 'Use a named time zone, such as Europe/London.');
const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const OpenWindow = z.object({ opens: LocalTime, closes: z.union([LocalTime, z.literal('24:00')]) });
export const BusinessHours = z.object({
  timeZone: TimeZone,
  weekly: z.array(z.object({ day: z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']), windows: z.array(OpenWindow).min(1) })),
  exceptions: z.array(z.object({ date: BoundedLocalDate, windows: z.array(OpenWindow) })).default([]),
});
export type BusinessHours = z.output<typeof BusinessHours>;

export const FlowStep = z.object({
  id: z.string().min(1).max(100),
  kind: z.enum(['ask', 'say', 'branch', 'book', 'handoff', 'end']),
  text: z.string().max(4_000).optional(),
  saveTo: z.string().max(200).optional(),
  next: z.string().nullable().optional(),
  branches: z.array(z.object({ when: z.string().max(500), next: z.string() })).max(50).optional(),
});
export const Flow = z.object({ start: z.string(), steps: z.array(FlowStep).max(200), off: z.boolean().optional() });

export const Goal = z.object({
  kind: z.enum(['booking', 'email', 'phone', 'field']),
  field: z.string().optional(),
  then: z.enum(['end', 'continue']).default('end'),
  workflowId: Id.nullable().optional(),
});

export const Instructions = z.object({ prompt: z.string().max(40_000).nullable(), flow: Flow.nullable(), goals: z.array(Goal).max(20) });

export const HttpAction = z.object({
  key: z.string().regex(/^[a-z0-9-]+$/).max(60),
  name: z.string().min(1).max(200),
  method: z.enum(['GET', 'POST']),
  url: z.string().max(2_000),
  params: z.array(z.object({ name: z.string().min(1).max(100), description: z.string().max(500).optional() })).max(20),
});

export const TextAction = z.object({
  key: z.string().regex(/^[a-z0-9-]+$/).max(60),
  name: z.string().min(1).max(200),
  message: z.string().trim().min(1).max(1_000),
});

const Silence = z.object({ amount: z.number().int().positive(), unit: z.enum(['minutes', 'hours', 'days']) });
export const FollowUps = z.object({ after: z.array(Silence).min(1).max(10), max: z.number().int().min(1).max(1000), purpose: Purpose });
export const Handoff = z.object({
  userId: Id.nullable(),
  agentIds: z.array(Id).max(20),
  ticket: z.object({ assigneeId: Id.nullable() }).nullable().optional(),
});
export const Choice = z.object({ name: z.string().min(1).max(200), options: z.array(z.string().min(1).max(200)).max(20) });

export const VOICE_ENGINES = [
  'gemini-3.8-live', 'gemini-3.8-live-extended-thinking', 'gemini-3.1-flash-live', 'gemini-2.5-flash-native-audio', 'gemini-planner', 'phonic', 'pipeline', 'pipeline-fish', 'pipeline-gemini-tts', 'gpt-live', 'fish-live',
  'pipeline-elevenlabs-v4-turbo', 'pipeline-elevenlabs-v4',
] as const;
export type VoiceEngine = (typeof VOICE_ENGINES)[number];
export const PIPELINE_HEARING = ['gemini-transcribe', 'chirp-3', 'deepgram-flux'] as const;
export const PIPELINE_BRAINS = ['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'] as const;
export const DEFAULT_VOICE_ENGINE: VoiceEngine = 'pipeline';
export const DEFAULT_PIPELINE_HEARING: (typeof PIPELINE_HEARING)[number] = 'chirp-3';
export const DEFAULT_PIPELINE_BRAIN: (typeof PIPELINE_BRAINS)[number] = 'gemini-3.8-flash';
export const NEW_AGENTS_START_ON_RECOMMENDED_PARTS = true;
export const RECOMMENDED_VOICE_PARTS = { engine: 'pipeline-elevenlabs-v4-turbo', hearing: 'deepgram-flux', brain: 'gemini-3.6-flash' } as const satisfies {
  engine: VoiceEngine;
  hearing: (typeof PIPELINE_HEARING)[number];
  brain: (typeof PIPELINE_BRAINS)[number];
};

export const VoiceSettings = z.object({
  on: z.boolean(),
  voiceId: z.string(),
  languages: z.array(Locale),
  otherLanguages: z.array(Locale).max(4).optional(),
  interruptions: z.enum(['allow', 'finish-sentence']),
  silence: z.object({ seconds: z.number().int().positive(), prompt: z.string().min(1) }).nullable(),
  recording: z.boolean(),
  transcripts: z.boolean(),
  aiNotice: z.string().nullable(),
  recordingNotice: z.string().nullable(),
  maxMinutes: z.number().int().positive(),
  voicemail: z.string().max(1_000).nullable().optional(),
  engine: z.enum(VOICE_ENGINES).optional(),
  hearing: z.enum(PIPELINE_HEARING).optional(),
  brain: z.enum(PIPELINE_BRAINS).optional(),
  elevenVoiceId: z.string().max(64).optional(),
  callOpening: z.string().max(500).optional(),
  testDirection: z.enum(['inbound', 'outbound']).optional(),
  devWorker: z.boolean().optional(),
  roomFirst: z.boolean().optional(),
});

export const AgentNeed = z.object({ kind: z.enum(['calendar', 'workflow', 'knowledge-base', 'user']), name: z.string(), detail: z.string() });

export const Definition = z.object({
  greeting: z.string().nullable(),
  instructions: Instructions,
  model: z.string(),
  ownKeyId: Id.nullable(),
  knowledgeBaseIds: z.array(Id),
  tools: z.array(z.string()),
  calendarIds: z.array(Id),
  workflowIds: z.array(Id),
  httpActions: z.array(HttpAction),
  textActions: z.array(TextAction),
  settableFields: z.array(z.string()),
  settableTags: z.array(z.string()),
  visibleFields: z.array(z.string()),
  choices: z.array(Choice),
  handoff: Handoff,
  workingHours: BusinessHours.nullable(),
  outsideHours: z.enum(['reply', 'silent']),
  mode: z.enum(['auto', 'suggest']),
  followUps: FollowUps.nullable(),
  voice: VoiceSettings.nullable(),
  knowledgeOnly: z.boolean().optional(),
});
export type Definition = z.output<typeof Definition>;

export const answersOnlyFromKnowledge = (def: Definition): boolean => def.knowledgeOnly ?? def.knowledgeBaseIds.length > 0;

export const DefinitionInput = {
  greeting: z.string().max(4_000).nullable().optional(),
  instructions: z.object({ prompt: z.string().max(40_000).nullable().optional(), flow: Flow.nullable().optional(), goals: z.array(Goal).max(20).optional() }).optional(),
  model: z.string().max(200).optional(),
  ownKeyId: Id.nullable().optional(),
  knowledgeBaseIds: z.array(Id).max(20).optional(),
  tools: z.array(toolName(z.string().max(200))).max(40).optional(),
  calendarIds: z.array(Id).max(20).optional(),
  workflowIds: z.array(Id).max(20).optional(),
  httpActions: z.array(HttpAction).max(20).optional(),
  textActions: z.array(TextAction).max(10).optional(),
  settableFields: z.array(z.string().max(200)).max(100).optional(),
  settableTags: z.array(z.string().max(200)).max(100).optional(),
  visibleFields: z.array(z.string().max(200)).max(100).optional(),
  choices: z.array(Choice).max(20).optional(),
  handoff: Handoff.partial().optional(),
  workingHours: BusinessHours.nullable().optional(),
  outsideHours: z.enum(['reply', 'silent']).optional(),
  knowledgeOnly: z.boolean().optional(),
  mode: z.enum(['auto', 'suggest']).optional(),
  followUps: z.object({ after: z.array(Silence).min(1).max(10), max: z.number().int().min(1).max(1000).optional(), purpose: Purpose.optional() }).nullable().optional(),
};
export const DefinitionChange = z.object(DefinitionInput);
export type DefinitionChange = z.output<typeof DefinitionChange>;

export const LiveAgent = z.object({
  id: Id,
  name: z.string(),
  status: z.enum(['draft', 'live', 'unpublished']),
  liveVersion: z.number().int().nullable(),
  latestVersion: z.number().int().nullable(),
  draftChanged: z.boolean(),
  ...Definition.shape,
  channelAccountIds: z.array(Id),
  needs: z.array(AgentNeed),
  sharedItemId: Id.nullable(),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});

export function recordField(key: string): { objectKey: string; fieldKey: string } | null {
  const at = key.indexOf('.');
  if (at <= 0 || at === key.length - 1 || key.indexOf('.', at + 1) !== -1) return null;
  return { objectKey: key.slice(0, at), fieldKey: key.slice(at + 1) };
}
export const isRecordField = (key: string): boolean => recordField(key) !== null;

export function emptyDefinition(model: string): Definition {
  return {
    greeting: null,
    instructions: { prompt: null, flow: null, goals: [] },
    model,
    ownKeyId: null,
    knowledgeBaseIds: [],
    tools: [],
    calendarIds: [],
    workflowIds: [],
    httpActions: [],
    textActions: [],
    settableFields: [],
    settableTags: [],
    visibleFields: [],
    choices: [],
    handoff: { userId: null, agentIds: [] },
    workingHours: null,
    outsideHours: 'reply',
    mode: 'auto',
    followUps: null,
    voice: null,
  };
}

export interface FieldProblem {
  path: string;
  message: string;
}

export function applyChange(base: Definition, change: DefinitionChange, problems: FieldProblem[]): Definition {
  const next: Definition = structuredClone(base);
  if (change.greeting !== undefined) next.greeting = change.greeting;
  if (change.instructions !== undefined) {
    const i = change.instructions;
    if (i.prompt !== undefined) next.instructions.prompt = i.prompt;
    if (i.flow !== undefined) next.instructions.flow = i.flow !== null && i.flow.steps.length === 0 ? null : i.flow;
    if (i.goals !== undefined) next.instructions.goals = i.goals;
  }
  if (change.model !== undefined) next.model = change.model;
  if (change.ownKeyId !== undefined) next.ownKeyId = change.ownKeyId;
  if (change.knowledgeBaseIds !== undefined) next.knowledgeBaseIds = unique(change.knowledgeBaseIds);
  if (change.tools !== undefined) next.tools = unique(change.tools);
  if (change.calendarIds !== undefined) next.calendarIds = unique(change.calendarIds);
  if (change.workflowIds !== undefined) next.workflowIds = unique(change.workflowIds);
  if (change.httpActions !== undefined) next.httpActions = change.httpActions;
  if (change.textActions !== undefined) next.textActions = change.textActions;
  if (change.settableFields !== undefined) next.settableFields = unique(change.settableFields);
  if (change.settableTags !== undefined) next.settableTags = unique(change.settableTags.map((t) => t.trim()).filter(Boolean));
  if (change.visibleFields !== undefined) next.visibleFields = unique(change.visibleFields);
  if (change.choices !== undefined) next.choices = change.choices;
  if (change.handoff !== undefined) {
    if (change.handoff.userId !== undefined) next.handoff.userId = change.handoff.userId;
    if (change.handoff.agentIds !== undefined) next.handoff.agentIds = unique(change.handoff.agentIds);
    if (change.handoff.ticket !== undefined) next.handoff.ticket = change.handoff.ticket;
  }
  if (change.workingHours !== undefined) next.workingHours = change.workingHours;
  if (change.outsideHours !== undefined) next.outsideHours = change.outsideHours;
  if (change.mode !== undefined) next.mode = change.mode;
  if (change.knowledgeOnly !== undefined) next.knowledgeOnly = change.knowledgeOnly;
  if (change.followUps !== undefined) {
    const f = change.followUps;
    if (f === null) next.followUps = null;
    else if (f.max === undefined) problems.push({ path: 'followUps.max', message: 'Follow-ups need a maximum count, so a silent customer is not written to forever.' });
    else next.followUps = { after: f.after, max: f.max, purpose: f.purpose ?? next.followUps?.purpose ?? 'informational:follow-up' };
  }
  return next;
}

function unique<T>(list: readonly T[]): T[] {
  return [...new Set(list)];
}

export function ownProblems(def: Definition, approvedModels: readonly string[]): FieldProblem[] {
  const problems: FieldProblem[] = [];
  def.tools.forEach((tool, n) => {
    if (!(LIVE_AGENT_TOOLS as readonly string[]).includes(tool)) {
      problems.push({
        path: `tools.${n}`,
        message: `Live AI agents can never have ${tool}: they may only reply, book, answer from knowledge bases, hand off, verify a customer, send a payment link, set the fields and tags picked and enrol in a workflow picked.`,
      });
    }
  });
  if (!approvedModels.includes(def.model)) {
    problems.push({ path: 'model', message: `${def.model} is not on the approved list. Choose one of: ${approvedModels.join(', ')}.` });
  }
  def.httpActions.forEach((action, n) => {
    const why = httpAddressProblem(action.url);
    if (why !== null) problems.push({ path: `httpActions.${n}.url`, message: why });
    const keys = def.httpActions.filter((a) => a.key === action.key);
    if (keys.length > 1 && keys[0] !== action) problems.push({ path: `httpActions.${n}.key`, message: `Two HTTP actions share the key ${action.key}.` });
  });
  def.textActions.forEach((action, n) => {
    const keys = def.textActions.filter((a) => a.key === action.key);
    if (keys.length > 1 && keys[0] !== action) problems.push({ path: `textActions.${n}.key`, message: `Two text actions share the key ${action.key}.` });
  });
  def.settableFields.forEach((f, n) => {
    if (f === 'email' || f === 'phone') {
      return;
    }
    if (f.trim() === '') problems.push({ path: `settableFields.${n}`, message: 'A field needs a key.' });
  });
  return problems;
}

export function httpAddressProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `${url} is not a web address; that address is not allowed.`;
  }
  if (parsed.protocol !== 'https:') return `${url} is not https; that address is not allowed. HTTP actions reach public https addresses only.`;
  if (parsed.username || parsed.password) return 'An address with a user name or password in it is not allowed.';
  const host = parsed.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (ipaddr.isValid(host) && !isPublicAddress(host)) return `${host} is on a private network; that address is not allowed.`;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local') || !host.includes('.')) {
    return `${host} is not a public host; that address is not allowed.`;
  }
  return null;
}

export function flowProblems(def: Definition): FieldProblem[] {
  const flow = def.instructions.flow;
  if (flow === null || flow.steps.length === 0) return [];
  const ids = new Set(flow.steps.map((s) => s.id));
  const problems: FieldProblem[] = [];
  if (!ids.has(flow.start)) problems.push({ path: 'instructions.flow.start', message: `The flow starts at '${flow.start}', a step that does not exist.` });
  flow.steps.forEach((step, n) => {
    const targets = [...(step.next === undefined || step.next === null ? [] : [step.next]), ...(step.branches ?? []).map((b) => b.next)];
    for (const target of targets) {
      if (!ids.has(target)) problems.push({ path: `instructions.flow.steps.${n}`, message: `The step '${step.id}' leads to '${target}', a step that does not exist.` });
    }
  });
  return problems;
}

export function compare(before: Record<string, unknown>, after: Record<string, unknown>, prefix = ''): { path: string; before: unknown; after: unknown }[] {
  const out: { path: string; before: unknown; after: unknown }[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[key];
    const b = after[key];
    const path = prefix === '' ? key : `${prefix}.${key}`;
    if (isPlainObject(a) && isPlainObject(b)) for (const item of compare(a, b, path)) out.push(item);
    else if (stable(a) !== stable(b)) out.push({ path, before: a ?? null, after: b ?? null });
  }
  return out;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

export function isOpen(hours: BusinessHours | null, at: number): boolean {
  if (hours === null) return true;
  const date = dateOf(at, hours.timeZone);
  const exception = hours.exceptions.find((e) => e.date === date);
  const windows = exception ? exception.windows : (hours.weekly.find((d) => d.day === DAYS[weekdayOf(date)])?.windows ?? []);
  return windows.some((w) => {
    const opens = instantAt(date, w.opens, hours.timeZone);
    const closes = w.closes === '24:00' ? instantAt(nextDay(date), '00:00', hours.timeZone) : instantAt(date, w.closes, hours.timeZone);
    return at >= opens && at < closes;
  });
}

function nextDay(date: LocalDate): LocalDate {
  return new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) as LocalDate;
}

export function silenceMs(s: { amount: number; unit: 'minutes' | 'hours' | 'days' }): number {
  return s.amount * (s.unit === 'minutes' ? 60_000 : s.unit === 'hours' ? 3_600_000 : 86_400_000);
}

export function readDefinition(stored: unknown, model: string): Definition {
  const parsed = Definition.safeParse({ ...emptyDefinition(model), ...(isPlainObject(stored) ? stored : {}) });
  return parsed.success ? parsed.data : emptyDefinition(model);
}
