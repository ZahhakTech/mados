// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import type { JsonObject } from '@mados/outbox';
import type { SensitiveKind } from '@mados/tools';
import type { SetupCaller } from './caller.ts';
import { CHAT_REVIEW_KINDS } from './chat-reviews.ts';
import { canonical, fieldDifferences, holds, isObject, json, plain, str, type Change } from './shape.ts';
import { TEMPLATE_KINDS } from './templates.ts';
import { CATALOGUE_KINDS } from './catalogue.ts';

export type { Change } from './shape.ts';

export const BINDING_KINDS = ['phone-number', 'payment-account', 'user', 'channel-account', 'calendar-connection', 'sending-domain'] as const;
export type BindingKind = (typeof BINDING_KINDS)[number];

export interface BindingNeed {
  kind: BindingKind;
  name: string;
}

export interface Ref {
  kind: string;
  id: string;
}

export interface Exported {
  kind: string;
  sourceId: string;
  name: string;
  definition: JsonObject;
  refs: Ref[];
  bindings: BindingNeed[];
}

export interface Listed {
  id: string;
  name: string;
}

export interface Made {
  id: string;
  enabled: boolean;
  parts: Record<string, string>;
  warnings?: string[];
}

export interface Placement {
  ids: ReadonlyMap<string, string>;
  bound: Readonly<Record<string, string>>;
  parts: Readonly<Record<string, string>>;
  live?: boolean;
}

export const idKey = (kind: string, id: string): string => `${kind}:${id}`;

export interface SetupKind {
  readonly kind: string;
  readonly module: string;
  readonly label: string;
  check(definition: unknown): string | null;
  bindingsOf(definition: JsonObject): BindingNeed[];
  list(c: SetupCaller): Promise<Listed[]>;
  export(c: SetupCaller, id: string): Promise<Exported>;
  create(c: SetupCaller, name: string, definition: JsonObject, at: Placement): Promise<Made>;
  replace(c: SetupCaller, id: string, name: string, definition: JsonObject, at: Placement): Promise<Made>;
  lacks?(c: SetupCaller, name: string, definition: JsonObject): Promise<string[]>;
  differences(current: JsonObject, wanted: JsonObject): Change[];
  touched?(subAccountId: string, change: TouchedChange): string[];
  landsOn?(subAccountId: string, definition: JsonObject): string | null;
  ownRight?: true;
  tellsCopies?(definition: JsonObject): boolean;
  partOverrides?: true;
  cardOnly?: { typeOf(definition: JsonObject): string | null };
  needsPerson?(definition: JsonObject): { kind: SensitiveKind; reason: string } | null;
}

export interface TouchedChange {
  recordKind: string;
  recordId: string;
  fields: readonly string[];
}

export const NOT_COPYABLE: Readonly<Record<string, string>> = {
  'phone-number': 'Phone numbers cannot be linked or copied: a number belongs to one Sub-account and its carrier registration. Each Sub-account chooses its own number as a binding.',
  'payment-account': 'Payment accounts cannot be linked or copied: they hold a provider connection and credentials. Each Sub-account chooses its own as a binding.',
  'sending-domain': 'Sending domains cannot be linked or copied: a domain is verified for one sender. Each Sub-account chooses its own as a binding.',
  'channel-account': 'Channel accounts cannot be linked or copied: they hold a provider connection. Each Sub-account chooses its own as a binding.',
  'calendar-connection': 'Connected calendars cannot be linked or copied: they hold a person\'s credentials. Each Sub-account chooses its own as a binding.',
  user: 'Users cannot be linked or copied: a person signs in to one Account. Each Sub-account chooses its own Users as bindings.',
  contact: 'Contacts cannot be linked or copied: they are customer Records, not setup.',
  record: 'Records cannot be linked or copied: they are customer data, not setup.',
  conversation: 'Conversations cannot be linked or copied: they are customer data, not setup.',
  member: 'Members cannot be linked or copied: they are people with their own sign-in.',
};

export const NOT_YET_COPYABLE: Readonly<Record<string, string>> = {
  certificate: 'A certificate design copies with the course that issues it (memberships.courses.export carries its template and print layout): choose that course instead.',
  'whatsapp-template': 'A WhatsApp template is approved by Meta for one WhatsApp account, so each Sub-account submits its own (whatsapp-templates.submit); a copy would need that approval again.',
  'social-post': "A social post is scheduled to the Sub-account's connected social accounts; its content copies as a Campaign template (campaign-template), and queues and feeds wait for social.queues.copy.",
  'contact-view': 'Contact detail views and saved views have no tools to copy them yet.',
  folder: "Folders copy with what they hold (a snippet's or a custom object field's folder by its name); folders of workflows, projects and media wait for their modules' copy tools.",
  'section-template': 'Saved sections of the builder have no tools of their own yet; a site copies its sections in its files.',
};

