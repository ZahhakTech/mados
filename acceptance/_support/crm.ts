// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as CO from '../contracts/companies.ts';
import * as X from '../contracts/custom-objects.ts';
import * as O from '../contracts/opportunities.ts';
import * as T from '../contracts/tasks.ts';
import type { In, Out } from '../contracts/shared.ts';
import { ADMIN, OWNER, R, done, entries, lastEntry, many, rest, slug, userId, type RoleSpec } from './steps.ts';

export { CO, O, T, X };
export * from './steps.ts';

const ALL = ['view', 'create', 'edit', 'delete', 'export', 'send'] as const;

export const CRM_MODULES = ['contacts', 'companies', 'opportunities', 'tasks', 'projects', 'custom-objects', 'notes', 'workflows', 'conversations'] as const;

export function crmRights(module: string, without: readonly string[] = []): RoleSpec['rights'] {
  const rights: Record<string, readonly string[]> = {};
  for (const m of [...CRM_MODULES, module]) rights[m] = ALL;
  rights[module] = ALL.filter((action) => !without.includes(action));
  return rights;
}

export function only(module: string, actions: readonly string[]): RoleSpec {
  return { rights: { ...crmRights(module), [module]: actions } };
}

export function without(module: string, actions: readonly string[]): RoleSpec {
  return { rights: crmRights(module, actions) };
}

export const ASSIGNED_CRM = 'assigned' as const;

export const HIDES_BUDGET_CRM: RoleSpec = { rights: crmRights('contacts'), hiddenFields: ['budget'] };

export const NO_BROWSER =
  'its "then" is a web-only part (dragging a card, a keyboard move menu, a screen reader announcement, or a page), and the harness drives no browser yet';
export const NO_SHARED_ITEMS = 'needs a locked or pushed Shared item, whose tool contracts the shared-items acceptance session pins; bind it once they exist';

let counter = 0;
const RUN = Date.now().toString(36);

export function fresh(prefix: string): string {
  return `${prefix} ${RUN}${++counter}`;
}

export function freshDomain(prefix = 'company'): string {
  return `${slug(prefix)}-${RUN}${++counter}.example`;
}

export function csv(rows: readonly Record<string, string>[]): string {
  const header = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  return Buffer.from([header.join(','), ...rows.map((row) => header.map((column) => row[column] ?? '').join(','))].join('\n')).toString('base64');
}

export function mapFor(rows: readonly Record<string, string>[]): Record<string, string> {
  return Object.fromEntries([...new Set(rows.flatMap((row) => Object.keys(row)))].map((column) => [column, column]));
}

export function day(offset = 0, from = new Date()): string {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() + offset));
  return d.toISOString().slice(0, 10);
}

export function monthStart(offset = 0): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString().slice(0, 10);
}

export function micros(units: number): number {
  return units * 1_000_000;
}

interface SeedCrm {
  companyDomains: Record<string, string>;
  pipelines: { name: string; stages: string[] }[];
  lostReasons: string[];
  customObjects: { singular: string; plural: string; nameField: string; fields: Record<string, string> }[];
  taskStatuses: { name: string; done: boolean }[];
  fieldTypes: Record<string, string>;
}

export const SEED = (JSON.parse(readFileSync(new URL('../seed.json', import.meta.url), 'utf8')) as { cast: SeedCrm }).cast;

export type Field = Out<typeof R.CustomFieldCreate>;

export async function fieldOn(h: Harness, expect: Expect, kind: In<typeof R.CustomFieldCreate>['kind'], name: string, extra: Partial<In<typeof R.CustomFieldCreate>> = {}): Promise<Field> {
  const admin = rest(h, ADMIN);
  const list = await done(expect, admin, R.CustomFieldList, { kind }, `listing ${String(kind)} fields`);
  const found = list.fields.find((f) => f.key === slug(name));
  if (found) return found;
  const type = (SEED.fieldTypes[name] ?? 'text').split(':')[0]?.trim() ?? 'text';
  return done(expect, admin, R.CustomFieldCreate, { kind, name, type: type as In<typeof R.CustomFieldCreate>['type'], ...extra }, `adding the ${String(kind)} field ${name}`);
}

export type Company = Out<typeof CO.CompanyGet>;

export async function claimDomain(h: Harness, expect: Expect, domain: string, subAccount = 'Acme'): Promise<void> {
  const owner = rest(h, OWNER, subAccount);
  const page = await done(expect, owner, CO.CompanyList, { filter: { field: 'domain', op: 'is', value: domain }, limit: 500 }, `finding ${domain}`);
  for (const c of page.companies) await done(expect, owner, CO.CompanyDelete, { id: c.id }, `freeing ${domain}`);
}

