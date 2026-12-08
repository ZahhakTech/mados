// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { KINDS, PRINCIPALS, Purpose, RecordKind } from '@mados/record-core';
import { allows, type Role } from '@mados/roles';
import { DueEvent } from '@mados/engine';
import { isNamedTimeZone } from '@mados/shared/local-time';
import { ToolError, kept, linkedCopy, namesId, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { GEMINI_SEARCH_SETTING, GENERAL_SETTINGS, SETTINGS, ownSetting, readSetting, settingDef, settingHere, writeSetting, type SettingDef } from '../settings.ts';
import { create, find, list, save, type PlatformObject } from '../store.ts';
import { BUSINESS_HOURS, BusinessHours, BusinessHoursValue, hoursText, todayIn } from '../business-hours.ts';
import { EXAMPLE_ID, Id, PEOPLE, SETUP, dbOf, forbidden, invalid, notFound, platformTool, roleHere } from '../util.ts';

const sees = (role: Role | null, def: SettingDef) => role !== null && (allows(role, def.module, 'view') || allows(role, def.module, 'manage-settings'));
const changes = (role: Role | null, def: SettingDef) => role !== null && allows(role, def.module, 'manage-settings');

function score(def: SettingDef, query: string): { score: number; matched: string } {
  const q = query.toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const names = [def.name, ...def.aliases];
  let best = { score: 0, matched: '' };
  for (const [i, name] of names.entries()) {
    const n = name.toLowerCase();
    const s = n === q ? 100 : n.includes(q) ? 80 : words.length > 0 && words.every((w) => n.includes(w)) ? 60 : words.some((w) => w.length > 2 && n.includes(w)) ? 20 : 0;
    const weighted = s - (i === 0 ? 0 : 5);
    if (s > 0 && weighted > best.score) best = { score: weighted, matched: name };
  }
  if (best.score === 0 && def.key.includes(q.replace(/\s+/g, '-'))) best = { score: 40, matched: def.key };
  return best;
}

const Locale = z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/);
const RecordLabel = z.object({ kind: z.string(), singular: z.string(), plural: z.string(), locale: z.string() });
type Label = z.infer<typeof RecordLabel>;

const cap = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

function defaultLabels(): Label[] {
  return Object.entries(KINDS).map(([kind, spec]) => ({ kind, singular: cap(spec.word), plural: cap(spec.words), locale: 'en' }));
}

function labelsWith(overrides: unknown): Label[] {
  const own = Array.isArray(overrides) ? (overrides as Label[]) : [];
  const base = defaultLabels();
  for (const label of own) {
    const at = base.findIndex((l) => l.kind === label.kind);
    if (at >= 0) base[at] = label;
    else base.push(label);
  }
  return base;
}

const CUSTOM_VALUE = 'custom-value';
const USAGE_FIND = 'workflows.usage.find';
interface CustomValueData {
  name: string;
  value: string;
}
const CustomValue = z.object({ id: Id, name: z.string(), value: z.string(), reference: z.string(), source: z.enum(['sub-account', 'account']), locked: z.boolean() });

function valueOut(object: PlatformObject<CustomValueData & { locked?: boolean }>, copy: { linked: boolean; locked: boolean; following: boolean } = { linked: false, locked: false, following: false }) {
  return {
    id: object.id,
    name: object.data.name,
    value: object.data.value,
    reference: `{{ custom_values.${object.id} }}`,
    source: object.subAccountId === null || (copy.linked && copy.following) ? ('account' as const) : ('sub-account' as const),
    locked: object.data.locked === true || copy.locked,
  };
}

async function valueShown(context: ToolContext, object: PlatformObject<CustomValueData & { locked?: boolean }>) {
  return valueOut(object, object.subAccountId === null ? undefined : await linkedCopy(context, object.id));
}

async function liveValue(context: ToolContext, id: string, lock = false) {
  const found = await find<CustomValueData & { locked?: boolean }>(dbOf(context), CUSTOM_VALUE, id, { lock });
  if (!found) throw notFound();
  return found;
}