export function stableId(...parts: string[]): string {
  const hex = createHash('sha256').update(parts.join('\n')).digest('hex');
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function fingerprint(name: string, definition: JsonObject): string {
  return createHash('sha256').update(canonical({ name, definition })).digest('hex');
}

export function copyPrint(kind: string, definition: JsonObject): string | null {
  if (setupKind(kind)?.tellsCopies?.(definition) !== true) return null;
  const work = Object.fromEntries(Object.entries(definition).filter(([key]) => key !== 'name'));
  return createHash('sha256').update(canonical({ kind, work })).digest('hex');
}

interface FieldOut {
  id: string;
  key: string;
  kind: string;
  name: string;
  type: string;
  required: boolean;
  options: string[];
  formula: unknown;
  condition: unknown;
}

const FIELD_KINDS = ['contact'];

const customField: SetupKind = {
  kind: 'custom-field',
  module: 'contacts',
  label: 'custom field',
  ownRight: true,
  check: (d) => (isObject(d) && typeof d['type'] === 'string' ? null : 'A custom field needs a type, such as { "type": "text" }.'),
  bindingsOf: () => [],
  async list(c) {
    const out: Listed[] = [];
    for (const kind of FIELD_KINDS) {
      const listed = await c.call<{ fields: FieldOut[] }>('custom-fields.list', { kind }, `list:${kind}`);
      for (const entry of listed.fields.map((f) => ({ id: f.id, name: f.name }))) out.push(entry);
    }
    return out;
  },
  async export(c, id) {
    for (const kind of FIELD_KINDS) {
      const listed = await c.call<{ fields: FieldOut[] }>('custom-fields.list', { kind }, `list:${kind}`);
      const f = listed.fields.find((x) => x.id === id);
      if (f) {
        const definition = json(plain({ kind: f.kind, type: f.type, required: f.required, options: f.options, formula: f.formula ?? undefined, condition: f.condition ?? undefined }));
        return { kind: 'custom-field', sourceId: f.id, name: f.name, definition, refs: [], bindings: [] };
      }
    }
    throw new Error(`no custom field ${id}`);
  },
  async create(c, name, d) {
    const made = await c.call<FieldOut>('custom-fields.create', plain({ kind: str(d['kind']) ?? 'contact', name, type: d['type'], required: d['required'] ?? false, options: d['options'], formula: d['formula'] ?? undefined, condition: d['condition'] ?? undefined }), `create:${name}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  async replace(c, id, name, d) {
    const made = await c.call<FieldOut>('custom-fields.update', plain({ id, name, type: d['type'], required: d['required'], options: d['options'], formula: d['formula'] ?? undefined, condition: d['condition'] ?? null }), `update:${id}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  differences: fieldDifferences,
};

interface TagOut {
  id: string;
  name: string;
  color: string | null;
  category: string | null;
}

const tag: SetupKind = {
  kind: 'tag',
  module: 'contacts',
  label: 'tag',
  ownRight: true,
  check: (d) => (d === undefined || isObject(d) ? null : 'A tag is { "color"?, "category"? }.'),
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ tags: TagOut[] }>('tags.list', {}, 'list')).tags.map((t) => ({ id: t.id, name: t.name }));
  },
  async export(c, id) {
    const t = (await c.call<{ tags: TagOut[] }>('tags.list', {}, 'list')).tags.find((x) => x.id === id);
    if (!t) throw new Error(`no tag ${id}`);
    return { kind: 'tag', sourceId: t.id, name: t.name, definition: json(plain({ color: t.color ?? undefined, category: t.category ?? undefined })), refs: [], bindings: [] };
  },
  async create(c, name, d) {
    const made = await c.call<TagOut>('tags.create', plain({ name, color: str(d['color']) ?? undefined, category: str(d['category']) ?? undefined }), `create:${name}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  async replace(c, id, name, d) {
    const made = await c.call<TagOut>('tags.update', { id, name, color: str(d['color']), category: str(d['category']) }, `update:${id}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  differences: fieldDifferences,
};

const CONTACT_SETTINGS: Readonly<Record<string, { field: 'duplicates' | 'matchFirst'; name: string }>> = {
  'contacts.duplicates': { field: 'duplicates', name: 'Duplicate Contacts' },
  'contacts.match-first': { field: 'matchFirst', name: 'Match Contacts first by' },
};

interface ContactSettings {
  duplicates: string;
  matchFirst: string;
}

const PLATFORM_SETTINGS: Readonly<Record<string, { name: string; write: (value: unknown) => { tool: string; input: Record<string, unknown> } }>> = {
  ...Object.fromEntries(
    (['time-zone', 'date-format', 'number-format', 'language'] as const).map((name) => [
      `general.${name}`,
      { name: name.replace('-', ' '), write: (value: unknown) => ({ tool: 'settings.general.set', input: { key: `general.${name}`, value } }) },
    ]),
  ),
  ...Object.fromEntries(
    (['activity-log', 'message-events', 'message-bodies', 'recordings', 'transcripts', 'workflow-history'] as const).map((kind) => [
      `retention.${kind}`,
      { name: `${kind.replace('-', ' ')} retention`, write: (value: unknown) => ({ tool: 'retention.set', input: { kind, keep: value } }) },
    ]),
  ),
  'general.business-hours': { name: 'business hours', write: (value: unknown) => ({ tool: 'settings.business-hours.set', input: { hours: value } }) },
};

const OWN_NAME = 'general.business-name';

export const settingId = (subAccountId: string, key: string): string => stableId('setting', subAccountId, key);

const CONTACT_SETTINGS_LINE = 'contact-settings';

const setting: SetupKind = {
  kind: 'setting',
  module: 'settings',
  label: 'setting',
  ownRight: true,
  check: (d) =>
    isObject(d) && d['key'] === OWN_NAME
      ? "A business's name is its own and cannot be shared: each Sub-account keeps its name."
      : isObject(d) && 'value' in d && typeof d['key'] === 'string'
        ? null
        : 'A setting is { "value" } under the setting\'s key.',
  bindingsOf: () => [],
  touched(subAccountId, change) {
    if (change.recordKind !== CONTACT_SETTINGS_LINE) return [];
    return Object.entries(CONTACT_SETTINGS)
      .filter(([, s]) => change.fields.includes(s.field))
      .map(([key]) => settingId(subAccountId, key));
  },
  landsOn: (subAccountId, d) => {
    const key = str(d['key']);
    return key !== null && (CONTACT_SETTINGS[key] || PLATFORM_SETTINGS[key]) ? settingId(subAccountId, key) : null;
  },
  list(c) {
    return Promise.resolve(Object.entries(CONTACT_SETTINGS).map(([key, s]) => ({ id: settingId(c.subAccountId, key), name: s.name })));
  },
  async export(c, id) {
    const found = Object.entries(CONTACT_SETTINGS).find(([key]) => settingId(c.subAccountId, key) === id);
    if (!found) throw new Error(`no setting ${id}`);
    const [key, s] = found;
    const now = await c.call<ContactSettings>('contacts.settings.get', {}, 'get');
    return { kind: 'setting', sourceId: id, name: s.name, definition: { key, value: now[s.field] }, refs: [], bindings: [] };
  },
  async create(c, _name, d) {
    return writeSetting(c, d);
  },
  async replace(c, _id, _name, d) {
    return writeSetting(c, d);
  },
  differences: fieldDifferences,
};

async function writeSetting(c: SetupCaller, d: JsonObject): Promise<Made> {
  const key = str(d['key']) ?? '';
  const s = CONTACT_SETTINGS[key];
  const platform = PLATFORM_SETTINGS[key];
  if (key === OWN_NAME) return { id: settingId(c.subAccountId, key), enabled: true, parts: {} };
  if (!s && platform) {
    const { tool, input } = platform.write(d['value']);
    await c.call(tool, input, `set:${key}`);
    return { id: settingId(c.subAccountId, key), enabled: true, parts: {} };
  }
  if (!s) throw new Error(`No tool changes the setting "${key}" yet, so it cannot be copied.`);
  const now = await c.call<ContactSettings>('contacts.settings.get', {}, `get:${key}`);
  if (now[s.field] !== d['value']) await c.call('contacts.settings.update', { [s.field]: d['value'] }, `update:${key}`);
  return { id: settingId(c.subAccountId, key), enabled: true, parts: {} };
}

interface StageOut {
  id: string;
  name: string;
  color: string | null;
  probability: number | null;
  inReports?: boolean;
}
interface PipelineOut {
  id: string;
  name: string;
  stages: StageOut[];
}

interface StageDef {
  key: string;
  name: string;
  color?: string | null;
  probability?: number;
  inReports?: boolean;
}

function stagesOf(d: JsonObject): StageDef[] {
  const raw = Array.isArray(d['stages']) ? d['stages'] : [];
  return raw.flatMap((s, i) => {
    if (!isObject(s) || typeof s['name'] !== 'string') return [];
    const out: StageDef = { key: str(s['key']) ?? `stage-${i + 1}`, name: s['name'] };
    if (typeof s['color'] === 'string' || s['color'] === null) out.color = s['color'];
    if (typeof s['probability'] === 'number') out.probability = s['probability'];
    if (typeof s['inReports'] === 'boolean') out.inReports = s['inReports'];
    return [out];
  });
}

function stageParts(stages: StageDef[], made: PipelineOut): Record<string, string> {
  const parts: Record<string, string> = {};
  stages.forEach((s, i) => {
    const out = made.stages.find((x) => x.name === s.name) ?? made.stages[i];
    if (out) parts[s.key] = out.id;
  });
  return parts;
}

const pipeline: SetupKind = {
  kind: 'pipeline',
  module: 'opportunities',
  label: 'pipeline',
  ownRight: true,
  check(d) {
    if (!isObject(d) || !Array.isArray(d['stages']) || d['stages'].length === 0) return 'A pipeline is { "stages": [{ "key", "name" }] } with at least one stage.';
    const keys = new Set<string>();
    for (const s of d['stages']) {
      if (!isObject(s) || typeof s['name'] !== 'string' || s['name'].trim() === '') return 'Each stage needs a name.';
      const key = str(s['key']) ?? s['name'];
      if (keys.has(key)) return `Two stages share the key "${key}".`;
      keys.add(key);
    }
    return null;
  },
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ pipelines: PipelineOut[] }>('pipelines.list', {}, 'list')).pipelines.map((p) => ({ id: p.id, name: p.name }));
  },
  async export(c, id) {
    const p = await c.call<PipelineOut>('pipelines.get', { id }, `get:${id}`);
    const stages = p.stages.map((s) => plain({ key: s.id, name: s.name, color: s.color, probability: s.probability ?? undefined, inReports: s.inReports !== false }));
    return { kind: 'pipeline', sourceId: p.id, name: p.name, definition: json({ stages }), refs: [], bindings: [] };
  },
  async create(c, name, d) {
    const stages = stagesOf(d);
    const made = await c.call<PipelineOut>('pipelines.create', { name, stages: stages.map((s) => plain({ name: s.name, color: s.color, probability: s.probability, inReports: s.inReports })) }, `create:${name}`);
    return { id: made.id, enabled: true, parts: stageParts(stages, made) };
  },
  async replace(c, id, name, d, at) {
    const stages = stagesOf(d);
    const current = await c.call<PipelineOut>('pipelines.get', { id }, `get:${id}`);
    const ids = new Set(current.stages.map((s) => s.id));
    const input = stages.map((s) => {
      const kept = at.parts[s.key];
      return plain({ id: kept !== undefined && ids.has(kept) ? kept : undefined, name: s.name, color: s.color, probability: s.probability, inReports: s.inReports });
    });
    const made = await c.call<PipelineOut>('pipelines.update', { id, name, stages: input }, `update:${id}`);
    return { id: made.id, enabled: true, parts: stageParts(stages, made) };
  },
  differences(current, wanted) {
    const now = stagesOf(current).map((s) => s.name);
    const want = new Set(stagesOf(wanted).map((s) => s.name));
    const out: Change[] = now.filter((n) => !want.has(n)).map((n) => ({ path: 'stages', description: `The stage '${n}' is removed.` }));
    for (const n of want) if (!now.includes(n)) out.push({ path: 'stages', description: `The stage '${n}' comes back.` });
    if (out.length === 0 && canonical(current) !== canonical(wanted)) out.push({ path: 'stages', description: 'The stages go back to the shared order and names.' });
    return out;
  },
};