export async function company(
  h: Harness,
  expect: Expect,
  name: string,
  extra: Partial<In<typeof CO.CompanyCreate>> = {},
  options: { exactDomain?: boolean; subAccount?: string; who?: string } = {},
): Promise<Company> {
  const subAccount = options.subAccount ?? 'Acme';
  let domain = extra.domain ?? freshDomain(name);
  if (options.exactDomain && extra.domain === undefined) {
    const seeded = SEED.companyDomains[name];
    if (!seeded) throw new Error(`the seed's cast has no domain for the Company "${name}"`);
    domain = seeded;
  }
  if (options.exactDomain) await claimDomain(h, expect, domain, subAccount);
  return done(expect, rest(h, options.who ?? OWNER, subAccount), CO.CompanyCreate, { name, ...extra, domain }, `adding the Company ${name}`);
}

export const northwind = (h: Harness, expect: Expect, extra: Partial<In<typeof CO.CompanyCreate>> = {}) => company(h, expect, 'Northwind', extra);
export const fabrikam = (h: Harness, expect: Expect, extra: Partial<In<typeof CO.CompanyCreate>> = {}) => company(h, expect, 'Fabrikam', extra);

export async function companyLabel(h: Harness, expect: Expect, name: string, toKind: In<typeof R.LinkLabelCreate>['toKind'] = 'company') {
  const admin = rest(h, ADMIN);
  const found = (await done(expect, admin, R.LinkLabelList, {}, 'listing link labels')).labels.find((l) => l.name === name && l.fromKind === 'contact' && l.toKind === toKind);
  return found ?? done(expect, admin, R.LinkLabelCreate, { name, fromKind: 'contact', toKind }, `adding the label ${name}`);
}

export type Pipeline = Out<typeof O.PipelineGet>;
export type Opportunity = Out<typeof O.OpportunityGet>;

export async function pipeline(h: Harness, expect: Expect, name = 'Sales', stages?: readonly string[], subAccount = 'Acme'): Promise<Pipeline> {
  const names = stages ?? SEED.pipelines.find((p) => p.name === name)?.stages;
  if (!names) throw new Error(`the seed's cast has no pipeline "${name}"`);
  const admin = rest(h, subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`, subAccount);
  return done(expect, admin, O.PipelineCreate, { name, stages: names.map((stage) => ({ name: stage })) }, `adding the pipeline ${name}`);
}

export function stage(p: Pipeline, name: string): string {
  const found = p.stages.find((s) => s.name === name);
  if (!found) throw new Error(`the pipeline ${p.name} has no stage "${name}"`);
  return found.id;
}

export async function opportunity(
  h: Harness,
  expect: Expect,
  p: Pipeline,
  stageName: string,
  values: Partial<In<typeof O.OpportunityCreate>> & { units?: number },
  who = OWNER,
  subAccount = 'Acme',
): Promise<Opportunity> {
  const { units, ...rest_ } = values;
  const input: In<typeof O.OpportunityCreate> = {
    name: values.name ?? fresh('Deal'),
    pipelineId: p.id,
    stageId: stage(p, stageName),
    ...(units === undefined ? {} : { value: { amountMicros: micros(units) } }),
    ...rest_,
  };
  return done(expect, rest(h, who, subAccount), O.OpportunityCreate, input, `adding the Opportunity ${input.name}`);
}

export async function deals(
  h: Harness,
  expect: Expect,
  p: Pipeline,
  stageName: string,
  n: number,
  make: (i: number) => Partial<In<typeof O.OpportunityCreate>> & { units?: number } = () => ({}),
): Promise<Opportunity[]> {
  const contacts = await many(h, expect, n);
  const out: Opportunity[] = [];
  for (const [i, contactId] of contacts.entries()) out.push(await opportunity(h, expect, p, stageName, { ...make(i), contactId }));
  return out;
}

export async function board(h: Harness, expect: Expect, p: Pipeline, who = 'Sam'): Promise<Map<string, { count: number; total: number }>> {
  const page = await done(expect, rest(h, who), O.OpportunityList, { pipelineId: p.id, limit: 1 }, `${who} opens the ${p.name} board`);
  return new Map((page.stages ?? []).map((s) => [s.stageId, { count: s.count, total: s.total.amountMicros }]));
}

export type CustomObject = Out<typeof X.ObjectGet>;
export type ObjectRecord = Out<typeof X.RecordGet>;

export async function properties(
  h: Harness,
  expect: Expect,
  options: { plural?: string; singular?: string; unique?: boolean; subAccount?: string; who?: string } = {},
): Promise<CustomObject> {
  const seed = SEED.customObjects[0];
  if (!seed) throw new Error("the seed's cast has no custom object");
  const subAccount = options.subAccount ?? 'Acme';
  const admin = rest(h, options.who ?? (subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`), subAccount);
  const made = await done(
    expect,
    admin,
    X.ObjectCreate,
    {
      singular: options.singular ?? (options.plural ? seed.singular : fresh(seed.singular)),
      plural: options.plural ?? fresh(seed.plural),
      nameField: { name: seed.nameField, unique: options.unique ?? false },
      fields: Object.entries(seed.fields).map(([name, type]) => ({ name, type: X.FieldSpec.shape.type.parse(type) })),
    },
    'adding a Properties object',
  );
  if (!made.object) throw new Error(`the object was not created: ${JSON.stringify(made.preview)}`);
  return made.object;
}