async function refuseName(context: ToolContext, name: string, except: string | null): Promise<void> {
  const clash = await list<CustomValueData>(
    dbOf(context),
    CUSTOM_VALUE,
    `lower(o.data->>'name') = lower($2) AND o.id IS DISTINCT FROM $3::uuid AND o.sub_account_id IS NOT DISTINCT FROM $4::uuid`,
    [name, except, context.tenant.subAccountId],
  );
  if (clash.length > 0) throw invalid('name', `A custom value named "${clash[0]?.data.name ?? name}" already exists. Choose another name.`);
}

const TIME_ZONE = 'general.time-zone';
const CLIENT_FIELDS: Readonly<Record<string, 'timeZone' | 'name'>> = { [TIME_ZONE]: 'timeZone', 'general.business-name': 'name' };
const CLIENT_READ = 'clients.get';
const CLIENT_WRITE = 'clients.update';

async function clientZone(context: ToolContext, key: string = TIME_ZONE): Promise<{ value: string; source: 'sub-account' | 'account'; locked: boolean } | null> {
  const id = context.tenant.subAccountId;
  const field = CLIENT_FIELDS[key];
  if (id === null || field === undefined) return null;
  const read = await context.tools.call(CLIENT_READ, { id });
  if (!read.ok) {
    if (read.error.code === 'unknown_tool') return null;
    throw new ToolError(read.error);
  }
  const client = read.data as { timeZone: string; name: string; locked?: string[] };
  const locked = (client.locked ?? []).includes(field);
  return { value: client[field], source: locked ? 'account' : 'sub-account', locked };
}

async function businessHoursHere(context: ToolContext): Promise<{ hours: BusinessHours | null; text: string | null; source: 'default' | 'sub-account' | 'account' }> {
  const read = await settingHere(context, BUSINESS_HOURS);
  const value = BusinessHoursValue.safeParse(read.value);
  if (read.value === null || !value.success) return { hours: null, text: null, source: read.source };
  const own = (await clientZone(context))?.value ?? (await settingHere(context, TIME_ZONE)).value;
  const timeZone = typeof own === 'string' && own !== '' ? own : 'UTC';
  const hours: BusinessHours = { timeZone, weekly: value.data.weekly, exceptions: value.data.exceptions.map((e) => ({ date: e.date, windows: e.windows, ...(e.name === undefined ? {} : { name: e.name }) })) };
  return { hours, text: hoursText(hours, todayIn(timeZone, context.now())), source: read.source };
}

async function setClientZone(context: ToolContext, key: string, value: string): Promise<boolean> {
  const id = context.tenant.subAccountId;
  const field = CLIENT_FIELDS[key];
  if (id === null || field === undefined) return false;
  const wrote = await context.tools.call(CLIENT_WRITE, { id, [field]: value });
  if (!wrote.ok) {
    if (wrote.error.code === 'unknown_tool') return false;
    throw new ToolError(wrote.error);
  }
  return true;
}

const DATE_FORMATS = ['month-day-year', 'day-month-year', 'year-month-day'];

function generalValue(key: (typeof GENERAL_SETTINGS)[number], raw: string): string {
  const value = raw.trim();
  switch (key) {
    case 'general.time-zone':
      if (!isNamedTimeZone(value)) throw invalid('value', `"${raw}" is not a time zone. Use a name such as Europe/London.`);
      return value;
    case 'general.date-format':
      if (!DATE_FORMATS.includes(value)) throw invalid('value', `Choose one of: ${DATE_FORMATS.join(', ')}.`);
      return value;
    case 'general.number-format':
    case 'general.language':
      if (!Locale.safeParse(value).success) throw invalid('value', `"${raw}" is not a locale. Use one such as en or fr-CA.`);
      return value;
    case 'general.business-name':
      if (value.length > 200) throw invalid('value', 'A business name is at most 200 characters.');
      return value;
  }
}