const REF_FIELDS: Readonly<Record<string, string>> = {
  pipelineId: 'pipeline',
  calendarId: 'calendar',
  formId: 'form',
  surveyId: 'form',
  quizId: 'form',
  emailTemplateId: 'email-template',
  snippetId: 'snippet',
  linkId: 'trigger-link',
  agentId: 'live-ai-agent',
  liveAgentId: 'live-ai-agent',
  customValueId: 'custom-value',
  workflowIds: 'workflow',
};

const idsIn = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : []);

function movedIds(kind: string, v: unknown, at: Placement): unknown {
  const moved = (id: unknown): unknown => (typeof id === 'string' ? (at.ids.get(idKey(kind, id)) ?? id) : id);
  return Array.isArray(v) ? v.map(moved) : moved(v);
}

const BINDING_FIELDS: Readonly<Record<string, BindingNeed>> = {
  channelAccountId: { kind: 'channel-account', name: 'sender' },
  phoneNumberId: { kind: 'phone-number', name: 'sending-number' },
  paymentAccountId: { kind: 'payment-account', name: 'payment-account' },
  userId: { kind: 'user', name: 'user' },
  calendarConnectionId: { kind: 'calendar-connection', name: 'calendar-connection' },
};

function walk(value: unknown, visit: (key: string, v: unknown, owner: Record<string, unknown>, holder: Record<string, unknown> | null) => void, holder: Record<string, unknown> | null = null): void {
  if (Array.isArray(value)) for (const v of value) walk(v, visit, holder);
  else if (isObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      visit(k, v, value, holder);
      walk(v, visit, value);
    }
  }
}

function refKindOf(key: string, owner: Record<string, unknown>, holder: Record<string, unknown> | null): string | undefined {
  if (key !== 'templateId') return REF_FIELDS[key];
  if (owner['kind'] === 'send') return owner['channel'] === 'email' ? 'email-template' : undefined;
  const trigger = str(holder?.['kind']) ?? '';
  if (trigger.startsWith('email.')) return 'email-template';
  if (trigger.startsWith('document.')) return 'document-template';
  return undefined;
}

function refsIn(definition: unknown): Ref[] {
  const out = new Map<string, Ref>();
  walk(definition, (k, v, owner, holder) => {
    const kind = refKindOf(k, owner, holder);
    if (kind) for (const id of idsIn(v)) out.set(idKey(kind, id), { kind, id });
  });
  return [...out.values()];
}

export function refsOf(item: Pick<Exported, 'refs' | 'definition'>): Ref[] {
  const out = new Map<string, Ref>(refsIn(item.definition).map((r) => [idKey(r.kind, r.id), r]));
  for (const r of item.refs) out.set(idKey(r.kind, r.id), r);
  return [...out.values()];
}

function bindingsIn(definition: unknown): BindingNeed[] {
  const out = new Map<string, BindingNeed>();
  walk(definition, (k, v, owner) => {
    const need = BINDING_FIELDS[k];
    if (need && typeof v === 'string') out.set(need.name, need);
    if (k === 'kind' && v === 'send' && owner['channel'] === 'sms') out.set('sending-number', { kind: 'phone-number', name: 'sending-number' });
  });
  return [...out.values()];
}

function placed(definition: JsonObject, at: Placement): JsonObject {
  const copy = json(definition);
  walk(copy, (k, v, owner, holder) => {
    if (k in BINDING_FIELDS) {
      const need = BINDING_FIELDS[k];
      const chosen = need ? at.bound[need.name] : undefined;
      if (chosen === undefined) delete owner[k];
      else owner[k] = chosen;
      return;
    }
    const kind = refKindOf(k, owner, holder);
    if (kind) owner[k] = movedIds(kind, v, at);
    if (k === 'stageId' && typeof v === 'string') owner[k] = at.ids.get(idKey('pipeline-part', v)) ?? v;
  });
  const settings = copy['settings'];
  if (isObject(settings) && isObject(settings['senders'])) settings['senders'] = { ...settings['senders'], channelAccountIds: {} };
  return copy;
}

