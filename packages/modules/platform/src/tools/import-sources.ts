// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { ToolError, kept, uuidv7, type AnyTool, type ToolContext, type ToolErrorBody } from '@mados/tools';
import * as z from 'zod';
import { IMPORT_FINISHED, IMPORT_KIND, type ApiImport, type ImportData, type ImportPlan, type KindCount } from '../imports.ts';
import {
  SOURCES,
  SOURCE_FIELD_TYPES,
  SOURCE_KEYS,
  SOURCE_KINDS,
  SOURCE_TITLES,
  SourceRefusal,
  SourceUnavailable,
  type ImportSources,
  type SourceAddress,
  type SourceAppointment,
  type SourceCompany,
  type SourceContact,
  type SourceCredential,
  type SourceKind,
  type SourceNote,
  type SourceObject,
  type SourceOpportunity,
  type SourcePage,
  type SourceRef,
  type SourceSetup,
  type SourceTask,
} from '../sources/port.ts';
import { create, findHere, list, save, type PlatformObject } from '../store.ts';
import { EXAMPLE_ID, Id, Instant, actingUser, dbOf, invalid, notFound, platformTool, rows } from '../util.ts';
import { Import, importOut, type ImportOut } from './import-out.ts';

export const EXAMPLE_SOURCE_KEY = `pat-na1-${'00000000-0000-0000-0000-000000000000'}`;

export const CONNECTION_KIND = 'import-connection';
const KEY_PURPOSE = 'platform.import-source-key';
export const RESUME_TOOL = 'imports.resume';
const RESUME_DUE = 'platform.import.resume-due';
const STARTED = 'platform.import.started';
const MAX_PROBLEMS = 200;
const MAX_NOTES = 20;
const MAX_FAILURES = 5;
const BULK_CHUNK = 10_000;

export const RUN_CALLS = [
  'contacts.list',
  'contacts.create',
  'contacts.update',
  'records.tags.add',
  'consent.withdraw',
  'companies.create',
  'companies.update',
  'companies.list',
  'companies.contacts.link',
  'companies.settings.get',
  'records.link-labels.list',
  'records.links.add',
  'opportunities.create',
  'opportunities.update',
  'opportunities.move',
  'opportunities.status.set',
  'calendars.history.add',
  'records.notes.create',
  'records.notes.update',
  'tasks.statuses.get',
  'tasks.create',
  'tasks.update',
] as const;
const SETUP_READS = ['users.list', 'custom-fields.list', 'pipelines.list', 'calendars.list', 'custom-values.list', 'records.link-labels.list'] as const;
const START_CALLS = ['custom-fields.create', 'pipelines.create', 'calendars.create', 'custom-values.create', 'records.link-labels.create'] as const;
export const REMOVE_CALLS = ['calendars.history.remove', 'records.notes.delete', 'pipelines.delete', 'records.bulk.start', 'calendars.delete', 'custom-fields.delete', 'custom-values.delete'] as const;

export interface ConnectionData {
  source: (typeof SOURCES)[number];
  business: { id: string; name: string };
  parentId: string | null;
  secretId: string | null;
  lastFour: string;
  status: 'connected' | 'refused' | 'disconnected';
  problem: string | null;
  connectedBy: string | null;
  connectedAt: string;
}

const Connection = z.object({
  id: Id,
  source: z.enum(SOURCES),
  title: z.string(),
  business: z.object({ id: z.string(), name: z.string() }),
  parentId: z.string().nullable(),
  lastFour: z.string(),
  status: z.enum(['connected', 'refused', 'disconnected']),
  problem: z.string().nullable(),
  connectedBy: Id.nullable(),
  connectedAt: Instant,
});

function connectionOut(c: PlatformObject<ConnectionData>): z.output<typeof Connection> {
  const d = c.data;
  return { id: c.id, source: d.source, title: SOURCE_TITLES[d.source], business: d.business, parentId: d.parentId, lastFour: d.lastFour, status: d.status, problem: d.problem, connectedBy: d.connectedBy, connectedAt: d.connectedAt };
}

function credentialOf(c: ConnectionData, token: string): SourceCredential {
  return { token, businessId: c.business.id, ...(c.parentId === null ? {} : { parentId: c.parentId }) };
}

type Asked<T> = { ok: true; value: T } | { ok: false; unavailable: true; reason: string; retryAfterMs: number } | { ok: false; unavailable: false; reason: string; refused: boolean };

async function ask<T>(work: () => Promise<T>): Promise<Asked<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof SourceUnavailable) return { ok: false, unavailable: true, reason: error.message, retryAfterMs: error.retryAfterMs };
    if (error instanceof SourceRefusal) return { ok: false, unavailable: false, reason: error.message, refused: true };
    return { ok: false, unavailable: false, reason: error instanceof Error ? error.message : String(error), refused: false };
  }
}

async function connected(context: ToolContext, id: string): Promise<{ conn: PlatformObject<ConnectionData>; token: string }> {
  const conn = await findHere<ConnectionData>(context, CONNECTION_KIND, id);
  if (!conn) throw notFound();
  const token = conn.data.secretId === null ? null : await secrets.get(dbOf(context), conn.data.secretId, KEY_PURPOSE);
  if (token === null) throw invalid('connectionId', `${SOURCE_TITLES[conn.data.source]} is disconnected here: connect it again first.`);
  return { conn, token };
}

interface Ours {
  users: { id: string; email: string }[];
  fields: { id: string; key: string; kind: string; name: string; type: string; options: string[] }[];
  pipelines: { id: string; name: string; stages: { id: string; name: string }[] }[];
  calendars: { id: string; name: string }[];
  customValues: { id: string; name: string }[];
}

async function read(context: ToolContext, name: string, input: unknown, key: string): Promise<Record<string, unknown>> {
  const result = await context.tools.call(name, input, { key });
  if (!result.ok) throw new ToolError({ ...result.error, message: `${name}: ${result.error.message}` });
  return (result.data ?? {}) as Record<string, unknown>;
}

const listOf = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

async function setupMade(context: ToolContext, api: ApiImport, name: string, input: unknown, key: string, what: string): Promise<Record<string, unknown>> {
  const result = await context.tools.call(name, input, { key });
  if (result.ok) return (result.data ?? {}) as Record<string, unknown>;
  noteOn(api, `${what} could not be made here, so it was left out: ${result.error.message}`);
  return {};
}

async function readOurs(context: ToolContext): Promise<Ours> {
  const users: Ours['users'] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const listed = await read(context, 'users.list', { limit: 200, ...(cursor === null ? {} : { cursor }) }, `users-${page}`);
    for (const u of listOf<{ id: string; email: string; status: string }>(listed['users'])) if (u.status === 'active') users.push({ id: u.id, email: u.email.toLowerCase() });
    cursor = typeof listed['cursor'] === 'string' ? listed['cursor'] : null;
    if (cursor === null) break;
  }
  const fields: Ours['fields'] = [];
  for (const kind of ['contact', 'company', 'opportunity'] as const) {
    for (const field of listOf<Ours['fields'][number]>((await read(context, 'custom-fields.list', { kind }, `fields-${kind}`))['fields'])) fields.push(field);
  }
  return {
    users,
    fields,
    pipelines: listOf<Ours['pipelines'][number]>((await read(context, 'pipelines.list', {}, 'pipelines'))['pipelines']),
    calendars: listOf<Ours['calendars'][number]>((await read(context, 'calendars.list', {}, 'calendars'))['calendars']),
    customValues: listOf<Ours['customValues'][number]>((await read(context, 'custom-values.list', {}, 'custom-values'))['customValues']),
  };
}