const RETENTION_KINDS = ['activity-log', 'message-events', 'message-bodies', 'recordings', 'transcripts', 'workflow-history'] as const;
type RetentionKind = (typeof RETENTION_KINDS)[number];
const Keep = z.union([z.number().int().positive(), z.literal('kept')]);
type KeepT = z.infer<typeof Keep>;
const RETENTION: Record<RetentionKind, { default: KeepT; maximum: KeepT; choices: KeepT[] }> = {
  'activity-log': { default: 365, maximum: 730, choices: [90, 180, 365, 730] },
  'message-events': { default: 365, maximum: 730, choices: [90, 180, 365, 730] },
  'message-bodies': { default: 'kept', maximum: 'kept', choices: [90, 180, 365, 730, 'kept'] },
  recordings: { default: 365, maximum: 'kept', choices: [30, 90, 180, 365, 'kept'] },
  transcripts: { default: 365, maximum: 'kept', choices: [30, 90, 180, 365, 'kept'] },
  'workflow-history': { default: 90, maximum: 365, choices: [30, 90, 180, 365] },
};
const Source = z.enum(['default', 'sub-account', 'account']);

const RetentionRow = z.object({
  kind: z.enum(RETENTION_KINDS),
  keep: Keep,
  maximum: Keep,
  choices: z.array(Keep),
  source: z.enum(['default', 'sub-account', 'account']),
  locked: z.boolean(),
});

const RETENTION_REMOVERS: Record<RetentionKind, readonly string[]> = {
  'activity-log': ['activity-log.purge'],
  'message-events': ['conversations.retention.purge', 'email.retention.purge'],
  'message-bodies': ['conversations.retention.purge', 'email.retention.purge'],
  recordings: ['phone.retention.purge', 'conversations.retention.purge'],
  transcripts: ['phone.retention.purge', 'conversations.retention.purge'],
  'workflow-history': ['workflows.history.purge'],
};

const RETENTION_BY: Readonly<Record<string, readonly ('before' | 'keepDays')[]>> = {
  'activity-log.purge': ['keepDays'],
  'conversations.retention.purge': ['before'],
  'email.retention.purge': ['before', 'keepDays'],
  'phone.retention.purge': ['before'],
  'workflows.history.purge': ['before', 'keepDays'],
};

const DAY_MS = 86_400_000;

async function retentionRow(context: ToolContext, kind: RetentionKind) {
  const read = await settingHere(context, `retention.${kind}`);
  const spec = RETENTION[kind];
  const keep = read.source === 'default' ? spec.default : (read.value as KeepT);
  return { kind, keep, maximum: spec.maximum, choices: spec.choices, source: read.source, locked: read.locked };
}

const EU = new Set(['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE']);
const REGIONS = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });

const RuleCountry = z
  .string()
  .trim()
  .toUpperCase()
  .refine((code) => /^[A-Z]{2}$/.test(code) && (code === 'EU' || REGIONS.of(code) !== undefined), 'A country is a two-letter ISO code, such as FR, or EU for its member states.');

const EmailTrackingRule = z.object({ purpose: Purpose.optional(), countries: z.array(RuleCountry).min(1).max(250).optional(), opens: z.boolean().optional(), clicks: z.boolean().optional() });
type EmailTrackingRuleT = z.infer<typeof EmailTrackingRule>;
const Tracking = z.object({ opens: z.boolean(), clicks: z.boolean(), callRecording: z.boolean(), transcription: z.boolean(), emailRules: z.array(EmailTrackingRule).max(50) });
async function trackingHere(context: ToolContext): Promise<z.infer<typeof Tracking>> {
  return (await readSetting(dbOf(context), context.tenant.accountId, context.tenant.subAccountId, 'tracking')).value as z.infer<typeof Tracking>;
}

function covers(rule: EmailTrackingRuleT, purpose: string, country: string | null): boolean {
  if (rule.purpose !== undefined && rule.purpose !== purpose) return false;
  if (rule.countries === undefined) return true;
  return country !== null && rule.countries.some((c) => c === country || (c === 'EU' && EU.has(country)));
}