function workflowPlaced(d: JsonObject, at: Placement): JsonObject {
  const draft = placed(isObject(d['draft']) ? d['draft'] : {}, at);
  const number = at.bound['sending-number'];
  if (number !== undefined) {
    const settings = isObject(draft['settings']) ? draft['settings'] : {};
    const senders = isObject(settings['senders']) ? settings['senders'] : {};
    const ids = isObject(senders['channelAccountIds']) ? senders['channelAccountIds'] : {};
    draft['settings'] = { ...settings, senders: { ...senders, channelAccountIds: { ...ids, sms: number } } };
  }
  return draft;
}

async function liveOnceBound(c: SetupCaller, id: string, d: JsonObject, at: Placement): Promise<boolean> {
  const needs = bindingsIn(isObject(d['draft']) ? d['draft'] : {});
  if (at.live !== true || needs.some((need) => at.bound[need.name] === undefined)) return false;
  await c.call('workflows.publish', { id }, `publish:${id}`);
  return true;
}

interface WorkflowOut {
  id: string;
  name: string;
  type: string;
  status?: string;
  draft: JsonObject;
}

const workflow: SetupKind = {
  kind: 'workflow',
  module: 'workflows',
  label: 'workflow',
  check: (d) => (isObject(d) ? null : 'A workflow is { "type", "draft" }, a Workflow definition.'),
  bindingsOf: (d) => bindingsIn(d),
  tellsCopies: (d) => isObject(d['draft']) && (holds(d['draft']['steps']) || holds(d['draft']['triggers'])),
  async list(c) {
    const out: Listed[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page++) {
      const got: { workflows: Listed[]; cursor: string | null } = await c.call('workflows.list', plain({ limit: 200, cursor: cursor ?? undefined }), `list:${page}`);
      for (const entry of got.workflows.map((w) => ({ id: w.id, name: w.name }))) out.push(entry);
      cursor = got.cursor;
      if (cursor === null) break;
    }
    return out;
  },
  async export(c, id) {
    const w = await c.call<WorkflowOut>('workflows.get', { id }, `get:${id}`);
    const definition = json({ type: w.type, draft: w.draft });
    return { kind: 'workflow', sourceId: w.id, name: w.name, definition, refs: refsIn(w.draft), bindings: bindingsIn(w.draft) };
  },
  async create(c, name, d, at) {
    const draft = workflowPlaced(d, at);
    const made = await c.call<WorkflowOut>('workflows.create', { name, type: str(d['type']) ?? 'marketing', from: draft }, `create:${name}`);
    return { id: made.id, enabled: await liveOnceBound(c, made.id, d, at), parts: {} };
  },
  async replace(c, id, name, d, at) {
    const draft = workflowPlaced(d, at);
    const was = await c.call<WorkflowOut>('workflows.get', { id }, `get:${id}`);
    const made = await c.call<WorkflowOut>('workflows.update', { id, name, definition: draft }, `update:${id}`);
    const needs = bindingsIn(isObject(d['draft']) ? d['draft'] : {});
    if (was.status === 'published' && at.live !== true && needs.every((need) => at.bound[need.name] !== undefined)) {
      await c.call('workflows.publish', { id: made.id }, `publish:${made.id}`);
      return { id: made.id, enabled: true, parts: {} };
    }
    return { id: made.id, enabled: await liveOnceBound(c, made.id, d, at), parts: {} };
  },
  differences: (current, wanted) => (canonical(current) === canonical(wanted) ? [] : [{ path: 'draft', description: "The workflow's own steps and triggers are replaced by the shared ones." }]),
};

interface CalendarOut {
  id: string;
  name: string;
  timeZone?: string;
  durationMinutes?: number;
  assignment?: { userIds?: string[] } | null;
}

const CALENDAR_OPTIONS = ['timeZone', 'durationMinutes', 'durations', 'slotIntervalMinutes', 'seats', 'resources', 'hours', 'bufferBeforeMinutes', 'bufferAfterMinutes', 'noticeMinutes', 'windowDays', 'payment', 'rental', 'locations', 'selfServiceUntilHours', 'fixedTimeZone', 'form'] as const;

function calendarOptions(d: JsonObject): Record<string, unknown> {
  return Object.fromEntries(CALENDAR_OPTIONS.filter((k) => k in d).map((k) => [k, d[k]]));
}