const Action = z.enum(['match', 'create', 'skip']);
const Proposal = z.object({
  connection: Connection,
  kinds: z.array(z.object({ kind: z.enum(SOURCE_KINDS), total: z.number().int().nullable() })),
  users: z.array(z.object({ sourceId: z.string(), name: z.string(), email: z.string().nullable(), userId: Id.nullable() })),
  fields: z.array(z.object({ sourceId: z.string(), object: z.enum(['contact', 'company', 'opportunity']), name: z.string(), type: z.enum(SOURCE_FIELD_TYPES), options: z.array(z.string()), action: Action, key: z.string().nullable() })),
  pipelines: z.array(z.object({ sourceId: z.string(), name: z.string(), stages: z.array(z.object({ sourceId: z.string(), name: z.string(), stageId: Id.nullable() })), action: Action, pipelineId: Id.nullable() })),
  calendars: z.array(z.object({ sourceId: z.string(), name: z.string(), action: Action, calendarId: Id.nullable() })),
  customValues: z.array(z.object({ sourceId: z.string(), name: z.string(), value: z.string(), action: Action, customValueId: Id.nullable() })),
});
type ProposalOut = z.output<typeof Proposal>;

const lower = (s: string) => s.trim().toLowerCase();

function propose(conn: PlatformObject<ConnectionData>, setup: SourceSetup, ours: Ours): ProposalOut {
  const userByEmail = new Map(ours.users.map((u) => [u.email, u.id]));
  const pipelines = setup.pipelines.map((p) => {
    const here = ours.pipelines.find((o) => lower(o.name) === lower(p.name));
    const stages = p.stages.map((s) => ({ sourceId: s.id, name: s.name, stageId: here?.stages.find((h) => lower(h.name) === lower(s.name))?.id ?? null }));
    const match = here !== undefined && stages.every((s) => s.stageId !== null);
    return { sourceId: p.id, name: p.name, stages: match ? stages : stages.map((s) => ({ ...s, stageId: null })), action: match ? ('match' as const) : ('create' as const), pipelineId: match ? here.id : null };
  });
  return {
    connection: connectionOut(conn),
    kinds: setup.kinds.map((kind) => ({ kind, total: setup.totals[kind] ?? null })),
    users: setup.users.map((u) => ({ sourceId: u.id, name: u.name, email: u.email, userId: u.email === null ? null : (userByEmail.get(u.email.toLowerCase()) ?? null) })),
    fields: setup.fields.map((f) => {
      const here = ours.fields.find((o) => o.kind === f.object && (lower(o.name) === lower(f.name) || o.key === lower(f.name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')));
      return { sourceId: f.id, object: f.object, name: f.name, type: f.type, options: f.options, action: here ? ('match' as const) : ('create' as const), key: here?.key ?? null };
    }),
    pipelines,
    calendars: setup.calendars.map((c) => {
      const here = ours.calendars.find((o) => lower(o.name) === lower(c.name));
      return { sourceId: c.id, name: c.name, action: here ? ('match' as const) : ('create' as const), calendarId: here?.id ?? null };
    }),
    customValues: setup.customValues.map((v) => {
      const here = ours.customValues.find((o) => lower(o.name) === lower(v.name));
      return { sourceId: v.id, name: v.name, value: v.value, action: here ? ('match' as const) : ('create' as const), customValueId: here?.id ?? null };
    }),
  };
}

interface Link {
  targetId: string;
  madeBy: string | null;
}

async function linksOf(context: ToolContext, api: ApiImport, wanted: readonly { kind: string; sourceId: string }[]): Promise<Map<string, Link>> {
  const out = new Map<string, Link>();
  if (wanted.length === 0) return out;
  const found = await rows<{ kind: string; source_id: string; target_id: string; made_by: string | null }>(
    dbOf(context),
    `SELECT l.kind, l.source_id, l.target_id, l.made_by::text FROM platform_import_links l
       JOIN unnest($4::text[], $5::text[]) AS w(kind, source_id) ON w.kind = l.kind AND w.source_id = l.source_id
      WHERE l.sub_account_id = $1 AND l.account_id = tenancy.account_id() AND l.source = $2 AND l.business_id = $3`,
    [context.tenant.subAccountId, api.sourceName, api.business.id, wanted.map((w) => w.kind), wanted.map((w) => w.sourceId)],
  );
  for (const r of found) out.set(`${r.kind}:${r.source_id}`, { targetId: r.target_id, madeBy: r.made_by });
  return out;
}

async function keepLink(context: ToolContext, api: ApiImport, importId: string, kind: string, sourceId: string, targetId: string, made: boolean): Promise<void> {
  await dbOf(context).query(
    `INSERT INTO platform_import_links (sub_account_id, account_id, source, business_id, kind, source_id, target_id, made_by, last_import)
     VALUES ($1, tenancy.account_id(), $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (sub_account_id, account_id, source, business_id, kind, source_id) DO UPDATE
       SET target_id = EXCLUDED.target_id, last_import = EXCLUDED.last_import,
           made_by = CASE WHEN EXCLUDED.made_by IS NOT NULL THEN EXCLUDED.made_by ELSE platform_import_links.made_by END`,
    [context.tenant.subAccountId, api.sourceName, api.business.id, kind, sourceId.slice(0, 300), targetId, made ? importId : null, importId],
  );
}

class Refused extends Error {
  readonly error: ToolErrorBody;
  constructor(name: string, error: ToolErrorBody) {
    super(error.message);
    this.error = error;
    this.name = `Refused(${name})`;
  }
}
class Skip extends Error {}

interface Run {
  context: ToolContext;
  importId: string;
  api: ApiImport;
  title: string;
  links: Map<string, Link>;
  label?: string | null;
  doneStatus?: string | null;
}

async function call(run: Run, name: string, input: Record<string, unknown>, key: string): Promise<Record<string, unknown>> {
  const result = await run.context.tools.call(name, input, { key });
  if (result.ok) return (result.data ?? {}) as Record<string, unknown>;
  throw new Refused(name, result.error);
}

const LEAVABLE = new Set(['fields', 'phone', 'email', 'address', 'dateOfBirth', 'timeZone', 'city', 'domain', 'value', 'expectedCloseDate', 'dueAt', 'ownerId', 'assigneeIds', 'companyName', 'source', 'lastName', 'tags']);

function noteOn(api: ApiImport, text: string): void {
  if (!api.notes.includes(text) && api.notes.length < MAX_NOTES) api.notes.push(text);
}
const note = (run: Run, text: string): void => noteOn(run.api, text);

async function lenient(run: Run, name: string, input: Record<string, unknown>, key: string, what: string): Promise<Record<string, unknown>> {
  try {
    return await call(run, name, input, key);
  } catch (error) {
    if (!(error instanceof Refused) || error.error.code !== 'invalid_input') throw error;
    const drop = [...new Set((error.error.fields ?? []).map((f) => f.path.split('.')[0] ?? '').filter((k) => k in input && LEAVABLE.has(k)))];
    if (drop.length === 0) throw error;
    note(run, `Some ${what} values ${run.title} held were left out where we could not take them (${drop.join(', ')}): ${error.error.fields?.[0]?.message ?? error.message}`);
    return call(run, name, Object.fromEntries(Object.entries(input).filter(([k]) => !drop.includes(k))), `${key}-again`);
  }
}

const defined = (values: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined && v !== null));

function fieldValue(type: string, raw: unknown): unknown {
  const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : v === null || v === undefined ? '' : JSON.stringify(v));
  const items = (Array.isArray(raw) ? raw.map(text) : [text(raw)]).filter((v) => v.trim() !== '');
  if (items.length === 0) return undefined;
  const first = items[0] ?? '';
  switch (type) {
    case 'number':
    case 'money': {
      const n = Number(first.replace(/[^0-9.-]/g, ''));
      return Number.isFinite(n) ? n : undefined;
    }
    case 'checkbox':
      return ['true', 'yes', '1', 'on', 'checked'].includes(first.trim().toLowerCase());
    case 'date': {
      if (/^\d{4}-\d{2}-\d{2}/.test(first)) return first.slice(0, 10);
      const n = Number(first);
      const at = Number.isFinite(n) && /^\d{10,}$/.test(first) ? n : Date.parse(first);
      return Number.isNaN(at) ? undefined : new Date(at).toISOString().slice(0, 10);
    }
    case 'multiple-choice':
      return items.flatMap((v) => v.split(/[,;]/)).map((v) => v.trim()).filter((v) => v !== '');
    case 'single-choice':
      return first.trim();
    default:
      return items.join(', ').slice(0, 10_000);
  }
}

function fieldsOf(run: Run, values: Record<string, unknown>, object: 'contact' | 'company' | 'opportunity'): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [sourceId, raw] of Object.entries(values)) {
    const target = run.api.plan.fields[sourceId];
    if (!target || target.object !== object) continue;
    const value = fieldValue(target.type, raw);
    if (value !== undefined) out[target.key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function addressOf(a: SourceAddress | null): Record<string, unknown> | undefined {
  if (a === null || a.line1 === null || a.country === null) return undefined;
  return { lines: [a.line1], city: a.city ?? '', region: a.region, postalCode: a.postalCode, country: a.country };
}

const owner = (run: Run, sourceUserId: string | null): string | undefined => (sourceUserId === null ? undefined : (run.api.plan.users[sourceUserId] ?? undefined));
const linked = (run: Run, kind: string, sourceId: string | null): Link | undefined => (sourceId === null ? undefined : run.links.get(`${kind}:${sourceId}`));
const idOf = (data: Record<string, unknown>, path: string): string => {
  const value = path === '' ? data['id'] : (data[path] as Record<string, unknown> | undefined)?.['id'];
  if (typeof value !== 'string') throw new Skip('The module answered no id for it.');
  return value;
};

async function updated(run: Run, link: Link | undefined, name: string, input: Record<string, unknown>, key: string, what: string): Promise<boolean> {
  if (link === undefined) return false;
  try {
    await lenient(run, name, { id: link.targetId, ...input }, key, what);
    return true;
  } catch (error) {
    if (error instanceof Refused && error.error.code === 'not_found') return false;
    throw error;
  }
}

type Outcome = 'made' | 'updated';

async function writeCompany(run: Run, c: SourceCompany): Promise<Outcome> {
  const values = defined({
    name: c.name,
    domain: c.domain ?? undefined,
    phone: c.phone ?? undefined,
    email: c.email ?? undefined,
    city: c.address?.city ?? undefined,
    address: c.address && c.address.line1 !== null ? defined({ lines: [c.address.line1], region: c.address.region, postalCode: c.address.postalCode, country: c.address.country }) : undefined,
    fields: fieldsOf(run, c.fields, 'company'),
  });
  const link = linked(run, 'company', c.id);
  if (await updated(run, link, 'companies.update', values, `company-${c.id}`, 'Company')) {
    await keepLink(run.context, run.api, run.importId, 'company', c.id, link?.targetId ?? '', false);
    return 'updated';
  }
  try {
    const made = await lenient(run, 'companies.create', { ...values, ...defined({ ownerId: owner(run, c.ownerId) }) }, `company-${c.id}-new`, 'Company');
    const id = idOf(made, '');
    await keepLink(run.context, run.api, run.importId, 'company', c.id, id, true);
    run.links.set(`company:${c.id}`, { targetId: id, madeBy: run.importId });
    return 'made';
  } catch (error) {
    if (!(error instanceof Refused) || error.error.code !== 'invalid_input' || !(error.error.fields ?? []).some((f) => f.path === 'domain') || values['domain'] === undefined) throw error;
    const found = await call(run, 'companies.list', { filter: { field: 'domain', op: 'is', value: c.domain ?? '' }, limit: 1 }, `company-${c.id}-find`);
    const first = listOf<{ id: string }>(found['companies'])[0];
    if (!first) throw error;
    await keepLink(run.context, run.api, run.importId, 'company', c.id, first.id, false);
    run.links.set(`company:${c.id}`, { targetId: first.id, madeBy: null });
    return 'updated';
  }
}

async function contactHolding(run: Run, c: SourceContact): Promise<string | null> {
  const any = [...(c.email ? [{ field: 'email', op: 'is', value: c.email.toLowerCase() }] : []), ...(c.phone ? [{ field: 'phone', op: 'is', value: c.phone }] : [])];
  if (any.length === 0) return null;
  const listed = await call(run, 'contacts.list', { filter: { any }, limit: 1, count: false }, `contact-${c.id}-find`);
  return listOf<{ id: string }>(listed['contacts'])[0]?.id ?? null;
}

async function linkCompany(run: Run, contactId: string, c: SourceContact): Promise<void> {
  const company = linked(run, 'company', c.companyId);
  if (company === undefined) return;
  if (run.label === undefined) {
    const settings = await call(run, 'companies.settings.get', {}, 'company-settings').catch((): Record<string, unknown> => ({}));
    const chosen = typeof settings['linkLabelId'] === 'string' ? settings['linkLabelId'] : null;
    const labels = listOf<{ id: string; fromKind: string; toKind: string; automatic: boolean }>((await call(run, 'records.link-labels.list', {}, 'link-labels'))['labels']).filter(
      (l) => [l.fromKind, l.toKind].sort().join() === 'company,contact',
    );
    run.label = labels.find((l) => l.id === chosen)?.id ?? labels.find((l) => l.automatic)?.id ?? labels[0]?.id ?? null;
  }
  if (run.label === null) {
    note(run, 'Contacts were not linked to their Companies: add a link label between Contacts and Companies, then start the import again.');
    return;
  }
  try {
    await call(run, 'records.links.add', { fromId: contactId, toId: company.targetId, labelId: run.label }, `contact-${c.id}-company`);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
  }
}

async function writeContact(run: Run, c: SourceContact): Promise<Outcome> {
  const fields = fieldsOf(run, c.fields, 'contact');
  const own = defined({
    firstName: c.firstName ?? undefined,
    lastName: c.lastName ?? undefined,
    companyName: c.companyName ?? undefined,
    city: c.address?.city ?? undefined,
    address: addressOf(c.address),
    dateOfBirth: c.dateOfBirth ?? undefined,
    timeZone: c.timeZone ?? undefined,
    fields,
  });
  const reach = defined({ email: c.email?.toLowerCase() ?? undefined, phone: c.phone ?? undefined });
  const link = linked(run, 'contact', c.id);
  let id: string | null = null;
  let outcome: Outcome = 'updated';
  let isNew = false;
  if (await updated(run, link, 'contacts.update', { ...own, ...(link?.madeBy ? reach : {}) }, `contact-${c.id}`, 'Contact')) id = link?.targetId ?? null;
  if (id === null) {
    const held = await contactHolding(run, c);
    if (held !== null) {
      await lenient(run, 'contacts.update', { id: held, ...own }, `contact-${c.id}-matched`, 'Contact');
      id = held;
      await keepLink(run.context, run.api, run.importId, 'contact', c.id, held, false);
    } else {
      const made = await lenient(
        run,
        'contacts.create',
        { ...own, ...reach, ...defined({ ownerId: owner(run, c.ownerId), source: c.source ?? `${run.title} import`, tags: c.tags.length > 0 ? c.tags : undefined }) },
        `contact-${c.id}-new`,
        'Contact',
      );
      id = idOf(made, '');
      outcome = 'made';
      isNew = true;
      await keepLink(run.context, run.api, run.importId, 'contact', c.id, id, true);
    }
    run.links.set(`contact:${c.id}`, { targetId: id, madeBy: isNew ? run.importId : null });
  } else await keepLink(run.context, run.api, run.importId, 'contact', c.id, id, false);
  if (!isNew && c.tags.length > 0) await call(run, 'records.tags.add', { recordId: id, tags: c.tags }, `contact-${c.id}-tags`);
  for (const channel of c.dnd.all ? (['all'] as const) : c.dnd.channels) {
    const key = `${c.id}:${channel}`;
    if (run.links.has(`consent:${key}`)) continue;
    try {
      const done = await call(
        run,
        'consent.withdraw',
        { contactId: id, ...(channel === 'all' ? {} : { channel }), method: 'import', note: `Do Not Disturb in ${run.title}, brought by an import` },
        `contact-${c.id}-dnd-${channel}`,
      );
      const entry = (done['entry'] as { id?: unknown } | undefined)?.id;
      await keepLink(run.context, run.api, run.importId, 'consent', key, typeof entry === 'string' ? entry : id, false);
      run.links.set(`consent:${key}`, { targetId: id, madeBy: null });
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      note(run, `A Do Not Disturb ${run.title} recorded could not be kept for a Contact with no ${channel === 'email' ? 'email' : 'phone'}: ${error.message}`);
    }
  }
  if (c.companyId !== null && (isNew || link === undefined)) await linkCompany(run, id, c);
  return outcome;
}

async function writeOpportunity(run: Run, o: SourceOpportunity): Promise<Outcome> {
  const pipeline = run.api.plan.pipelines[o.pipelineId];
  if (!pipeline) throw new Skip('Its pipeline was left out of the import.');
  const stageId = pipeline.stages[o.stageId];
  if (stageId === undefined) throw new Skip('Its stage has no stage here.');
  const contactId = linked(run, 'contact', o.contactId)?.targetId;
  const companyId = linked(run, 'company', o.companyId)?.targetId;
  if (contactId === undefined && companyId === undefined) throw new Skip('Neither its Contact nor its Company was brought.');
  const values = defined({
    name: o.name.slice(0, 300),
    value: o.value === null ? undefined : { amountMicros: Math.round(o.value * 100) * 10_000 },
    ownerId: owner(run, o.ownerId),
    expectedCloseDate: o.closeDate ?? undefined,
    fields: fieldsOf(run, o.fields, 'opportunity'),
  });
  const link = linked(run, 'opportunity', o.id);
  if (link !== undefined && (await updated(run, link, 'opportunities.update', values, `opportunity-${o.id}`, 'Opportunity'))) {
    for (const [name, input] of [
      ['opportunities.move', { id: link.targetId, pipelineId: pipeline.pipelineId, stageId }],
      ['opportunities.status.set', { id: link.targetId, status: o.status }],
    ] as const) {
      try {
        await call(run, name, input, `opportunity-${o.id}-${name}`);
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        note(run, `Some Opportunities brought before kept their stage or status here: ${error.message}`);
      }
    }
    await keepLink(run.context, run.api, run.importId, 'opportunity', o.id, link.targetId, false);
    return 'updated';
  }
  const made = await lenient(
    run,
    'opportunities.create',
    { ...values, pipelineId: pipeline.pipelineId, stageId, status: o.status, ...defined({ contactId, companyId, source: `${run.title} import` }) },
    `opportunity-${o.id}-new`,
    'Opportunity',
  );
  const id = idOf(made, '');
  await keepLink(run.context, run.api, run.importId, 'opportunity', o.id, id, true);
  run.links.set(`opportunity:${o.id}`, { targetId: id, madeBy: run.importId });
  return 'made';
}

async function writeAppointment(run: Run, a: SourceAppointment): Promise<Outcome> {
  const calendarId = run.api.plan.calendars[a.calendarId];
  if (!calendarId) throw new Skip('Its calendar was left out of the import.');
  const contactId = linked(run, 'contact', a.contactId)?.targetId;
  if (contactId === undefined) throw new Skip('Its Contact was not brought.');
  if (linked(run, 'appointment', a.id)) return 'updated';
  const made = await call(
    run,
    'calendars.history.add',
    defined({ calendarId, contactId, startsAt: a.startsAt, endsAt: a.endsAt ?? undefined, title: a.title?.slice(0, 200), status: a.status, externalId: `${run.api.sourceName}:${run.api.business.id}:${a.id}`.slice(0, 200) }),
    `appointment-${a.id}`,
  );
  const id = idOf(made, '');
  await keepLink(run.context, run.api, run.importId, 'appointment', a.id, id, true);
  return 'made';
}

function about(run: Run, refs: readonly SourceRef[]): string[] {
  return [...new Set(refs.flatMap((r) => linked(run, r.kind, r.id)?.targetId ?? []))].slice(0, 100);
}

async function writeNote(run: Run, n: SourceNote): Promise<Outcome> {
  const link = linked(run, 'note', n.id);
  if (await updated(run, link, 'records.notes.update', { body: n.body }, `note-${n.id}`, 'note')) return 'updated';
  const recordIds = about(run, n.about);
  if (recordIds.length === 0) throw new Skip('The Records it is about were not brought.');
  const made = await call(run, 'records.notes.create', { recordIds, body: n.body }, `note-${n.id}-new`);
  const id = idOf(made, '');
  await keepLink(run.context, run.api, run.importId, 'note', n.id, id, true);
  return 'made';
}

async function writeTask(run: Run, t: SourceTask): Promise<Outcome> {
  const values = defined({ title: t.title, description: t.body ?? undefined, dueAt: t.dueAt ?? undefined });
  const link = linked(run, 'task', t.id);
  if (await updated(run, link, 'tasks.update', values, `task-${t.id}`, 'Task')) return 'updated';
  if (t.done && run.doneStatus === undefined) {
    const statuses = await call(run, 'tasks.statuses.get', {}, 'task-statuses');
    run.doneStatus = listOf<{ id: string; done: boolean }>(statuses['statuses']).find((s) => s.done)?.id ?? null;
  }
  const assignee = owner(run, t.ownerId);
  const made = await lenient(
    run,
    'tasks.create',
    { ...values, recordIds: about(run, t.about), ...(assignee ? { assigneeIds: [assignee] } : {}), ...(t.done && run.doneStatus ? { statusId: run.doneStatus } : {}) },
    `task-${t.id}-new`,
    'Task',
  );
  const id = idOf(made, '');
  await keepLink(run.context, run.api, run.importId, 'task', t.id, id, true);
  return 'made';
}

function writeItem(run: Run, item: SourceObject): Promise<Outcome> {
  switch (item.kind) {
    case 'company':
      return writeCompany(run, item);
    case 'contact':
      return writeContact(run, item);
    case 'opportunity':
      return writeOpportunity(run, item);
    case 'appointment':
      return writeAppointment(run, item);
    case 'note':
      return writeNote(run, item);
    case 'task':
      return writeTask(run, item);
  }
}

function wantedFor(items: readonly SourceObject[]): { kind: string; sourceId: string }[] {
  const out: { kind: string; sourceId: string }[] = [];
  const want = (kind: string, id: string | null) => {
    if (id !== null) out.push({ kind, sourceId: id });
  };
  for (const item of items) {
    want(item.kind, item.id);
    switch (item.kind) {
      case 'contact':
        want('company', item.companyId);
        for (const channel of item.dnd.all ? ['all'] : item.dnd.channels) want('consent', `${item.id}:${channel}`);
        break;
      case 'opportunity':
        want('contact', item.contactId);
        want('company', item.companyId);
        break;
      case 'appointment':
        want('contact', item.contactId);
        break;
      case 'note':
      case 'task':
        for (const r of item.about) want(r.kind, r.id);
        break;
      case 'company':
        break;
    }
  }
  return out;
}

const nameOf = (item: SourceObject): string | null => {
  switch (item.kind) {
    case 'contact':
      return [item.firstName, item.lastName].filter((p) => p !== null).join(' ') || item.email || item.phone;
    case 'company':
    case 'opportunity':
      return item.name;
    case 'appointment':
      return item.title;
    case 'task':
      return item.title;
    case 'note':
      return item.body.slice(0, 80);
  }
};

function counted(api: ApiImport, kind: SourceKind, what: keyof KindCount): void {
  const c = api.counts[kind] ?? { made: 0, updated: 0, skipped: 0 };
  c[what] += 1;
  api.counts[kind] = c;
}

function totalsOf(api: ApiImport): { written: number; skipped: number } {
  let written = 0;
  let skipped = 0;
  for (const c of Object.values(api.counts)) {
    written += c.made + c.updated;
    skipped += c.skipped;
  }
  return { written, skipped };
}

const stoppedKey = (importId: string) => `imports:stopped:${importId}`;

async function saveRun(context: ToolContext, imp: PlatformObject<ImportData>, api: ApiImport, status: ImportData['status'], event: { type: 'continued' | 'finished' | 'stopped' | 'waiting'; reason?: string }): Promise<ImportOut> {
  const now = new Date(context.now()).toISOString();
  const { written, skipped } = totalsOf(api);
  const saved = await save<ImportData>(context, imp, { ...imp.data, api, status, written, skipped, ...(status === 'finished' ? { finishedAt: now } : {}) });
  const title = SOURCE_TITLES[api.sourceName];
  if (event.type === 'continued') context.activity.event({ type: 'platform.import.continued', schemaVersion: 1, recordKind: IMPORT_KIND, recordId: imp.id, data: { importId: imp.id } });
  else if (event.type === 'finished') {
    context.activity.event({
      type: IMPORT_FINISHED,
      schemaVersion: 1,
      recordKind: IMPORT_KIND,
      recordId: imp.id,
      data: {
        importId: imp.id,
        ...(saved.data.startedBy === null ? {} : { notify: { userIds: [saved.data.startedBy], title: `Your import from ${title} finished`, body: `${written} Records were brought from ${api.business.name}; ${skipped} were skipped.` } }),
      },
    });
  } else if (event.type === 'stopped') {
    context.activity.event({
      type: 'platform.import.stopped',
      schemaVersion: 1,
      recordKind: IMPORT_KIND,
      recordId: imp.id,
      data: {
        importId: imp.id,
        attention: {
          key: stoppedKey(imp.id),
          kind: 'imports',
          title: `The import from ${title} stopped`,
          detail: `${event.reason ?? ''} Connect ${title} again in Settings, then start the import again: it goes on where it stopped.`.trim(),
          about: { kind: IMPORT_KIND, id: imp.id },
          right: { module: 'settings', action: 'manage-settings' },
        },
      },
    });
  }
  return importOut(context, saved);
}

async function waitFor(context: ToolContext, importId: string, ms: number): Promise<string> {
  const at = new Date(context.now() + Math.max(1000, ms)).toISOString();
  await scheduleEvent(dbOf(context), { key: `imports.resume:${importId}`, type: RESUME_DUE, recordKind: IMPORT_KIND, recordId: importId, data: {}, at, now: context.now(), tool: RESUME_TOOL });
  return at;
}

export async function runFromSource(context: ToolContext, importId: string, sources: ImportSources): Promise<ImportOut> {
  const first = await findHere<ImportData>(context, IMPORT_KIND, importId);
  if (!first) throw notFound();
  const start = first.data.api;
  if (first.data.status !== 'running' || start === undefined || (start.waiting !== null && Date.parse(start.waiting.until) > context.now())) return kept(context, await importOut(context, first));
  const kind = start.kinds[start.phase];
  const conn = await findHere<ConnectionData>(context, CONNECTION_KIND, start.connectionId);
  const token = conn?.data.secretId ? await secrets.get(dbOf(context), conn.data.secretId, KEY_PURPOSE) : null;
  let asked: Asked<SourcePage> | null = null;
  if (kind !== undefined && conn && token !== null) {
    const source = sources[start.sourceName];
    const credential = credentialOf(conn.data, token);
    asked = await context.outside(() => ask(() => source.page(credential, kind, start.cursor)), { again: 'reads' });
  }
  const imp = await findHere<ImportData>(context, IMPORT_KIND, importId, { lock: true });
  if (!imp) throw notFound();
  const was = imp.data.api;
  if (imp.data.status !== 'running' || was === undefined || was.phase !== start.phase || was.cursor !== start.cursor) return kept(context, await importOut(context, imp));
  const api: ApiImport = structuredClone(was);
  if (kind === undefined) return saveRun(context, imp, api, 'finished', { type: 'finished' });
  if (asked === null) {
    api.waiting = null;
    return saveRun(context, imp, api, 'stopped', { type: 'stopped', reason: `${SOURCE_TITLES[api.sourceName]} was disconnected here.` });
  }
  if (!asked.ok) {
    if (asked.unavailable || (!asked.refused && api.failures + 1 < MAX_FAILURES)) {
      api.failures = asked.unavailable ? api.failures : api.failures + 1;
      const until = await waitFor(context, imp.id, asked.unavailable ? asked.retryAfterMs : 60_000 * 2 ** api.failures);
      api.waiting = { reason: asked.reason, until };
      return saveRun(context, imp, api, 'running', { type: 'waiting' });
    }
    api.waiting = null;
    if (asked.refused && conn) await save<ConnectionData>(context, conn, { ...conn.data, status: 'refused', problem: asked.reason });
    return saveRun(context, imp, api, 'stopped', { type: 'stopped', reason: asked.reason });
  }
  api.failures = 0;
  api.waiting = null;
  const page = asked.value;
  const run: Run = { context, importId: imp.id, api, title: SOURCE_TITLES[api.sourceName], links: await linksOf(context, api, wantedFor(page.items)) };
  for (const item of page.items) {
    if (item.kind !== kind) continue;
    try {
      counted(api, kind, await writeItem(run, item));
    } catch (error) {
      if (!(error instanceof Refused) && !(error instanceof Skip)) throw error;
      counted(api, kind, 'skipped');
      if (api.problems.length < MAX_PROBLEMS) api.problems.push({ kind, sourceId: item.id, name: nameOf(item)?.slice(0, 200) ?? null, reason: error.message.slice(0, 1000) });
    }
  }
  if (page.next !== null && page.next !== start.cursor) api.cursor = page.next;
  else {
    api.phase += 1;
    api.cursor = null;
  }
  const finished = api.phase >= api.kinds.length;
  return saveRun(context, imp, api, finished ? 'finished' : 'running', { type: finished ? 'finished' : 'continued' });
}

export async function removeFromSource(context: ToolContext, imp: PlatformObject<ImportData>): Promise<ImportOut> {
  const db = dbOf(context);
  const made = await rows<{ kind: string; target_id: string }>(
    db,
    `SELECT kind, target_id FROM platform_import_links
      WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND made_by = $2 AND kind <> 'consent' ORDER BY kind, target_id`,
    [imp.subAccountId, imp.id],
  );
  const of = (kind: string) => made.filter((m) => m.kind === kind).map((m) => m.target_id);
  const removing = async (name: string, input: Record<string, unknown>, key: string, gone: 'ignore' | 'fail' = 'ignore') => {
    const result = await context.tools.call(name, input, { key });
    if (result.ok) return;
    if (gone === 'ignore' && result.error.code === 'not_found') return;
    throw new ToolError({ ...result.error, message: `Nothing was removed: ${result.error.message}` });
  };
  const bookings = of('appointment');
  for (let i = 0; i < bookings.length; i += 500) await removing('calendars.history.remove', { ids: bookings.slice(i, i + 500) }, `bookings-${i}`, 'fail');
  for (const id of of('note')) await removing('records.notes.delete', { id }, `note-${id}`);
  const bulk = async (kind: string, ids: string[]) => {
    for (let i = 0; i < ids.length; i += BULK_CHUNK) await removing('records.bulk.start', { kind, selection: { ids: ids.slice(i, i + BULK_CHUNK) }, action: { type: 'delete' } }, `bulk-${kind}-${i}`, 'fail');
  };
  await bulk('opportunity', of('opportunity'));
  await bulk('task', of('task'));
  await bulk('contact', of('contact'));
  await bulk('company', of('company'));
  for (const id of of('pipeline')) await removing('pipelines.delete', { id }, `pipeline-${id}`);
  for (const id of of('calendar')) await removing('calendars.delete', { id }, `calendar-${id}`);
  const fields = of('field');
  if (fields.length > 0) await removing('custom-fields.delete', { ids: fields }, 'fields');
  for (const id of of('custom-value')) await removing('custom-values.delete', { id }, `custom-value-${id}`);
  await db.query(`DELETE FROM platform_import_links WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND made_by = $2 AND kind <> 'consent'`, [imp.subAccountId, imp.id]);
  const saved = await save<ImportData>(context, imp, { ...imp.data, status: 'removed', removedAt: new Date(context.now()).toISOString() });
  return importOut(context, saved);
}

export function importSourceTools(options: { sources: ImportSources }): AnyTool[] {
  const connect = platformTool({
    name: 'imports.sources.connect',
    title: 'Connect another CRM to import from',
    description:
      "Connects GoHighLevel or HubSpot to this Sub-account with its key, so an import can bring its Records here: a HubSpot private app's token, or a GoHighLevel private integration token with the id of the GoHighLevel sub-account it reads. A GoHighLevel key of the account above several sub-accounts (with that account's id as parentId) answers them in businesses to choose from, keeping nothing; call again with the one chosen as businessId. The source checks the key first; it is kept sealed and only its last four characters are shown again. Connecting the same business again replaces its key.",
    input: z.object({
      source: z.enum(SOURCES),
      token: z.string().trim().min(8).max(4000),
      businessId: z.string().trim().min(1).max(200).optional(),
      parentId: z.string().trim().min(1).max(200).optional(),
    }),
    output: z.object({ connection: Connection.nullable(), businesses: z.array(z.object({ id: z.string(), name: z.string() })) }),
    scope: 'sub-account',
    tables: ['platform_objects'],
    actionClass: 'compensatable',
    undo: { none: 'Disconnect it with imports.sources.disconnect, which deletes the key.' },
    permission: { module: 'settings', action: 'manage-settings' },
    sensitive: { kind: 'keys-permissions-payments' },
    examples: [{ source: 'hubspot', token: EXAMPLE_SOURCE_KEY }],
    handler: async (input, context) => {
      const source = options.sources[input.source];
      const title = SOURCE_TITLES[input.source];
      const credential: SourceCredential = { token: input.token, ...(input.businessId ? { businessId: input.businessId } : {}), ...(input.parentId ? { parentId: input.parentId } : {}) };
      const asked = await context.outside(() => ask(() => source.connect(credential)), { again: 'reads' });
      if (!asked.ok) throw invalid('token', asked.unavailable ? `${title} could not answer now (${asked.reason}); try again shortly.` : `${title} did not take the key: ${asked.reason}`);
      const answer = asked.value;
      if (!answer.ok) throw invalid(input.businessId ? 'businessId' : 'token', `${title} did not take the key: ${answer.reason}`);
      if ('choose' in answer) return kept(context, { connection: null, businesses: answer.choose });
      const db = dbOf(context);
      const here = context.tenant.subAccountId;
      const same = (await list<ConnectionData>(db, CONNECTION_KIND, `o.sub_account_id = $2 AND o.data->>'source' = $3 AND o.data->'business'->>'id' = $4`, [here, input.source, answer.business.id]))[0];
      if (same && same.data.status === 'connected' && same.data.secretId !== null && same.data.parentId === (input.parentId ?? null)) {
        const held = await secrets.get(db, same.data.secretId, KEY_PURPOSE);
        if (held === input.token) return kept(context, { connection: connectionOut(same), businesses: [] });
      }
      const secretId = await secrets.put(db, { purpose: KEY_PURPOSE, value: input.token });
      const data: ConnectionData = {
        source: input.source,
        business: answer.business,
        parentId: input.parentId ?? null,
        secretId,
        lastFour: input.token.slice(-4),
        status: 'connected',
        problem: null,
        connectedBy: actingUser(context.tenant),
        connectedAt: new Date(context.now()).toISOString(),
      };
      if (same) {
        if (same.data.secretId !== null) await secrets.delete(db, same.data.secretId);
        return { connection: connectionOut(await save<ConnectionData>(context, same, data)), businesses: [] };
      }
      return { connection: connectionOut(await create<ConnectionData>(context, { kind: CONNECTION_KIND, data })), businesses: [] };
    },
  });

  const listConnections = platformTool({
    name: 'imports.sources.list',
    title: 'List connected CRMs to import from',
    description:
      'The CRMs connected to this Sub-account to import from: each source, the business there, the last four characters of its key, and whether the source still takes it; and every source an import can read (available), with what its key needs.',
    input: z.object({}),
    output: z.object({
      connections: z.array(Connection),
      available: z.array(z.object({ source: z.enum(SOURCES), title: z.string(), businessId: z.boolean(), parentId: z.boolean(), hint: z.string() })),
    }),
    scope: 'sub-account',
    tables: [],
    actionClass: 'read',
    permission: { module: 'settings', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const all = await list<ConnectionData>(dbOf(context), CONNECTION_KIND, 'o.sub_account_id = $2', [context.tenant.subAccountId]);
      return {
        connections: all.filter((c) => c.data.status !== 'disconnected').map(connectionOut),
        available: SOURCES.map((source) => ({ source, title: SOURCE_TITLES[source], ...SOURCE_KEYS[source] })),
      };
    },
  });

  const disconnect = platformTool({
    name: 'imports.sources.disconnect',
    title: 'Disconnect a CRM imported from',
    description: 'Deletes the key of a connected CRM. An import from it that is still running stops at its next page; what it brought stays.',
    input: z.object({ id: Id }),
    output: Connection,
    scope: 'sub-account',
    tables: ['platform_objects'],
    actionClass: 'compensatable',
    undo: { none: 'Connect it again with its key.' },
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const conn = await findHere<ConnectionData>(context, CONNECTION_KIND, input.id, { lock: true });
      if (!conn) throw notFound();
      if (conn.data.status === 'disconnected') return kept(context, connectionOut(conn));
      if (conn.data.secretId !== null) await secrets.delete(dbOf(context), conn.data.secretId);
      return connectionOut(await save<ConnectionData>(context, conn, { ...conn.data, secretId: null, status: 'disconnected', problem: null }));
    },
  });

  const preview = platformTool({
    name: 'imports.sources.preview',
    title: 'Preview an import from another CRM',
    description:
      "Reads how a connected CRM's business is set up and proposes how it maps here: its users to the Users with the same email (what they own comes in owned by them), its custom fields, pipelines and calendars to the ones here of the same name or to be made, and its custom values to be made where none of that name is here. imports.sources.start takes the proposal, with any choice changed.",
    input: z.object({ connectionId: Id }),
    output: Proposal,
    scope: 'sub-account',
    tables: [],
    actionClass: 'read',
    permission: { module: 'settings', action: 'manage-settings' },
    calls: [...SETUP_READS],
    examples: [{ connectionId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { conn, token } = await connected(context, input.connectionId);
      const asked = await context.outside(() => ask(() => options.sources[conn.data.source].setup(credentialOf(conn.data, token))), { again: 'reads' });
      if (!asked.ok) throw invalid('connectionId', `${SOURCE_TITLES[conn.data.source]} could not be read: ${asked.reason}`);
      return propose(conn, asked.value, await readOurs(context));
    },
  });

  const Choice = <T extends z.ZodRawShape>(extra: T) => z.array(z.object({ sourceId: z.string().min(1).max(300), action: Action, ...extra })).max(2000).optional();
  const start = platformTool({
    name: 'imports.sources.start',
    title: 'Start an import from another CRM',
    description:
      "Starts bringing a connected CRM's Records into this Sub-account: its Companies, Contacts (with custom fields, tags and Do Not Disturb as it recorded them), Opportunities in their pipelines and stages, appointments, notes and tasks, as imports.sources.preview proposes unless a choice here changes it (a user's User, a field, pipeline or calendar matched, made or left out). The custom fields, pipelines, calendars and custom values it makes are made now, as you; the Records come in the background as the Import, which sends, charges and deletes nothing and starts no workflow. A Record brought before is updated, never added twice, and a Contact here with the same email or phone is matched. imports.get shows the progress and what was skipped, with why; imports.remove takes back what it made within 30 days. Starting while it runs answers it; an import its source stopped goes on where it stopped.",
    input: z.object({
      connectionId: Id,
      kinds: z.array(z.enum(SOURCE_KINDS)).min(1).optional().describe('The kinds of Record to bring; every kind the source has when absent.'),
      users: z.array(z.object({ sourceId: z.string().min(1).max(300), userId: Id.nullable() })).max(2000).optional(),
      fields: Choice({ key: z.string().max(200).optional() }),
      pipelines: Choice({ pipelineId: Id.optional() }),
      calendars: Choice({ calendarId: Id.optional() }),
      customValues: Choice({}),
    }),
    output: Import,
    scope: 'sub-account',
    tables: ['platform_objects', 'platform_import_links'],
    actionClass: 'compensatable',
    undo: { none: 'Remove the import with imports.remove: what it made goes to the trash.' },
    permission: { module: 'settings', action: 'manage-settings' },
    calls: [...SETUP_READS, ...START_CALLS],
    examples: [{ connectionId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { conn, token } = await connected(context, input.connectionId);
      const title = SOURCE_TITLES[conn.data.source];
      const open = (await list<ImportData>(dbOf(context), IMPORT_KIND, `o.sub_account_id = $2 AND o.data->'api'->>'connectionId' = $3 AND o.data->>'status' IN ('running', 'stopped')`, [context.tenant.subAccountId, conn.id])).at(-1);
      if (open?.data.api !== undefined && open.data.status === 'running') return kept(context, await importOut(context, open));
      if (open?.data.api !== undefined) {
        const saved = await save<ImportData>(context, open, { ...open.data, status: 'running', api: { ...open.data.api, waiting: null, failures: 0 } });
        context.activity.event({ type: 'platform.import.continued', schemaVersion: 1, recordKind: IMPORT_KIND, recordId: open.id, data: { importId: open.id, attentionResolved: stoppedKey(open.id) } });
        if (conn.data.status === 'refused') await save<ConnectionData>(context, conn, { ...conn.data, status: 'connected', problem: null });
        return importOut(context, saved);
      }
      const asked = await context.outside(() => ask(() => options.sources[conn.data.source].setup(credentialOf(conn.data, token))), { again: 'reads' });
      if (!asked.ok) throw invalid('connectionId', `${title} could not be read: ${asked.reason}`);
      const setup = asked.value;
      const proposal = propose(conn, setup, await readOurs(context));
      const importId = uuidv7();
      const api: ApiImport = {
        connectionId: conn.id,
        sourceName: conn.data.source,
        business: conn.data.business,
        plan: { users: {}, fields: {}, pipelines: {}, calendars: {} },
        kinds: SOURCE_KINDS.filter((k) => setup.kinds.includes(k) && (input.kinds === undefined || input.kinds.includes(k))),
        phase: 0,
        cursor: null,
        counts: {},
        problems: [],
        notes: [],
        waiting: null,
        failures: 0,
      };
      const plan: ImportPlan = api.plan;
      const made = async (kind: string, sourceId: string, targetId: string) => keepLink(context, api, importId, kind, sourceId, targetId, true);
      const users = new Map(proposal.users.map((u) => [u.sourceId, u.userId]));
      for (const choice of input.users ?? []) users.set(choice.sourceId, choice.userId);
      const ours = await readOurs(context);
      const staff = new Set(ours.users.map((u) => u.id));
      for (const [sourceId, userId] of users) {
        if (userId !== null && !staff.has(userId)) throw invalid('users', 'Choose Users who work in this Sub-account.');
        plan.users[sourceId] = userId;
      }
      const fieldChoice = new Map((input.fields ?? []).map((f) => [f.sourceId, f]));
      for (const f of proposal.fields) {
        const choice = fieldChoice.get(f.sourceId);
        const action = choice?.action ?? f.action;
        if (action === 'skip') continue;
        if (action === 'match') {
          const key = choice?.key ?? f.key;
          const here = ours.fields.find((o) => o.kind === f.object && o.key === key);
          if (!here) throw invalid('fields', `"${f.name}" has no custom field here to match: choose one, or make it.`);
          plan.fields[f.sourceId] = { key: here.key, type: here.type, object: f.object };
          continue;
        }
        const field = await setupMade(context, api, 'custom-fields.create', { kind: f.object, name: f.name.slice(0, 200), type: f.type, ...(f.type === 'single-choice' || f.type === 'multiple-choice' ? { options: f.options.length > 0 ? f.options : ['Yes'] } : {}) }, `field-${f.sourceId}`, `The ${title} field "${f.name}"`);
        if (typeof field['id'] !== 'string' || typeof field['key'] !== 'string') continue;
        plan.fields[f.sourceId] = { key: field['key'], type: f.type, object: f.object };
        await made('field', f.sourceId, field['id']);
      }
      const pipelineChoice = new Map((input.pipelines ?? []).map((p) => [p.sourceId, p]));
      for (const p of proposal.pipelines) {
        const choice = pipelineChoice.get(p.sourceId);
        const action = choice?.action ?? p.action;
        if (action === 'skip') {
          plan.pipelines[p.sourceId] = null;
          continue;
        }
        if (action === 'match') {
          const here = ours.pipelines.find((o) => o.id === (choice?.pipelineId ?? p.pipelineId));
          if (!here) throw invalid('pipelines', `"${p.name}" has no pipeline here to match: choose one, or make it.`);
          const fallback = here.stages[0]?.id;
          const stages: Record<string, string> = {};
          for (const s of p.stages) {
            const stageId = here.stages.find((h) => lower(h.name) === lower(s.name))?.id ?? fallback;
            if (stageId !== undefined) stages[s.sourceId] = stageId;
            if (!here.stages.some((h) => lower(h.name) === lower(s.name))) noteOn(api, `Opportunities in the ${title} stage "${s.name}" go to the first stage of "${here.name}", which has no stage of that name.`);
          }
          plan.pipelines[p.sourceId] = { pipelineId: here.id, stages };
          continue;
        }
        const source = setup.pipelines.find((s) => s.id === p.sourceId);
        const pipeline = await setupMade(
          context,
          api,
          'pipelines.create',
          { name: p.name.slice(0, 200), stages: (source?.stages ?? []).slice(0, 50).map((s) => ({ name: s.name.slice(0, 100), ...(s.probability === null ? {} : { probability: s.probability }) })) },
          `pipeline-${p.sourceId}`,
          `The ${title} pipeline "${p.name}" and its Opportunities`,
        );
        const stagesHere = listOf<{ id: string }>(pipeline['stages']);
        const stages: Record<string, string> = {};
        (source?.stages ?? []).slice(0, 50).forEach((s, i) => {
          const stageId = stagesHere[i]?.id;
          if (stageId !== undefined) stages[s.id] = stageId;
        });
        if (typeof pipeline['id'] !== 'string') {
          plan.pipelines[p.sourceId] = null;
          continue;
        }
        plan.pipelines[p.sourceId] = { pipelineId: pipeline['id'], stages };
        await made('pipeline', p.sourceId, pipeline['id']);
      }
      const calendarChoice = new Map((input.calendars ?? []).map((c) => [c.sourceId, c]));
      for (const c of proposal.calendars) {
        const choice = calendarChoice.get(c.sourceId);
        const action = choice?.action ?? c.action;
        if (action === 'skip') {
          plan.calendars[c.sourceId] = null;
          continue;
        }
        if (action === 'match') {
          const id = choice?.calendarId ?? c.calendarId;
          if (id === null || !ours.calendars.some((o) => o.id === id)) throw invalid('calendars', `"${c.name}" has no calendar here to match: choose one, or make it.`);
          plan.calendars[c.sourceId] = id;
          continue;
        }
        const source = setup.calendars.find((s) => s.id === c.sourceId);
        const calendar = await setupMade(
          context,
          api,
          'calendars.create',
          { name: c.name.slice(0, 200), timeZone: source?.timeZone ?? 'UTC', ...(source?.durationMinutes ? { durationMinutes: Math.min(10_080, Math.max(1, Math.round(source.durationMinutes))) } : {}) },
          `calendar-${c.sourceId}`,
          `The ${title} calendar "${c.name}" and its bookings`,
        );
        if (typeof calendar['id'] !== 'string') {
          plan.calendars[c.sourceId] = null;
          continue;
        }
        plan.calendars[c.sourceId] = calendar['id'];
        await made('calendar', c.sourceId, calendar['id']);
      }
      const valueChoice = new Map((input.customValues ?? []).map((v) => [v.sourceId, v]));
      for (const v of proposal.customValues) {
        const action = valueChoice.get(v.sourceId)?.action ?? v.action;
        if (action !== 'create' || v.customValueId !== null) continue;
        const value = await setupMade(context, api, 'custom-values.create', { name: v.name, value: v.value }, `custom-value-${v.sourceId}`, `The ${title} custom value "${v.name}"`);
        if (typeof value['id'] === 'string') await made('custom-value', v.sourceId, value['id']);
      }
      if (api.kinds.includes('contact') && api.kinds.includes('company')) {
        const labels = listOf<{ fromKind: string; toKind: string }>((await read(context, 'records.link-labels.list', {}, 'link-labels'))['labels']);
        if (!labels.some((l) => [l.fromKind, l.toKind].sort().join() === 'company,contact')) {
          await setupMade(context, api, 'records.link-labels.create', { name: 'employee', otherName: 'company', fromKind: 'contact', toKind: 'company', fromMany: true, toMany: true }, 'link-label', 'The link between Contacts and their Companies');
        }
      }
      const total = api.kinds.reduce((sum, k) => sum + (setup.totals[k] ?? 0), 0);
      const now = new Date(context.now()).toISOString();
      const imp = await create<ImportData>(context, {
        id: importId,
        kind: IMPORT_KIND,
        data: {
          status: api.kinds.length === 0 ? 'finished' : 'running',
          source: title,
          fileName: `${title}: ${conn.data.business.name}`,
          fileSha256: '',
          format: 'api',
          total,
          written: 0,
          skipped: 0,
          byKind: {},
          startedBy: actingUser(context.tenant),
          startedAt: now,
          finishedAt: api.kinds.length === 0 ? now : null,
          removedAt: null,
          api,
        },
      });
      if (api.kinds.length > 0) context.activity.event({ type: STARTED, schemaVersion: 1, recordKind: IMPORT_KIND, recordId: imp.id, data: { importId: imp.id } });
      return importOut(context, imp);
    },
  });

  const resume = platformTool({
    name: RESUME_TOOL,
    title: 'Run an import again once its source can answer',
    description: "The platform's own timer: an import from another CRM whose source could not answer runs again when the source said to ask again.",
    input: DueEvent,
    output: z.object({ resumed: z.boolean() }),
    scope: 'sub-account',
    principals: ['system'],
    tables: ['platform_objects'],
    actionClass: 'reversible',
    permission: { module: 'settings', action: 'edit' },
    examples: [{ eventId: EXAMPLE_ID, type: RESUME_DUE, recordKind: IMPORT_KIND, recordId: EXAMPLE_ID, data: {}, activityId: null, occurredAt: '2026-11-09T10:00:00.000Z' }],
    handler: async (input, context) => {
      if (!(await takeDue(dbOf(context), input.eventId)) || input.recordId === null) return kept(context, { resumed: false });
      const imp = await findHere<ImportData>(context, IMPORT_KIND, input.recordId, { lock: true });
      if (!imp || imp.data.status !== 'running' || imp.data.api === undefined || imp.data.api.waiting === null) return kept(context, { resumed: false });
      await save<ImportData>(context, imp, { ...imp.data, api: { ...imp.data.api, waiting: null } });
      context.activity.event({ type: 'platform.import.continued', schemaVersion: 1, recordKind: IMPORT_KIND, recordId: imp.id, data: { importId: imp.id } });
      return { resumed: true };
    },
  });

  return [connect, listConnections, disconnect, preview, start, resume];
}