export function key(o: CustomObject, name: string): string {
  const found = o.fields.find((f) => f.name === name);
  if (!found) throw new Error(`the object ${o.plural} has no field "${name}"`);
  return found.key;
}

export async function property(
  h: Harness,
  expect: Expect,
  o: CustomObject,
  address: string,
  values: Record<string, unknown> = {},
  extra: Partial<In<typeof X.RecordCreate>> = {},
  who = OWNER,
  subAccount = 'Acme',
): Promise<ObjectRecord> {
  return done(expect, rest(h, who, subAccount), X.RecordCreate, { objectId: o.id, fields: { [o.nameFieldKey]: address, ...values }, ...extra }, `adding the property ${address}`);
}

export type Task = Out<typeof T.TaskGet>;
export type Project = Out<typeof T.ProjectGet>;

export async function task(h: Harness, expect: Expect, title: string, extra: Partial<In<typeof T.TaskCreate>> = {}, who = OWNER, subAccount = 'Acme'): Promise<Task> {
  return done(expect, rest(h, who, subAccount), T.TaskCreate, { title, ...extra }, `adding the Task ${title}`);
}

export async function project(h: Harness, expect: Expect, name: string, extra: Partial<In<typeof T.ProjectCreate>> = {}, who = OWNER, subAccount = 'Acme'): Promise<Project> {
  return done(expect, rest(h, who, subAccount), T.ProjectCreate, { name, ...extra }, `adding the Project ${name}`);
}

export async function statuses(h: Harness, expect: Expect, list: readonly { name: string; done: boolean }[] = SEED.taskStatuses, projectId?: string): Promise<Map<string, string>> {
  const admin = rest(h, ADMIN);
  const current = await done(expect, admin, T.StatusesGet, projectId ? { projectId } : {}, 'reading the statuses');
  const same = current.statuses.length === list.length && current.statuses.every((s, i) => s.name === list[i]?.name && s.done === list[i]?.done);
  const next = same
    ? current
    : await done(
        expect,
        admin,
        T.StatusesUpdate,
        {
          ...(projectId ? { projectId } : {}),
          statuses: list.map((s) => ({ ...(current.statuses.find((c) => c.name === s.name)?.id ? { id: current.statuses.find((c) => c.name === s.name)?.id } : {}), name: s.name, done: s.done })),
        },
        'setting the statuses',
      );
  return new Map(next.statuses.map((s) => [s.name, s.id]));
}

export async function loggedByAssistant(h: Harness, expect: Expect, recordId: string, grantId: string, sponsor: string, what: string): Promise<void> {
  const last = await lastEntry(h, recordId);
  expect.equal(
    [last.principalKind, last.principalId, last.onBehalfOf],
    ['connected-assistant', grantId, userId(h, sponsor)],
    `${what}: the Activity log names the assistant and the User who gave the Grant`,
  );
}

export async function oneEntryFor(h: Harness, expect: Expect, ids: readonly string[], what: string) {
  const last = (await entries(h, ids)).at(-1);
  expect.ok(last !== undefined && ids.every((id) => last.lines.some((l) => l.recordId === id)), `${what}: one Activity log entry lists all ${ids.length}`);
  return last;
}

export function sameRefusal(expect: Expect, a: Outcome, b: Outcome, what: string): void {
  expect.refused(a, 'not_found', what);
  expect.equal(a, b, `${what}: exactly as for an id that never existed`);
}

export function surfaces(h: Harness, who: string, subAccount = 'Acme'): readonly Driver[] {
  return h.as(who, { subAccount }).drivers;
}