const without = (o: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const calendar: SetupKind = {
  kind: 'calendar',
  module: 'calendars',
  label: 'Calendar',
  ownRight: true,
  check: (d) => (isObject(d) ? null : 'A Calendar is the Calendar options, such as { "durationMinutes": 30 }.'),
  bindingsOf(d) {
    const books = (Array.isArray(d['bookedUserIds']) && d['bookedUserIds'].length > 0) || d['hostUserBinding'] === true || isObject(d['assignment']);
    return books ? [{ kind: 'user', name: 'user-to-book' }] : [];
  },
  async list(c) {
    return (await c.call<{ calendars: CalendarOut[] }>('calendars.list', {}, 'list')).calendars.map((x) => ({ id: x.id, name: x.name }));
  },
  async export(c, id) {
    const cal = await c.call<CalendarOut & Record<string, unknown>>('calendars.get', { id }, `get:${id}`);
    const { name } = cal;
    const definition = json(without(cal, ['id', 'link', 'name', 'customSlug', 'customLink']));
    const users = cal.assignment?.userIds ?? [];
    return { kind: 'calendar', sourceId: id, name, definition, refs: [], bindings: users.length ? [{ kind: 'user', name: 'user-to-book' }] : [] };
  },
  async create(c, name, d, at) {
    const user = at.bound['user-to-book'];
    const needs = calendar.bindingsOf(d).length > 0;
    const enabled = !needs || user !== undefined;
    const input = plain({ timeZone: 'UTC', ...calendarOptions(d), name, assignment: user === undefined ? undefined : { mode: 'one', userIds: [user] }, active: enabled });
    const made = await c.call<CalendarOut>('calendars.create', input, `create:${name}`);
    return { id: made.id, enabled, parts: {} };
  },
  async replace(c, id, name, d, at) {
    const user = at.bound['user-to-book'];
    const needs = calendar.bindingsOf(d).length > 0;
    const enabled = !needs || user !== undefined;
    const input = plain({ ...calendarOptions(d), id, name, assignment: user === undefined ? undefined : { mode: 'one', userIds: [user] }, active: enabled });
    const made = await c.call<CalendarOut>('calendars.update', input, `update:${id}`);
    return { id: made.id, enabled, parts: {} };
  },
  differences: fieldDifferences,
};

interface RoleOut {
  id: string;
  name: string;
  builtIn: string | null;
  rights: JsonObject;
  onlyAssigned: boolean;
  hiddenFields: string[];
}

const role: SetupKind = {
  kind: 'role',
  module: 'roles',
  label: 'Role',
  ownRight: true,
  check: (d) => (isObject(d) && isObject(d['rights']) ? null : 'A Role is { "rights": { "<module>": ["<action>", ...] }, "onlyAssigned"?, "hiddenFields"? }.'),
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ roles: RoleOut[] }>('roles.list', {}, 'list')).roles.filter((r) => r.builtIn === null).map((r) => ({ id: r.id, name: r.name }));
  },
  async export(c, id) {
    const r = (await c.call<{ roles: RoleOut[] }>('roles.list', {}, 'list')).roles.find((x) => x.id === id);
    if (!r) throw new Error(`no Role ${id}`);
    return { kind: 'role', sourceId: r.id, name: r.name, definition: json({ rights: r.rights, onlyAssigned: r.onlyAssigned, hiddenFields: r.hiddenFields }), refs: [], bindings: [] };
  },
  async create(c, name, d) {
    const made = await c.call<RoleOut>('roles.create', plain({ name, rights: d['rights'], onlyAssigned: d['onlyAssigned'], hiddenFields: shownTimesDropped(d['hiddenFields']) }), `create:${name}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  async replace(c, id, name, d) {
    const made = await c.call<RoleOut>('roles.update', plain({ id, name, rights: d['rights'], onlyAssigned: d['onlyAssigned'], hiddenFields: shownTimesDropped(d['hiddenFields']) }), `update:${id}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  differences: fieldDifferences,
};

const NEVER_HIDDEN_KEYS = new Set(['start', 'end']);
function shownTimesDropped(hidden: unknown): unknown {
  return Array.isArray(hidden) ? hidden.filter((k) => !NEVER_HIDDEN_KEYS.has(String(k))) : hidden;
}

interface CustomValueOut {
  id: string;
  name: string;
  value: string;
}

const customValue: SetupKind = {
  kind: 'custom-value',
  module: 'settings',
  label: 'custom value',
  ownRight: true,
  check: (d) => (isObject(d) && typeof d['value'] === 'string' ? null : 'A custom value is { "value": "<text>" }.'),
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ customValues: CustomValueOut[] }>('custom-values.list', {}, 'list')).customValues.map((v) => ({ id: v.id, name: v.name }));
  },
  async export(c, id) {
    const v = await c.call<CustomValueOut>('custom-values.get', { id }, `get:${id}`);
    return { kind: 'custom-value', sourceId: v.id, name: v.name, definition: { value: v.value }, refs: [], bindings: [] };
  },
  async create(c, name, d) {
    const made = await c.call<CustomValueOut>('custom-values.create', { name, value: str(d['value']) ?? '' }, `create:${name}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  async replace(c, id, name, d) {
    const made = await c.call<CustomValueOut>('custom-values.update', { id, name, value: str(d['value']) ?? '' }, `update:${id}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  differences: fieldDifferences,
};

interface TemplateOut {
  id: string;
  name: string;
  roles: string[];
  tasks: JsonObject[];
}

const templateBody = (d: JsonObject) => ({ roles: Array.isArray(d['roles']) ? d['roles'] : [], tasks: Array.isArray(d['tasks']) ? d['tasks'] : [] });

const projectTemplate: SetupKind = {
  kind: 'project-template',
  module: 'tasks',
  label: 'Project template',
  check: (d) => (isObject(d) && Array.isArray(d['tasks']) ? null : 'A Project template is { "roles": [...], "tasks": [{ "title", "dueAfterDays", "role", "parent", "waitsOn", "status" }] }.'),
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ templates: TemplateOut[] }>('projects.templates.list', {}, 'list')).templates.map((t) => ({ id: t.id, name: t.name }));
  },
  async export(c, id) {
    const t = await c.call<TemplateOut>('projects.templates.get', { id }, `get:${id}`);
    return { kind: 'project-template', sourceId: t.id, name: t.name, definition: json({ roles: t.roles, tasks: t.tasks }), refs: [], bindings: [] };
  },
  async create(c, name, d) {
    const made = await c.call<TemplateOut>('projects.templates.create', { name, definition: templateBody(d) }, `create:${name}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  async replace(c, id, name, d) {
    const made = await c.call<TemplateOut>('projects.templates.update', { id, name, definition: templateBody(d) }, `update:${id}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  differences: fieldDifferences,
};

interface CampaignMediaOut {
  fileId: string | null;
  url: string;
  kind: string;
  seconds: number | null;
  bytes: number | null;
  name: string;
}

interface CampaignTemplateOut {
  id: string;
  name: string;
  definition: {
    text: string;
    media: CampaignMediaOut[];
    link: string | null;
    firstComment: string | null;
    notes: string;
    networks: Record<string, { text?: string; media?: CampaignMediaOut[]; firstComment?: string | null }>;
  };
}

const portableMedia = (m: CampaignMediaOut) => plain({ url: m.url, kind: m.kind, seconds: m.seconds ?? undefined, bytes: m.bytes ?? undefined, name: m.name });

const campaignTemplate: SetupKind = {
  kind: 'campaign-template',
  module: 'marketing',
  label: 'Campaign template',
  check: (d) => (isObject(d) ? null : 'A Campaign template is { "text", "media": [{ "url", "kind" }], "link", "firstComment", "notes", "networks": { "<network>": { "text", "media", "firstComment" } } }.'),
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ templates: CampaignTemplateOut[] }>('campaign-templates.list', {}, 'list')).templates.map((t) => ({ id: t.id, name: t.name }));
  },
  async export(c, id) {
    const t = await c.call<CampaignTemplateOut>('campaign-templates.get', { id }, `get:${id}`);
    const d = t.definition;
    const networks = Object.fromEntries(Object.entries(d.networks).map(([network, v]) => [network, plain({ text: v.text, media: v.media?.map(portableMedia), firstComment: v.firstComment })]));
    const definition = json({ text: d.text, media: d.media.map(portableMedia), link: d.link, firstComment: d.firstComment, notes: d.notes, networks });
    return { kind: 'campaign-template', sourceId: t.id, name: t.name, definition, refs: [], bindings: [] };
  },
  async create(c, name, d) {
    const made = await c.call<CampaignTemplateOut>('campaign-templates.create', { name, definition: d }, `create:${name}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  async replace(c, id, name, d) {
    const made = await c.call<CampaignTemplateOut>('campaign-templates.update', { id, name, definition: d }, `update:${id}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  differences: fieldDifferences,
};

interface SkillOut {
  id: string;
  name: string;
  instructions: string;
  fileIds: string[];
  scope: string;
}

const aiSkill: SetupKind = {
  kind: 'ai-skill',
  module: 'ai',
  label: 'AI skill',
  check: (d) => (isObject(d) && typeof d['instructions'] === 'string' && d['instructions'].trim() !== '' ? null : 'An AI skill is { "instructions": "<what the AI should do>" }, and needs instructions.'),
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ skills: SkillOut[] }>('ai.skills.list', {}, 'list')).skills.filter((s) => s.scope !== 'mine').map((s) => ({ id: s.id, name: s.name }));
  },
  async export(c, id) {
    const s = await c.call<SkillOut>('ai.skills.get', { id }, `get:${id}`);
    return { kind: 'ai-skill', sourceId: s.id, name: s.name, definition: { instructions: s.instructions }, refs: [], bindings: [] };
  },
  async create(c, name, d) {
    const made = await c.call<SkillOut>('ai.skills.create', { name, instructions: str(d['instructions']) ?? '', scope: 'sub-account' }, `create:${name}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  async replace(c, id, name, d) {
    const made = await c.call<SkillOut>('ai.skills.update', { id, name, instructions: str(d['instructions']) ?? '' }, `update:${id}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  differences: fieldDifferences,
};

interface DashboardOut {
  id: string;
  name: string;
  widgets: JsonObject[];
}

const WIDGET_FIELDS = ['type', 'title', 'metric', 'period', 'compare', 'breakdowns', 'filter', 'riseIsGood', 'columns', 'text', 'embed', 'layout'] as const;
function widgetsOf(d: JsonObject): JsonObject[] {
  const out: JsonObject[] = [];
  for (const w of Array.isArray(d['widgets']) ? d['widgets'] : []) {
    if (!isObject(w)) continue;
    out.push(json(Object.fromEntries(WIDGET_FIELDS.flatMap((k) => (w[k] === undefined || w[k] === null ? [] : [[k, w[k]]])))));
  }
  return out;
}

const dashboard: SetupKind = {
  kind: 'dashboard',
  module: 'reporting',
  label: 'dashboard',
  check: (d) =>
    isObject(d) && Array.isArray(d['widgets']) && (d['name'] === undefined || typeof d['name'] === 'string')
      ? null
      : 'A dashboard is { "widgets": [{ "type", "title", "metric", "period", ... }] }.',
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ dashboards: Listed[] }>('dashboards.list', {}, 'list')).dashboards.map((d) => ({ id: d.id, name: d.name }));
  },
  async export(c, id) {
    const d = await c.call<DashboardOut>('dashboards.export', { id }, `export:${id}`);
    return { kind: 'dashboard', sourceId: d.id, name: d.name, definition: json({ widgets: d.widgets }), refs: [], bindings: [] };
  },
  async create(c, name, d) {
    const made = await c.call<DashboardOut>('dashboards.create', { name, widgets: widgetsOf(d) }, `create:${name}`);
    await c.call('dashboards.share', { id: made.id, wholeSubAccount: 'view' }, `share:${made.id}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  async replace(c, id, name, d) {
    const made = await c.call<DashboardOut>('dashboards.update', { id, name, widgets: widgetsOf(d) }, `update:${id}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  differences: fieldDifferences,
};

interface AgentOut {
  id: string;
  name: string;
  status: string;
  liveVersion: number | null;
  knowledgeBaseIds: string[];
  calendarIds: string[];
  workflowIds: string[];
  handoff: { userId: string | null; agentIds: string[] };
  [part: string]: unknown;
}

interface KnowledgeExport {
  id: string;
  name: string;
  sources: Record<string, unknown>[];
  tables: { name: string; csv: string }[];
}

const AGENT_PARTS = [
  'greeting', 'instructions', 'model', 'tools', 'calendarIds', 'workflowIds', 'httpActions', 'textActions', 'settableFields', 'settableTags', 'visibleFields',
  'choices', 'workingHours', 'outsideHours', 'mode', 'followUps', 'knowledgeBaseIds', 'knowledgeOnly',
] as const;

const VOICE_PARTS = [
  'on', 'voiceId', 'languages', 'otherLanguages', 'interruptions', 'silence', 'recording', 'transcripts', 'aiNotice', 'maxMinutes', 'voicemail', 'engine', 'hearing', 'brain',
  'elevenVoiceId', 'testDirection', 'flow',
] as const;

async function placeVoice(c: SetupCaller, id: string, d: Record<string, unknown>): Promise<void> {
  const voice = d['voice'];
  if (!isObject(voice)) return;
  const input: Record<string, unknown> = { id };
  for (const part of VOICE_PARTS) if (voice[part] !== undefined) input[part] = voice[part];
  for (const part of ['engine', 'hearing', 'brain'] as const) input[part] = voice[part] ?? null;
  input['otherLanguages'] = voice['otherLanguages'] ?? [];
  await c.call('live-ai-agents.voice.set', input, `voice:${id}`);
}

async function existingIn(c: SetupCaller, tool: string, ids: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const id of ids) {
    try {
      await c.call(tool, { id }, `exists:${tool}:${id}`);
      out.add(id);
    } catch {
    }
  }
  return out;
}