function tracks(tracking: z.infer<typeof Tracking>, which: 'opens' | 'clicks', purpose: string, country: string | null): boolean {
  return tracking.emailRules.find((rule) => rule[which] !== undefined && covers(rule, purpose, country))?.[which] ?? tracking[which];
}

export const EMAIL_TRACKING = 'tracking.email.get';

export function settingsTools(): AnyTool[] {
  const search = platformTool({
    name: 'settings.search',
    title: 'Find a setting',
    description: 'Finds settings by their name or the other names people use for them, best first. Only settings your Role may view or change are listed; when nothing matches, the page offers the assistant instead.',
    input: z.object({ query: z.string().trim().min(1), limit: z.coerce.number().int().min(1).max(50).optional() }),
    output: z.object({
      results: z.array(z.object({ key: z.string(), name: z.string(), matched: z.string(), area: z.enum(['sub-account', 'account']), path: z.string() })),
      askAssistant: z.boolean(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'settings', action: 'view' },
    examples: [{ query: 'time zone' }],
    handler: async (input, context) => {
      const role = await roleHere(context);
      const results = SETTINGS.filter((def) => sees(role, def))
        .map((def) => ({ def, ...score(def, input.query) }))
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, input.limit ?? 10)
        .map(({ def, matched }) => ({ key: def.key, name: def.name, matched, area: def.area, path: def.path }));
      return { results, askAssistant: results.length === 0 };
    },
  });

  const get = platformTool({
    name: 'settings.get',
    title: 'Read a setting',
    description: 'Reads one setting by its key: the value in force, who set it (the Sub-account, the Account or the default), whether the Account locked it, and whether you may change it here. A setting each of whose fields follows on its own (tracking, notifications.defaults) also answers sources: who set each field (each Notification kind\'s ways).',
    input: z.object({ key: z.string().min(1) }),
    output: z.object({ key: z.string(), name: z.string(), value: z.unknown(), source: Source, locked: z.boolean(), editable: z.boolean(), sources: z.record(z.string(), z.union([Source, z.record(z.string(), Source)])).optional() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'settings', action: 'view' },
    examples: [{ key: 'general.time-zone' }],
    includes: [CLIENT_READ],
    handler: async (input, context) => {
      const def = settingDef(input.key);
      if (!def) throw notFound();
      const role = await roleHere(context);
      if (def.everyTool !== true && !sees(role, def)) throw forbidden(`Your Role may not view ${def.name}.`);
      const read = (await clientZone(context, def.key)) ?? (await settingHere(context, def.key));
      const value = def.key === 'record-labels' ? labelsWith(read.value) : read.value;
      return { key: def.key, name: def.name, value, source: read.source, locked: read.locked, editable: changes(role, def) && !read.locked, ...('sources' in read && read.sources ? { sources: read.sources as Record<string, z.infer<typeof Source> | Record<string, z.infer<typeof Source>>> } : {}) };
    },
  });

  const geminiSearch = platformTool({
    name: 'settings.gemini-search.set',
    title: 'Allow or turn off Gemini web search',
    description: 'Use this to let staff across this Account and its Sub-accounts send assistant web searches to Google, or turn that access off. Google keeps derived queries and supplied context for up to three days. Each Sub-account also needs web search enabled.',
    input: z.object({ enabled: z.boolean() }),
    output: z.object({ enabled: z.boolean() }),
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'account',
    principals: PEOPLE,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ enabled: false }],
    handler: async (input, context) => {
      await writeSetting(context, GEMINI_SEARCH_SETTING, input.enabled);
      return { enabled: input.enabled };
    },
  });

  const labels = platformTool({
    name: 'settings.record-labels.set',
    title: 'Rename a kind of Record',
    description: "Renames a kind of Record in this Sub-account, such as Opportunities to Deals. Only the words people see change; tools and API fields keep their names. A name another kind has is refused.",
    input: z.object({ kind: RecordKind, singular: z.string().trim().min(1), plural: z.string().trim().min(1), locale: Locale.optional() }),
    output: z.object({ labels: z.array(RecordLabel) }),
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'sub-account',
    copy: SETUP,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ kind: 'opportunity', singular: 'Deal', plural: 'Deals' }, { kind: 'task', singular: 'Job', plural: 'Jobs' }, { kind: 'opportunity', singular: 'Lead deal', plural: 'Lead deals' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const read = await readSetting(db, context.tenant.accountId, context.tenant.subAccountId, 'record-labels');
      const current = labelsWith(read.value);
      for (const other of current) {
        if (other.kind === input.kind) continue;
        for (const path of ['singular', 'plural'] as const) {
          const word = input[path].toLowerCase();
          if (other.singular.toLowerCase() === word || other.plural.toLowerCase() === word) {
            throw invalid(path, `"${input[path]}" is taken: it is the name of ${other.plural} (${other.kind}). Choose another name.`);
          }
        }
      }
      const own = (Array.isArray(read.value) && read.source === 'sub-account' ? (read.value as Label[]) : []).filter((l) => l.kind !== input.kind);
      const isDefault = defaultLabels().find((l) => l.kind === input.kind);
      const next: Label = { kind: input.kind, singular: input.singular, plural: input.plural, locale: input.locale ?? 'en' };
      const value = isDefault && isDefault.singular === next.singular && isDefault.plural === next.plural && next.locale === 'en' ? own : [...own, next];
      await writeSetting(context, 'record-labels', value);
      return { labels: labelsWith(value) };
    },
  });

  const valueCreate = platformTool({
    name: 'custom-values.create',
    title: 'Add a custom value',
    description: 'Adds a custom value to this Sub-account, such as opening hours. Messages, pages, workflows and agent instructions insert it by its reference, which names its id, so renaming it keeps every use.',
    input: z.object({ name: z.string().trim().min(1), value: z.string() }),
    output: CustomValue,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'sub-account',
    copy: SETUP,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ name: 'opening hours', value: '9 to 17' }],
    handler: async (input, context) => {
      await refuseName(context, input.name, null);
      return valueOut(await create<CustomValueData>(context, { kind: CUSTOM_VALUE, data: { name: input.name, value: input.value } }));
    },
  });

  const valueUpdate = platformTool({
    name: 'custom-values.update',
    title: 'Change a custom value',
    description: 'Changes a custom value’s name or value. Everything that inserts it shows the new value. A value the Account locked cannot be changed here.',
    input: z.object({ id: namesId({ read: 'custom-values.get' }), name: z.string().trim().min(1).optional(), value: z.string().optional() }),
    output: CustomValue,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'sub-account',
    copy: SETUP,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID, value: '8 to 16' }],
    handler: async (input, context) => {
      const found = await liveValue(context, input.id, true);
      if (found.subAccountId === null || found.data.locked === true) throw forbidden('The Account set this value, so it cannot be changed here.');
      if (input.name !== undefined && input.name.toLowerCase() !== found.data.name.toLowerCase()) await refuseName(context, input.name, found.id);
      const next = { ...found.data, name: input.name ?? found.data.name, value: input.value ?? found.data.value };
      const saved = await save(context, found, next);
      return saved === found ? kept(context, valueOut(saved)) : valueOut(saved);
    },
  });

  const valueDelete = platformTool({
    name: 'custom-values.delete',
    title: 'Delete a custom value',
    description: 'Deletes a custom value from this Sub-account. A value in use cannot be deleted until its uses are removed; the refusal lists them. Undo brings it back.',
    input: z.object({ id: Id }),
    output: CustomValue,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'sub-account',
    copy: SETUP,
    permission: { module: 'settings', action: 'manage-settings' },
    includes: [USAGE_FIND],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const found = await liveValue(context, input.id, true);
      if (found.subAccountId === null) throw forbidden('The Account set this value, so it cannot be deleted here.');
      const used = await context.tools.call(USAGE_FIND, { kind: 'custom-value', ref: found.id });
      const workflows = used.ok ? [...new Set((used.data as { uses: { workflowName: string }[] }).uses.map((u) => u.workflowName))] : [];
      if (workflows.length > 0) {
        throw invalid('id', `'${found.data.name}' is used in ${workflows.length === 1 ? 'the workflow' : 'the workflows'} ${workflows.map((w) => `'${w}'`).join(', ')}. Remove it there first, then delete it.`);
      }
      return valueOut(await save(context, found, found.data, { deleted: true }));
    },
  });

  const valueGet = platformTool({
    name: 'custom-values.get',
    title: 'Read a custom value',
    description: 'Reads one custom value: its name, value, reference and whether the Account set it.',
    input: z.object({ id: Id }),
    output: CustomValue,
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    permission: { module: 'settings', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => valueShown(context, await liveValue(context, input.id)),
  });

  const valueList = platformTool({
    name: 'custom-values.list',
    title: 'List custom values',
    description: "Lists this Sub-account's custom values, its own and those the Account set, and its business hours in words (businessHours, null while none are set), which the merge field {{business.hours}} fills.",
    input: z.object({}),
    output: z.object({ customValues: z.array(CustomValue), businessHours: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    permission: { module: 'settings', action: 'view' },
    examples: [{}],
    includes: [CLIENT_READ],
    handler: async (_input, context) => {
      const values = await list<CustomValueData>(dbOf(context), CUSTOM_VALUE);
      const customValues = [];
      for (const value of values) customValues.push(await valueShown(context, value));
      return { customValues, businessHours: (await businessHoursHere(context)).text };
    },
  });

  const retentionGet = platformTool({
    name: 'retention.get',
    title: 'Read retention settings',
    description: 'How long each kind of data is kept here, the choices, the platform maximum and who set it.',
    input: z.object({}),
    output: z.object({ settings: z.array(RetentionRow) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'settings', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const settings = [];
      for (const kind of RETENTION_KINDS) settings.push(await retentionRow(context, kind));
      return { settings };
    },
  });

  const retentionSet = platformTool({
    name: 'retention.set',
    title: 'Choose how long data is kept',
    description: 'Sets how long one kind of data is kept, from its choices and never past the platform maximum. Data older than that is deleted by the nightly run.',
    input: z.object({ kind: z.enum(RETENTION_KINDS), keep: Keep }),
    output: RetentionRow,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    copy: SETUP,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ kind: 'activity-log', keep: 180 }, { kind: 'recordings', keep: 90 }, { kind: 'workflow-history', keep: 30 }, { kind: 'activity-log', keep: 90 }],
    handler: async (input, context) => {
      const spec = RETENTION[input.kind];
      const over = spec.maximum !== 'kept' && (input.keep === 'kept' || input.keep > spec.maximum);
      if (over) throw invalid('keep', `That is longer than the platform maximum: ${input.kind} is kept at most ${String(spec.maximum)} days.`);
      if (!spec.choices.includes(input.keep)) throw invalid('keep', `Choose one of: ${spec.choices.map(String).join(', ')}.`);
      await writeSetting(context, `retention.${input.kind}`, input.keep);
      return retentionRow(context, input.kind);
    },
  });

  const trackingSet = platformTool({
    name: 'tracking.set',
    title: 'Choose tracking and recording',
    description:
      'Turns email open and click tracking, call recording and transcription on or off here. emailRules, in order, choose open and click tracking for some email only: by Purpose, and by the recipient\'s country (ISO codes, or EU for its member states); the first rule that covers an email and names opens or clicks decides it. The Account sets them for its Sub-accounts, and a Sub-account may change its own unless the Account locked them.',
    input: Tracking.partial(),
    output: Tracking,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    copy: SETUP,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [
      { opens: false },
      { opens: true },
      { clicks: false },
      { clicks: true },
      { callRecording: true },
      { callRecording: false },
      { transcription: true },
      { transcription: false },
      { emailRules: [{ purpose: 'marketing', countries: ['EU'], opens: false }] },
      { emailRules: [] },
    ],
    handler: async (input, context) => {
      const own = await ownSetting(dbOf(context), context.tenant.accountId, context.tenant.subAccountId, 'tracking');
      const given = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
      await writeSetting(context, 'tracking', { ...(own !== null && typeof own === 'object' ? own : {}), ...given });
      return trackingHere(context);
    },
  });

  const emailTracking = platformTool({
    name: EMAIL_TRACKING,
    title: 'Read the tracking of an email',
    description:
      "Whether an email of a Purpose to a recipient in a country (none when it is not known) carries open and click tracking here: the first email rule that covers it and says so, else the open and click choice. Only Email's send asks it, once for each recipient's country.",
    input: z.object({ purpose: Purpose, country: z.string().regex(/^[A-Z]{2}$/).optional() }),
    output: z.object({ opens: z.boolean(), clicks: z.boolean() }),
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    principals: PRINCIPALS,
    nestedIn: ['email.send'],
    permission: { module: 'settings', action: 'view' },
    examples: [{ purpose: 'marketing', country: 'FR' }, { purpose: 'marketing' }],
    handler: async (input, context) => {
      const tracking = await trackingHere(context);
      const country = input.country ?? null;
      return { opens: tracks(tracking, 'opens', input.purpose, country), clicks: tracks(tracking, 'clicks', input.purpose, country) };
    },
  });

  const generalSet = platformTool({
    name: 'settings.general.set',
    title: 'Change a general setting',
    description:
      "Changes one of the General and Business profile settings here: the time zone (an IANA name such as Europe/London), the date format (month-day-year, day-month-year or year-month-day; never set, a Sub-account's is the one its country writes), the number format and language (a locale such as en or fr-CA), or the business name. A setting the Account locked cannot be changed here.",
    input: z.object({ key: z.enum(GENERAL_SETTINGS), value: z.string() }),
    output: z.object({ key: z.string(), value: z.string(), source: z.enum(['default', 'sub-account', 'account']), locked: z.boolean() }),
    tables: ['platform_objects', 'client_settings', 'sub_accounts'],
    actionClass: 'reversible',
    copy: SETUP,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ key: 'general.date-format', value: 'day-month-year' }, { key: 'general.date-format', value: 'month-day-year' }, { key: 'general.time-zone', value: 'Europe/London' }],
    includes: [CLIENT_READ, CLIENT_WRITE],
    handler: async (input, context) => {
      const value = generalValue(input.key, input.value);
      const held = await clientZone(context, input.key);
      if (held !== null) {
        if (held.value === value) return kept(context, { key: input.key, value, source: held.source, locked: held.locked });
        if (value === '') throw invalid('value', 'A business needs a name.');
        await setClientZone(context, input.key, value);
        const zone = (await clientZone(context, input.key)) ?? held;
        return { key: input.key, value: zone.value, source: zone.source, locked: zone.locked };
      }
      await writeSetting(context, input.key, value);
      const read = await settingHere(context, input.key);
      return { key: input.key, value: String(read.value), source: read.source, locked: read.locked };
    },
  });

  const hoursGet = platformTool({
    name: 'settings.business-hours.get',
    title: 'Read business hours',
    description:
      "This Sub-account's business hours: the open windows per day of the week and the dates that differ (a holiday closed, or other hours), in its time zone, with the same in words (text), and who set them (source: this Sub-account, the Account, or the default). Null while none are set. An AI agent with no working hours of its own keeps these.",
    input: z.object({}),
    output: z.object({ hours: BusinessHours.nullable(), text: z.string().nullable(), source: z.enum(['default', 'sub-account', 'account']) }),
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    permission: { module: 'settings', action: 'view' },
    examples: [{}],
    includes: [CLIENT_READ],
    handler: async (_input, context) => businessHoursHere(context),
  });

  const hoursSet = platformTool({
    name: 'settings.business-hours.set',
    title: 'Set business hours',
    description:
      "Sets this Sub-account's business hours, in its time zone: for each day it opens, one or more windows (opens and closes as HH:MM; closes may be 24:00), a day not listed being closed; and dates that differ (exceptions: a date with no windows is closed all day, such as a holiday, with an optional name). null clears them. AI agents with no working hours of their own keep these, and {{business.hours}} says them in messages and agent briefs.",
    input: z.object({ hours: BusinessHoursValue.nullable() }),
    output: z.object({ hours: BusinessHours.nullable(), text: z.string().nullable(), source: z.enum(['default', 'sub-account', 'account']) }),
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'sub-account',
    copy: SETUP,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [
      { hours: { weekly: (['mon', 'tue', 'wed', 'thu', 'fri'] as const).map((day) => ({ day, windows: [{ opens: '09:00', closes: '17:00' }] })), exceptions: [{ date: '2026-12-25', windows: [], name: 'Christmas Day' }] } },
      { hours: null },
    ],
    includes: [CLIENT_READ],
    handler: async (input, context) => {
      await writeSetting(context, BUSINESS_HOURS, input.hours);
      return businessHoursHere(context);
    },
  });

  const retentionRun = platformTool({
    name: 'retention.run',
    title: 'Remove data past its retention',
    description:
      "For the platform's timers only: once a night, removes this Sub-account's data older than the retention chosen for it (retention.set), each kind through the module that keeps it. A kind kept for good is left alone, and so are an opt-out's minimal record and the financial records the law requires.",
    input: DueEvent,
    output: z.object({ removed: z.array(z.object({ kind: z.enum(RETENTION_KINDS), before: z.string(), count: z.number().int().nonnegative() })) }),
    tables: ['messages', 'email_messages', 'email_events', 'phone.objects', 'activity_log', 'activity_log_lines', 'workflow_enrollments'],
    scope: 'sub-account',
    actionClass: 'irreversible',
    undo: { none: 'What the nightly run removes is gone for good.' },
    principals: ['system'],
    purges: true,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ eventId: EXAMPLE_ID, type: 'privacy.retention-nightly', recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: '2027-02-04T03:00:00.000Z' }],
    handler: async (_input, context) => {
      const { accountId, subAccountId } = context.tenant;
      const removed = [];
      for (const kind of RETENTION_KINDS) {
        const read = await readSetting(dbOf(context), accountId, subAccountId, `retention.${kind}`);
        const keep = read.source === 'default' ? RETENTION[kind].default : (read.value as KeepT);
        if (keep === 'kept') continue;
        const before = new Date(context.now() - keep * DAY_MS).toISOString();
        let count = 0;
        for (const tool of RETENTION_REMOVERS[kind]) {
          const by = RETENTION_BY[tool] ?? ['before'];
          const result = await context.tools.call(tool, { kind, ...(by.includes('before') ? { before } : {}), ...(by.includes('keepDays') ? { keepDays: keep } : {}) });
          if (!result.ok && (result.error.code === 'unknown_tool' || result.error.code === 'not_found')) continue;
          if (!result.ok) throw new ToolError(result.error);
          count += (result.data as { removed: number }).removed;
        }
        removed.push({ kind, before, count });
      }
      if (removed.every((r) => r.count === 0)) return kept(context, { removed });
      context.activity.event({ type: 'retention.removed', schemaVersion: 1, data: { removed } });
      return { removed };
    },
  });

  return [search, get, geminiSearch, labels, valueCreate, valueUpdate, valueDelete, valueGet, valueList, retentionGet, retentionSet, trackingSet, emailTracking, generalSet, hoursGet, hoursSet, retentionRun];
}

export const SETTINGS_OBJECT_KINDS = ['setting', CUSTOM_VALUE];
