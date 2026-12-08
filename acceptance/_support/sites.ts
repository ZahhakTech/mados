// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { crc32, deflateRawSync } from 'node:zlib';
import type { Harness } from '../../tests/src/boot.ts';
import { mcpDriver, restDriver, type Driver, type Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as B from '../contracts/builder.ts';
import * as BR from '../contracts/brands.ts';
import * as PL from '../contracts/platform.ts';
import type { In, Out } from '../contracts/shared.ts';
import * as S from '../contracts/sites.ts';
import { attention } from './money.ts';
import { connect, lacking } from './platform.ts';
import { ADMIN, BIRCH_ADMIN, MISSING, OWNER, call, done, entries, fresh, lastEntry, poll, refused, rest, userId, withRole, type RoleSpec } from './crm.ts';

export { B, BR, PL, S };
export { ADMIN, BIRCH_ADMIN, MISSING, OWNER };

export const USER = 'Sam';
export const KIM = 'Kim';
export const LEE = 'Lee';

export type Project = Out<typeof S.ProjectGet>;
export type SitePage = Project['pages'][number];
export type Component = B.Component;
export type Form = Out<typeof S.FormCreate>;

const OTHER_SITE_ACTIONS = ['create', 'edit', 'delete', 'export', 'send', 'publish', 'refund', 'manage-settings'] as const;

export const without = (...actions: string[]): RoleSpec => lacking('sites', actions);
export const VIEW_ONLY: RoleSpec = lacking('sites', [...OTHER_SITE_ACTIONS]);
export const HIDES_BUDGET_SITES: RoleSpec = lacking('sites', [], { hiddenFields: ['budget'] });
export const ASSIGNED_SITES: RoleSpec = lacking('sites', [], { onlyAssigned: true });
export const NO_PUBLISH: RoleSpec = lacking('sites', ['publish']);

export function asKim<T>(h: Harness, spec: RoleSpec, fn: (d: Driver) => Promise<T>, who = KIM): Promise<T> {
  return withRole(h, who, spec, () => fn(rest(h, who)));
}

export const surfaces = (h: Harness, who = USER, subAccount = 'Acme'): readonly Driver[] => h.as(who, { subAccount }).drivers;

export const c = (type: string, props: Record<string, unknown> = {}, children?: Component[]): Component =>
  children === undefined ? { type, props } : { type, props, children };
export const web = (body: Component[]): B.Document => ({ format: B.FORMAT_VERSION, kind: 'web', body });
export const section = (...children: Component[]): Component => c('section', {}, children);
export const heading = (text: string, extra: Record<string, unknown> = {}): Component => c('heading', { text, ...extra });
export const text = (value: string): Component => c('text', { text: value });
export const button = (label: string, href: string, extra: Record<string, unknown> = {}): Component => c('button', { text: label, href, ...extra });

export function bigBody(n: number): Component[] {
  const out: Component[] = [];
  for (let i = 0; out.length < n; i++) out.push(section(heading(`Heading ${i}`), text(`Text ${i}`)));
  return out;
}

export async function project(
  h: Harness,
  expect: Expect,
  type: In<typeof S.ProjectCreate>['type'],
  name: string,
  options: { who?: string; subAccount?: string; start?: In<typeof S.ProjectCreate>['start']; exact?: boolean } = {},
): Promise<Project> {
  const d = rest(h, options.who ?? USER, options.subAccount ?? 'Acme');
  return done(expect, d, S.ProjectCreate, { type, name: options.exact ? name : fresh(name), ...(options.start ? { start: options.start } : {}) }, `creating the ${type} '${name}'`);
}

export const springSale = (h: Harness, expect: Expect, options: Parameters<typeof project>[4] = {}) => project(h, expect, 'funnel', 'Spring sale', options);
export const acmeHome = (h: Harness, expect: Expect, options: Parameters<typeof project>[4] = {}) => project(h, expect, 'website', 'Acme home', options);

export async function getProject(h: Harness, expect: Expect, id: string, who = USER, subAccount = 'Acme'): Promise<Project> {
  return done(expect, rest(h, who, subAccount), S.ProjectGet, { id }, 'reading the project');
}

export async function listed(h: Harness, expect: Expect, input: Partial<In<typeof S.ProjectList>> = {}, who = USER, subAccount = 'Acme'): Promise<Out<typeof S.ProjectList>['projects']> {
  const all: Out<typeof S.ProjectList>['projects'] = [];
  let cursor: string | undefined;
  do {
    const list = await done(expect, rest(h, who, subAccount), S.ProjectList, { limit: 200, ...input, ...(cursor === undefined ? {} : { cursor }) }, 'listing the projects');
    all.push(...list.projects);
    cursor = list.cursor ?? undefined;
  } while (cursor !== undefined);
  return all;
}

export function pageOf(p: Project, nameOrPath: string): SitePage {
  const found = p.pages.find((x) => x.id === nameOrPath || x.name === nameOrPath || x.path === nameOrPath);
  if (!found) throw new Error(`'${p.name}' has no page "${nameOrPath}" (it has ${p.pages.map((x) => x.path).join(', ')})`);
  return found;
}
export function firstPage(p: Project): SitePage {
  const first = p.pages[0];
  if (!first) throw new Error(`'${p.name}' has no page`);
  return first;
}

export async function savePage(h: Harness, expect: Expect, p: Project, pageId: string, extra: Partial<In<typeof S.PageUpdate>>, who = USER, d: Driver = rest(h, who)): Promise<Out<typeof S.PageUpdate>> {
  return done(expect, d, S.PageUpdate, { projectId: p.id, pageId, ...extra }, `${who} saving a page of '${p.name}'`);
}

export async function addPage(h: Harness, expect: Expect, p: Project, name: string, path: string, body: Component[] = [section(heading(name))], after?: string, who = USER): Promise<Out<typeof S.PageCreate>> {
  return done(expect, rest(h, who), S.PageCreate, { projectId: p.id, name, path, document: web(body), ...(after === undefined ? {} : { after }) }, `adding the page ${path}`);
}

export async function siteWith(h: Harness, expect: Expect, name: string, paths: readonly string[], who = USER): Promise<Project> {
  let p = await project(h, expect, 'website', name, { who });
  const home = firstPage(p);
  await savePage(h, expect, p, home.id, { path: '/', document: web([section(heading(`${name} home`))]) }, who);
  for (const path of paths.filter((x) => x !== '/')) p = (await addPage(h, expect, p, path.replace(/^\//, ''), path, [section(heading(`Page ${path}`), text(`About ${path}`))], undefined, who)).project;
  return getProject(h, expect, p.id, who);
}

export async function funnelWith(h: Harness, expect: Expect, name: string, steps: readonly string[], who = USER): Promise<Project> {
  let p = await project(h, expect, 'funnel', name, { who });
  const first = firstPage(p);
  const [head = 'opt-in', ...rest_] = steps;
  await savePage(h, expect, p, first.id, { name: head, path: `/${head.replace(/\s+/g, '-')}`, document: web([section(heading(head), button('Next', '#next'))]) }, who);
  let after = first.id;
  for (const step of rest_) {
    const added = await addPage(h, expect, p, step, `/${step.replace(/\s+/g, '-')}`, [section(heading(step), button('Next', '#next'))], after, who);
    p = added.project;
    after = added.page.id;
  }
  return getProject(h, expect, p.id, who);
}

export type Live = NonNullable<Project['live']>;

export async function publish(h: Harness, expect: Expect, p: Project, who = USER, d: Driver = rest(h, who)): Promise<Project & { live: Live }> {
  const out = await done(expect, d, S.ProjectPublish, { id: p.id }, `${who} publishing '${p.name}'`);
  const now = out.projects.find((x) => x.id === p.id);
  if (!now?.live) throw new Error(`'${p.name}' is not live after publishing: ${JSON.stringify(out.build)}`);
  return { ...now, live: now.live };
}

export function addressOf(p: { live: Live }, path = '/'): string {
  const base = new URL(p.live.url);
  return new URL(path.replace(/^\//, ''), base.href.endsWith('/') ? base.href : `${base.href}/`).href;
}

export async function open(h: Harness, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; response: Response }> {
  const response = await h.fetch(url, { method: 'GET', headers });
  return { status: response.status, body: await response.text(), response };
}

export async function becomes(h: Harness, url: string, ok: (shown: { status: number; body: string }) => boolean, what: string, ms = 60_000) {
  return poll(async () => {
    const shown = await open(h, url);
    return ok(shown) ? shown : null;
  }, what, ms);
}

export function offAppHost(h: Harness, expect: Expect, url: string, what: string): void {
  const host = new URL(url).host;
  expect.ok(!h.world.brands.some((brand) => brand.host === host), `${what}: ${host} is no Brand's app host`);
}

export function noCookie(expect: Expect, response: Response, what: string): void {
  expect.equal(response.headers.get('set-cookie'), null, `${what}: no cookie is set`);
}

export async function preview(h: Harness, expect: Expect, p: Project, extra: Partial<In<typeof S.PreviewCreate>> = {}, d: Driver = rest(h, USER)) {
  return done(expect, d, S.PreviewCreate, { projectId: p.id, ...extra }, `previewing '${p.name}'`);
}

export type EditorSession = Out<typeof S.EditorOpen>;

export async function openEditor(h: Harness, expect: Expect, p: Project, who = USER, pageId?: string): Promise<EditorSession> {
  return done(expect, rest(h, who), S.EditorOpen, { projectId: p.id, ...(pageId === undefined ? {} : { pageId }) }, `${who} opening '${p.name}' in the editor`);
}

export function editorDriver(h: Harness, token: string, options: { brand?: string; subAccount?: string; mcp?: boolean } = {}): Driver {
  const ctx = {
    registry: h.registry,
    client: h.client,
    fetch: h.fetch,
    host: h.world.brand(options.brand ?? 'Harbor Digital').host,
    subAccountId: options.subAccount === undefined ? null : h.world.subAccount(options.subAccount).id,
    token: () => Promise.resolve(token),
  };
  return options.mcp ? mcpDriver(ctx) : restDriver(ctx);
}

export async function files(h: Harness, expect: Expect, p: Project, d: Driver = rest(h, USER)): Promise<Out<typeof S.FilesRead>> {
  return done(expect, d, S.FilesRead, { projectId: p.id }, `reading the files of '${p.name}'`);
}

export function pageFile(read: Out<typeof S.FilesRead>, pageId: string): { path: string; json: { format: number; kind: string; body: Component[]; seo?: unknown } } {
  const file = read.files.find((f) => f.kind === 'page' && f.path === `pages/${pageId}.json`);
  if (!file) throw new Error(`no page file pages/${pageId}.json among ${read.files.map((f) => f.path).join(', ')}`);
  return { path: file.path, json: JSON.parse(file.content) as { format: number; kind: string; body: Component[] } };
}

export const PRICE_SLIDER = {
  path: 'components/PriceSlider.jsx',
  content: [
    "export const editable = { title: 'text', colour: 'colour' };",
    'export default function PriceSlider({ title = "Pick a plan", colour = "#222222" }) {',
    '  return <div className="price-slider" style={{ color: colour }}><h3>{title}</h3><input type="range" min="1" max="3" /></div>;',
    '}',
  ].join('\n'),
};

export function texts(body: readonly Component[]): string[] {
  const out: string[] = [];
  const walk = (list: readonly Component[]) => {
    for (const one of list) {
      for (const key of ['text', 'title', 'label']) if (typeof one.props?.[key] === 'string') out.push(String(one.props[key]));
      walk(one.children ?? []);
    }
  };
  walk(body);
  return out;
}

export async function assistant(h: Harness, expect: Expect, input: Partial<In<typeof PL.GrantCreate>> = {}, who = USER) {
  return connect(h, expect, who, { access: 'full', ...input });
}

export async function loggedByAssistant(h: Harness, expect: Expect, id: string, grantId: string, sponsor: string, what: string): Promise<void> {
  const last = await lastEntry(h, id);
  expect.equal([last.principalKind, last.principalId, last.onBehalfOf], ['connected-assistant', grantId, userId(h, sponsor)], `${what}: the Activity log names the assistant and ${sponsor}`);
}

export async function entryCount(h: Harness, id: string): Promise<number> {
  return (await entries(h, id)).length;
}

export async function undo(h: Harness, expect: Expect, id: string, who = USER): Promise<void> {
  const last = await lastEntry(h, id);
  await done(expect, rest(h, who), PL.ActivityUndo, { entryId: last.id }, 'undoing the change');
  const after = await lastEntry(h, id);
  expect.equal(after.undoOf, last.id, 'the undo is its own Activity log entry');
}

export const needsAttention = (h: Harness, who = ADMIN, subAccount: string | null = 'Acme'): Promise<string> => attention(h, who, subAccount);

export function refusedNaming(expect: Expect, outcome: Outcome, path: string, words: readonly string[], what: string): void {
  const message = refused(expect, outcome, 'invalid_input', what, path).toLowerCase();
  for (const word of words) expect.ok(message.includes(word.toLowerCase()), `${what}: the refusal mentions "${word}", got: ${message}`);
}

export function visitor(h: Harness, subAccount = 'Acme'): Driver {
  return h.anonymous('Harbor Digital', subAccount).driver('rest');
}

export interface VisitorPlace {
  address: string;
  country?: string;
  region?: string;
  city?: string;
  userAgent?: string;
}

export interface PlacedVisitor {
  driver: Driver;
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

type VisitorCapable = Harness & { visitor?: (options: VisitorPlace & { brand?: string; subAccount?: string | null }) => PlacedVisitor };

export function visitorFrom(h: Harness, place: VisitorPlace, subAccount = 'Acme'): PlacedVisitor {
  const capable = h as VisitorCapable;
  if (typeof capable.visitor !== 'function') {
    throw new Error('the harness has no h.visitor({ address, country, region, city, userAgent }) yet: a visitor whose requests reach the hosted pages and visitor tools from that address and place, as the edge tells our server');
  }
  return capable.visitor({ ...place, brand: 'Harbor Digital', subAccount });
}

export const PARIS: VisitorPlace = { address: '81.250.1.10', country: 'FR', region: 'Île-de-France', city: 'Paris', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1' };
export const LYON: VisitorPlace = { address: '90.12.40.7', country: 'FR', region: 'Auvergne-Rhône-Alpes', city: 'Lyon', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0' };
export const NEW_YORK: VisitorPlace = { address: '72.229.28.185', country: 'US', region: 'New York', city: 'New York', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Firefox/131.0' };
export const OFFICE: VisitorPlace = { address: '203.0.113.20', country: 'FR', region: 'Île-de-France', city: 'Paris', userAgent: 'Mozilla/5.0 (Macintosh) Chrome/130.0' };

export async function view(d: Driver, url: string, extra: Partial<In<typeof S.VisitRecord>> = {}): Promise<Outcome> {
  return call(d, S.VisitRecord, { url, ...extra });
}

export function submit(d: Driver, formId: string, answers: Record<string, unknown>, extra: Partial<In<typeof S.FormSubmit>> = {}): Promise<Outcome> {
  return call(d, S.FormSubmit, { formId, answers, ...extra });
}

export function quoteFields(preferredDayKey?: string): In<typeof S.FormCreate>['fields'] {
  return [
    { key: 'name', label: 'Name', type: 'text', mapTo: 'contact.name' },
    { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
    { key: 'phone', label: 'Phone', type: 'phone', mapTo: 'contact.phone' },
    { key: 'preferredDay', label: 'Preferred day', type: 'choice', options: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], mapTo: preferredDayKey === undefined ? null : `contact.${preferredDayKey}` },
  ];
}

export async function form(h: Harness, expect: Expect, name: string, fields: In<typeof S.FormCreate>['fields'], extra: Partial<In<typeof S.FormCreate>> = {}, who = USER): Promise<Form> {
  return done(expect, rest(h, who), S.FormCreate, { name: fresh(name), fields, ...extra }, `building the form '${name}'`);
}

export async function publishForm(h: Harness, expect: Expect, f: Form, who = USER): Promise<Form> {
  return done(expect, rest(h, who), S.FormUpdate, { id: f.id, publish: true }, `publishing the form '${f.name}'`);
}

export function placeOf(who: string): string {
  const m = /^(Birch|Cedar) (Admin|User)$/.exec(who);
  return m?.[1] ?? 'Acme';
}

export async function submissions(h: Harness, expect: Expect, formId: string, who = USER, extra: Partial<In<typeof S.SubmissionList>> = {}): Promise<Out<typeof S.SubmissionList>> {
  return done(expect, rest(h, who, placeOf(who)), S.SubmissionList, { formId, limit: 200, ...extra }, 'listing the submissions');
}

export async function contactOf(h: Harness, expect: Expect, submissionId: string | null, who = USER): Promise<string | null> {
  if (submissionId === null) return null;
  return (await done(expect, rest(h, who, placeOf(who)), S.SubmissionGet, { id: submissionId }, 'reading the submission as staff')).contactId;
}

export interface EdgeFake {
  hostnames(): { host: string; certificate: 'pending' | 'issued'; suspended: boolean }[];
}

export interface GitFake {
  repository(name: string, options?: { private?: boolean }): { repository: string; code: string };
  files(repository: string, branch: string): Record<string, string>;
  push(repository: string, branch: string, files: Record<string, string>, message?: string): Promise<{ commit: string; status: number }>;
  credentials(repository: string): string[];
}

export interface WalletsFake {
  add(url: string, platform: 'ios' | 'android'): Promise<{ organization: string; logo: boolean; barcode: string; voided: boolean }>;
  current(url: string): Promise<{ organization: string; logo: boolean; barcode: string; voided: boolean }>;
}

export type SiteFakes = { edge: EdgeFake; git: GitFake; wallets: WalletsFake };

export function siteFake<K extends keyof SiteFakes>(h: Harness, key: K): SiteFakes[K] {
  const target = (h.fakes as unknown as Record<string, object | undefined>)[key as string];
  return new Proxy(target ?? {}, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (value === undefined && typeof property === 'string') {
        throw new Error(`the harness's fake ${String(key)} has no "${property}" yet`);
      }
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(object) : value;
    },
  }) as SiteFakes[K];
}

export const HOUR = 60 * 60_000;
export const DAY = 24 * HOUR;
export const nowIso = (h: Harness, offsetMs = 0): string => new Date(h.clock.now() + offsetMs).toISOString();
export const lastWeek = (h: Harness) => ({ from: nowIso(h, -7 * DAY), to: nowIso(h) });
export const opId = (): string => randomUUID();

export function ownHost(h: Harness, host: string): string {
  return `${(h.currentStep ?? 'step').replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-${host}`;
}

export async function brandPrimary(h: Harness, expect: Expect): Promise<string> {
  const theme = await done(expect, rest(h, USER), BR.ThemeGet, {}, "reading Acme's Brand");
  return theme.colours.primary.toLowerCase();
}

export function data<T>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  return outcome.data as T;
}

export type Domain = Out<typeof S.DomainVerify>;

export async function connectDomain(h: Harness, expect: Expect, p: Project, host: string, who = ADMIN, extra: Partial<In<typeof S.DomainAdd>> = {}): Promise<Domain> {
  const added = await done(expect, rest(h, who), S.DomainAdd, { projectId: p.id, host, ...extra }, `connecting ${host}`);
  h.fakes.dns.publish(added.records);
  return done(expect, rest(h, who), S.DomainVerify, { id: added.id }, `verifying ${host}`);
}

export async function placeForm(h: Harness, expect: Expect, p: Project, formId: string, pageId = firstPage(p).id, who = USER): Promise<Project> {
  const page = p.pages.find((x) => x.id === pageId) ?? firstPage(p);
  const body = [...page.document.body, c('form', { formId })];
  return (await savePage(h, expect, p, page.id, { document: web(body) }, who)).project;
}

export async function snapshotToCedar(h: Harness, expect: Expect, items: { kind: 'site' | 'form'; id: string }[]): Promise<Map<string, string>> {
  const { apply } = await import('./setup.ts');
  const N = await import('../contracts/snapshots.ts');
  const owner = h.as(OWNER, { subAccount: null }).driver('rest');
  const snap = await done(expect, owner, N.SnapshotCreate, { name: fresh('Sites snapshot'), fromSubAccountId: h.world.subAccount('Acme').id, items }, 'taking a Snapshot of Acme');
  const job = await apply(h, expect, { id: snap.id, subAccountIds: [h.world.subAccount('Cedar').id] }, 'applying it to Cedar');
  const result = job.results.find((r) => r.subAccountId === h.world.subAccount('Cedar').id);
  return new Map((result?.copied ?? []).map((copied) => [copied.sourceId, copied.newId]));
}

export function realFont(): string {
  return readFileSync(new URL('../../apps/web/node_modules/@fontsource-variable/inter/files/inter-greek-ext-standard-normal.woff2', import.meta.url)).toString('base64');
}

export async function undoAction(h: Harness, expect: Expect, id: string, tool: string, who = USER): Promise<void> {
  const change = (await entries(h, id)).filter((e) => e.action === tool).at(-1);
  if (!change) throw new Error(`no Activity log entry by ${tool} about ${id}`);
  await done(expect, rest(h, who), PL.ActivityUndo, { entryId: change.id }, `undoing the ${tool} change`);
}

export function zip(entries: readonly { name: string; data: Buffer; declaredSize?: bigint }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const packed = deflateRawSync(entry.data);
    const crc = crc32(entry.data);
    const big = entry.declaredSize !== undefined;
    const extra = Buffer.alloc(big ? 20 : 0);
    if (big) {
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(16, 2);
      extra.writeBigUInt64LE(entry.declaredSize ?? 0n, 4);
      extra.writeBigUInt64LE(BigInt(packed.length), 12);
    }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(big ? 45 : 20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(big ? 0xffffffff : packed.length, 18);
    local.writeUInt32LE(big ? 0xffffffff : entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(big ? 45 : 20, 4);
    central.writeUInt16LE(big ? 45 : 20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(big ? 0xffffffff : packed.length, 20);
    central.writeUInt32LE(big ? 0xffffffff : entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE(offset, 42);
    const part = Buffer.concat([local, name, extra, packed]);
    locals.push(part);
    centrals.push(Buffer.concat([central, name, extra]));
    offset += part.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export function bearerIn(h: Harness, token: string, subAccount = 'Acme'): Driver {
  return restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: h.world.brand('Harbor Digital').host, subAccountId: h.world.subAccount(subAccount).id, token: () => Promise.resolve(token) });
}

export function emailedToken(h: Harness, email: string, mark: number): string {
  const mail = [...h.fakes.email.sent.slice(mark)].reverse().find((m) => m.to.includes(email));
  const link = /https?:\/\/[^\s"'<>]+/.exec(`${mail?.html ?? ''} ${mail?.text ?? ''}`)?.[0];
  if (!link) throw new Error(`no link was emailed to ${email}`);
  const url = new URL(link);
  return url.searchParams.get('token') ?? url.pathname.split('/').filter(Boolean).at(-1) ?? '';
}

export async function appUser(h: Harness, expect: Expect, projectId: string, email: string): Promise<{ user: Out<typeof S.AppConfirm>['user']; driver: Driver }> {
  const mark = h.fakes.email.sent.length;
  await done(expect, visitor(h), S.AppSignUp, { projectId, email, password: 'correct horse battery 42' }, `signing up as ${email}`);
  await h.engine?.settle();
  const confirmed = await done(expect, visitor(h), S.AppConfirm, { token: emailedToken(h, email, mark) }, `confirming ${email}`);
  return { user: confirmed.user, driver: bearerIn(h, confirmed.sessionToken) };
}