async function placedAgent(c: SetupCaller, d: JsonObject, at: Placement): Promise<{ input: Record<string, unknown>; parts: Record<string, string>; needs: { kind: string; name: string; detail: string }[] }> {
  const parts: Record<string, string> = {};
  const bases = Array.isArray(d['knowledgeBases']) ? (d['knowledgeBases'] as unknown[]).filter(isObject) : [];
  const kbIds = new Map<string, string>();
  for (const kb of bases) {
    const sourceId = str(kb['id']) ?? '';
    const before = at.parts[`kb:${sourceId}`] ?? at.ids.get(idKey('knowledge-base', sourceId)) ?? sourceId;
    if (before !== undefined && (await existingIn(c, 'knowledge-bases.get', [before])).has(before)) {
      kbIds.set(sourceId, before);
      parts[`kb:${sourceId}`] = before;
      continue;
    }
    const definition = { sources: Array.isArray(kb['sources']) ? kb['sources'] : [], tables: Array.isArray(kb['tables']) ? (kb['tables'] as unknown[]).filter(isObject) : [] };
    const made = await c.call<{ id: string }>('knowledge-bases.copy', { name: str(kb['name']) ?? 'Knowledge base', definition }, `kb:${sourceId}`);
    kbIds.set(sourceId, made.id);
    parts[`kb:${sourceId}`] = made.id;
  }
  const mapped = (kind: string, list: unknown) => (Array.isArray(list) ? list.filter((v): v is string => typeof v === 'string').map((id) => at.ids.get(idKey(kind, id)) ?? id) : []);
  const calendars = mapped('calendar', d['calendarIds']);
  const workflows = mapped('workflow', d['workflowIds']);
  const haveCalendars = await existingIn(c, 'calendars.get', calendars);
  const haveWorkflows = await existingIn(c, 'workflows.get', workflows);
  const needs = [
    ...calendars.filter((id) => !haveCalendars.has(id)).map((id) => ({ kind: 'calendar', name: id, detail: 'Choose which Calendar this agent books into here.' })),
    ...workflows.filter((id) => !haveWorkflows.has(id)).map((id) => ({ kind: 'workflow', name: id, detail: 'Choose which workflow this agent enrols Contacts in here.' })),
  ];
  const input: Record<string, unknown> = {};
  for (const part of AGENT_PARTS) if (part in d && !(part === 'knowledgeOnly' && d[part] === null)) input[part] = d[part];
  input['calendarIds'] = calendars.filter((id) => haveCalendars.has(id));
  input['workflowIds'] = workflows.filter((id) => haveWorkflows.has(id));
  input['knowledgeBaseIds'] = (Array.isArray(d['knowledgeBaseIds']) ? (d['knowledgeBaseIds'] as unknown[]) : []).filter((id): id is string => typeof id === 'string').map((id) => kbIds.get(id) ?? id);
  return { input, parts, needs };
}

const liveAgent: SetupKind = {
  kind: 'live-ai-agent',
  module: 'ai',
  label: 'AI agent',
  ownRight: true,
  partOverrides: true,
  tellsCopies: (d) => (isObject(d['instructions']) && holds(d['instructions']['prompt'])) || holds(d['knowledgeBases']),
  check: (d) => (isObject(d) && isObject(d['instructions']) ? null : 'A Live AI agent is its definition, as live-ai-agents.get answers it, with { "instructions": { "prompt" } }.'),
  bindingsOf: () => [],
  async list(c) {
    return (await c.call<{ agents: AgentOut[] }>('live-ai-agents.list', { limit: 200 }, 'list')).agents.map((a) => ({ id: a.id, name: a.name }));
  },
  async export(c, id) {
    const a = await c.call<AgentOut>('live-ai-agents.get', { id }, `get:${id}`);
    const definition: Record<string, unknown> = {};
    for (const part of AGENT_PARTS) definition[part] = a[part] ?? null;
    definition['voice'] = a['voice'] ?? null;
    const knowledgeBases: KnowledgeExport[] = [];
    for (const kb of a.knowledgeBaseIds) knowledgeBases.push(await c.call<KnowledgeExport>('knowledge-bases.export', { id: kb }, `kb:${kb}`));
    definition['knowledgeBases'] = knowledgeBases;
    definition['publish'] = a.liveVersion !== null;
    const refs: Ref[] = [...a.calendarIds.map((cid) => ({ kind: 'calendar', id: cid })), ...a.workflowIds.map((wid) => ({ kind: 'workflow', id: wid }))];
    return { kind: 'live-ai-agent', sourceId: a.id, name: a.name, definition: json(definition), refs, bindings: [] };
  },
  async create(c, name, d, at) {
    const { input, parts, needs } = await placedAgent(c, d, at);
    const made = await c.call<AgentOut>('live-ai-agents.create', { name, ...input, ...(needs.length ? { needs } : {}) }, `create:${name}`);
    await placeVoice(c, made.id, d);
    if (d['publish'] === true && needs.length === 0) await c.call('live-ai-agents.publish', { id: made.id }, `publish:${made.id}`);
    return { id: made.id, enabled: needs.length === 0, parts };
  },
  async replace(c, id, name, d, at) {
    const { input, parts, needs } = await placedAgent(c, d, at);
    await c.call('live-ai-agents.update', { id, name, ...input }, `update:${id}`);
    await placeVoice(c, id, d);
    if (d['publish'] === true && needs.length === 0) await c.call('live-ai-agents.publish', { id }, `publish:${id}`);
    return { id, enabled: needs.length === 0, parts };
  },
  differences: fieldDifferences,
};

const SITE_TYPES = ['website', 'funnel', 'store', 'webinar', 'blog'];

interface SiteListed {
  id: string;
  name: string;
  type: string;
}

interface SiteExport {
  name: string;
  type: string;
  files: Record<string, string>;
  forms: { id: string; kind: string; name: string; draft: unknown }[];
}

interface BackendOut {
  linkToContacts: boolean;
  tables: { name: string; fields: { name: string; type: string }[]; access: string }[];
  functions: { name: string; preview: { source: string; hosts: string[] } | null; live: { source: string; hosts: string[] } | null }[];
}

function backendDefinition(b: BackendOut): JsonObject {
  return json({
    linkToContacts: b.linkToContacts,
    tables: b.tables.map((t) => ({ name: t.name, fields: t.fields.map((f) => ({ name: f.name, type: f.type })), access: t.access })),
    functions: b.functions.flatMap((f) => {
      const copy = f.live ?? f.preview;
      return copy === null ? [] : [{ name: f.name, source: copy.source, hosts: copy.hosts }];
    }),
  });
}

async function placeBackend(c: SetupCaller, projectId: string, backend: unknown): Promise<void> {
  if (!isObject(backend)) return;
  const tables = Array.isArray(backend['tables']) ? backend['tables'] : [];
  const functions = Array.isArray(backend['functions']) ? backend['functions'].filter(isObject) : [];
  if (tables.length > 0) await c.call('sites.backend.tables.define', { projectId, tables, linkToContacts: backend['linkToContacts'] === true }, `backend:${projectId}`);
  for (const f of functions) {
    const name = str(f['name']);
    if (name === null) continue;
    await c.call('sites.backend.functions.deploy', { projectId, name, source: str(f['source']) ?? '', hosts: Array.isArray(f['hosts']) ? f['hosts'] : [] }, `function:${projectId}:${name}`);
  }
}

function siteDifferences(current: JsonObject, wanted: JsonObject): Change[] {
  const out: Change[] = [];
  const filesOf = (d: JsonObject) => {
    const site = isObject(d['site']) ? d['site'] : {};
    return isObject(site['files']) ? site['files'] : {};
  };
  const now = filesOf(current);
  const then = filesOf(wanted);
  for (const path of [...new Set([...Object.keys(now), ...Object.keys(then)])].sort()) {
    if (canonical(now[path]) === canonical(then[path])) continue;
    out.push({ path: `site.files.${path}`, description: then[path] === undefined ? `${path} is removed` : now[path] === undefined ? `${path} is added back` : `${path} goes back to the shared version` });
  }
  const backendOf = (d: JsonObject) => (isObject(d['backend']) ? d['backend'] : {});
  for (const part of ['linkToContacts', 'tables', 'functions']) {
    if (canonical(backendOf(current)[part]) === canonical(backendOf(wanted)[part])) continue;
    out.push({ path: `backend.${part}`, description: `The backend's ${part === 'linkToContacts' ? 'link to Contacts' : part} goes back to the shared ones` });
  }
  return out;
}

interface SiteCopied {
  id: string;
  warnings?: string[];
}

const siteMade = (made: SiteCopied): Made => ({ id: made.id, enabled: true, parts: {}, ...(made.warnings !== undefined && made.warnings.length > 0 ? { warnings: made.warnings } : {}) });

const site: SetupKind = {
  kind: 'site',
  module: 'sites',
  label: 'site',
  check: (d) => {
    const s = isObject(d) && isObject(d['site']) ? d['site'] : null;
    if (s === null || typeof s['type'] !== 'string' || !SITE_TYPES.includes(s['type']) || !isObject(s['files'])) return `A site is { "site": { "type": one of ${SITE_TYPES.join(', ')}, "files": { "<path>": "<content>" }, "forms": [...] }, "backend": { "tables", "functions", "linkToContacts" } }.`;
    return null;
  },
  bindingsOf: () => [],
  tellsCopies: (d) => isObject(d['site']) && holds(d['site']['files']),
  async list(c) {
    const out: Listed[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page++) {
      const got: { projects: SiteListed[]; cursor: string | null } = await c.call('sites.projects.list', plain({ limit: 200, cursor: cursor ?? undefined }), `list:${page}`);
      for (const p of got.projects) if (SITE_TYPES.includes(p.type)) out.push({ id: p.id, name: p.name });
      cursor = got.cursor;
      if (cursor === null) break;
    }
    return out;
  },
  async export(c, id) {
    const s = await c.call<SiteExport>('sites.projects.export', { id }, `export:${id}`);
    const backend = await c.call<BackendOut>('sites.backend.get', { projectId: id }, `backend:${id}`);
    const definition = json({ site: { type: s.type, files: s.files, forms: s.forms }, backend: backendDefinition(backend) });
    return { kind: 'site', sourceId: id, name: s.name, definition, refs: [], bindings: [] };
  },
  async create(c, name, d) {
    const made = await c.call<SiteCopied>('sites.projects.copy', { name, definition: d['site'] }, `create:${name}`);
    await placeBackend(c, made.id, d['backend']);
    return siteMade(made);
  },
  async replace(c, id, name, d) {
    const made = await c.call<SiteCopied>('sites.projects.copy', { name, definition: d['site'], into: id }, `replace:${id}`);
    await placeBackend(c, made.id, d['backend']);
    return siteMade(made);
  },
  differences: siteDifferences,
  cardOnly: {
    typeOf: (d) => {
      const s = isObject(d['site']) ? d['site'] : null;
      return s !== null && typeof s['type'] === 'string' ? s['type'] : null;
    },
  },
};

const FORM_MAKERS: Readonly<Record<string, string>> = { form: 'sites.forms.create', survey: 'sites.surveys.create', quiz: 'sites.quizzes.create' };

interface FormListed {
  id: string;
  name: string;
  type: string;
  formId: string | null;
}

function formFields(fields: readonly unknown[]): JsonObject[] {
  const used = new Set<string>();
  return fields.filter(isObject).map((f, i) => {
    let key = str(f['key']);
    if (key === null) {
      const base = (str(f['label']) ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/^[^a-z]+/, '').slice(0, 56) || `field-${i + 1}`;
      key = base;
      for (let n = 2; used.has(key); n++) key = `${base}-${n}`;
    }
    used.add(key);
    return json({ ...f, key });
  });
}

function formInput(d: JsonObject): Record<string, unknown> {
  return plain({
    fields: formFields(Array.isArray(d['fields']) ? d['fields'] : []),
    contactless: typeof d['contactless'] === 'boolean' ? d['contactless'] : undefined,
    css: str(d['css']) ?? undefined,
    opensAt: d['opensAt'] ?? undefined,
    closesAt: d['closesAt'] ?? undefined,
    closedMessage: str(d['closedMessage']) ?? undefined,
    submitText: str(d['submitText']) ?? undefined,
    slides: Array.isArray(d['slides']) ? d['slides'] : undefined,
    scoring: d['scoring'] ?? undefined,
    design: isObject(d['design']) ? d['design'] : undefined,
  });
}

const form: SetupKind = {
  kind: 'form',
  module: 'sites',
  label: 'form',
  check: (d) => {
    if (!isObject(d) || !Array.isArray(d['fields']) || !d['fields'].every((f) => isObject(f) && typeof f['label'] === 'string' && typeof f['type'] === 'string')) {
      return 'A form is { "formKind": "form", "survey" or "quiz" (form when absent), "fields": [{ "label", "type", "key"?, "mapTo"?, ... }], "slides"?, "scoring"?, "css"? }.';
    }
    if (d['formKind'] !== undefined && (typeof d['formKind'] !== 'string' || FORM_MAKERS[d['formKind']] === undefined)) return 'A form\'s formKind is form, survey or quiz.';
    return null;
  },
  bindingsOf: () => [],
  async list(c) {
    const out: Listed[] = [];
    for (const type of Object.keys(FORM_MAKERS)) {
      let cursor: string | null = null;
      for (let page = 0; page < 50; page++) {
        const got: { projects: FormListed[]; cursor: string | null } = await c.call('sites.projects.list', plain({ type, limit: 200, cursor: cursor ?? undefined }), `list:${type}:${page}`);
        for (const p of got.projects) if (p.formId) out.push({ id: p.formId, name: p.name });
        cursor = got.cursor;
        if (cursor === null) break;
      }
    }
    return out;
  },
  async export(c, id) {
    const f = await c.call<JsonObject & { name: string; kind: string }>('sites.forms.get', { id }, `export:${id}`);
    const definition = json({ formKind: f.kind, ...formInput(f) });
    return { kind: 'form', sourceId: id, name: f.name, definition, refs: [], bindings: [] };
  },
  async create(c, name, d) {
    const maker = FORM_MAKERS[str(d['formKind']) ?? 'form'] ?? 'sites.forms.create';
    const made = await c.call<{ id: string }>(maker, { name, ...formInput(d) }, `create:${name}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  async replace(c, id, name, d) {
    const made = await c.call<{ id: string }>('sites.forms.update', { id, name, ...formInput(d) }, `replace:${id}`);
    return { id: made.id, enabled: true, parts: {} };
  },
  differences: fieldDifferences,
};

interface CourseListed {
  id: string;
  name: string;
}

const course: SetupKind = {
  kind: 'course',
  module: 'memberships',
  label: 'course',
  check: (d) => (isObject(d) && typeof d['name'] === 'string' && Array.isArray(d['modules']) ? null : 'A course is { "name", "description", "modules": [{ "key", "name", "release", "lessons": [{ "key", "name", "kind", "body", ... }] }] }, as memberships.courses.export answers it.'),
  bindingsOf: () => [],
  tellsCopies: (d) => holds(d['modules']),
  async list(c) {
    return (await c.call<{ courses: CourseListed[] }>('memberships.courses.list', {}, 'list')).courses.map((x) => ({ id: x.id, name: x.name }));
  },
  async export(c, id) {
    const got = await c.call<{ id: string; definition: JsonObject }>('memberships.courses.export', { id }, `export:${id}`);
    const name = typeof got.definition['name'] === 'string' ? got.definition['name'] : '';
    return { kind: 'course', sourceId: got.id, name, definition: got.definition, refs: [], bindings: [] };
  },
  async create(c, name, d) {
    const made = await c.call<{ id: string; parts: Record<string, string> }>('memberships.courses.copy', { definition: d, name }, `create:${name}`);
    return { id: made.id, enabled: true, parts: made.parts };
  },
  async replace(c, id, name, d) {
    const made = await c.call<{ id: string; parts: Record<string, string> }>('memberships.courses.copy', { definition: d, name, into: id }, `replace:${id}`);
    return { id: made.id, enabled: true, parts: made.parts };
  },
  differences: fieldDifferences,
};

export function partPrints(definition: JsonObject): Record<string, string> {
  return Object.fromEntries(Object.entries(definition).map(([key, value]) => [key, createHash('sha256').update(canonical(value)).digest('hex')]));
}

export const SETUP_KINDS: Readonly<Record<string, SetupKind>> = Object.fromEntries(
  [customField, tag, setting, pipeline, workflow, calendar, role, customValue, aiSkill, liveAgent, projectTemplate, dashboard, campaignTemplate, site, form, course, ...TEMPLATE_KINDS, ...CATALOGUE_KINDS, ...CHAT_REVIEW_KINDS].map((k) => [k.kind, k]),
);

export function setupKind(kind: string): SetupKind | undefined {
  return SETUP_KINDS[kind];
}

export function objectsTouched(subAccountId: string, changes: readonly TouchedChange[]): string[] {
  const out = new Set<string>();
  for (const change of changes) {
    out.add(change.recordId);
    for (const kind of Object.values(SETUP_KINDS)) for (const id of kind.touched?.(subAccountId, change) ?? []) out.add(id);
  }
  return [...out];
}

export const PERMISSION_KINDS: readonly string[] = ['role'];
