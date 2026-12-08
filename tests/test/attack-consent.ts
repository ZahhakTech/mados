// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, type TenantContext } from '@mados/shared';
import { defineTool, type AnyTool, type CallResult } from '@mados/tools';
import * as z from 'zod';
import { defaultTools, standInApp, type BootOptions, type Driver, type Harness, type Outcome, type ToolDeps } from '../src/index.ts';
import { bootWithBay, type AccessHarness } from './access/support.ts';
import { FILE_SECRET } from './attack-records.ts';
import { PAGE, anApp, hostOf, newPlatformHooks, pageIn, platformTools, visit, withAppsAndWorkflows, type PlatformHooks } from './attack-platform.ts';

export { anApp, hostOf, pageIn, visit };

export const OWNER = 'Owner of Harbor';
export const SAM = 'Sam';

const Call = z.object({ tool: z.string(), input: z.record(z.string(), z.unknown()) });
const Result = z.object({ ok: z.boolean(), code: z.string().nullable(), data: z.unknown() });
export type NestedResult = z.infer<typeof Result>;
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable' } as const;
const pageToken = (input: { token: string }) => ({ kind: PAGE, value: input.token });

function asResult(result: CallResult): NestedResult {
  return result.ok ? { ok: true, code: null, data: result.data } : { ok: false, code: result.error.code, data: result.error.message };
}

function visitorPage(name: string, description: string): AnyTool {
  return defineTool({
    name,
    title: name,
    description,
    input: z.object({ token: z.string(), calls: z.array(Call).max(10).default([]) }),
    output: z.object({ results: z.array(Result) }),
    scope: 'sub-account',
    tables: ['fixture'],
    actionClass: 'irreversible',
    undo: { none: 'A fixture.' },
    caps: {},
    spends: false,
    permission: { module: 'contacts', action: 'create' },
    principals: ['visitor', 'user'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: COPY,
    examples: [{ token: 'x'.repeat(32) }],
    visitor: { token: pageToken, mayCall: ['consent.withdraw'] },
    handler: async (input, context) => {
      const results: NestedResult[] = [];
      for (const c of input.calls) results.push(asResult(await context.tools.call(c.tool, c.input)));
      context.activity.event({ type: `${name}.ran`, schemaVersion: 1, data: { calls: input.calls.length } });
      return { results };
    },
  });
}

export function consentFixtures(all: readonly AnyTool[]): AnyTool[] {
  const out = [visitorPage('fxc.page.optout', 'Fixture: a hosted page that is not an email link, whose visitor may call consent.withdraw.')];
  if (!all.some((t) => t.name === 'email.unsubscribe')) {
    out.push(visitorPage('email.unsubscribe', 'Fixture: stands in for the unsubscribe link of a marketing email, and runs the nested calls it lists.'));
  }
  return out;
}

export function unsubscribeIsFixture(h: Harness): boolean {
  return (h.registry.get('email.unsubscribe')?.description ?? '').startsWith('Fixture:');
}

export type Break = (tool: AnyTool, deps: ToolDeps) => AnyTool;

export async function bootConsent(hooks: PlatformHooks = { ...newPlatformHooks(), app: anApp() }, breaks: Record<string, Break> = {}, options: Omit<BootOptions, 'database' | 'tools'> = {}): Promise<AccessHarness> {
  let h: AccessHarness | null = null;
  h = await bootWithBay({
    ...options,
    tools: (deps) => {
      const all = [...defaultTools(deps), ...platformTools()];
      return [...all, ...consentFixtures(all)].map((tool) => breaks[tool.name]?.(tool, deps) ?? tool);
    },
    permissions: withAppsAndWorkflows(hooks, () => h),
    records: { fileSecret: FILE_SECRET },
  });
  return h;
}

export function rest(h: Harness, who: string = OWNER, subAccount: string | null = 'Acme'): Driver {
  return h.as(who, { subAccount }).driver('rest');
}

export function ok<T = Record<string, unknown>>(outcome: Outcome | CallResult, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  return outcome.data as T;
}

export function code(outcome: Outcome | CallResult): string {
  return outcome.ok ? 'ok' : outcome.error.code;
}

export const said = (outcome: Outcome | CallResult): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 500)}` : JSON.stringify(outcome.error));

export function must(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const run = newId().slice(-6);
let seq = 0;

export function us(area = '202'): string {
  return `+1${area}${String(2_000_000 + ((Number.parseInt(run, 16) * 37 + ++seq * 7919) % 7_000_000)).padStart(7, '0')}`;
}

export function ukMobile(): string {
  return `+447700${String(100_000 + ((Number.parseInt(run, 16) + ++seq * 131) % 899_999)).padStart(6, '0')}`;
}

export function email(word = 'p'): string {
  return `${word}.${run}.${++seq}@example.com`;
}

export const ADDRESS = {
  ohio: { lines: ['1 High Street'], city: 'Columbus', region: 'OH', postalCode: '43215', country: 'US' },
  dc: { lines: ['1 Harbor Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' },
} as const;

export interface Person {
  id: string;
  phone: string | null;
  email: string | null;
}

export async function person(h: Harness, details: Record<string, unknown>, sub = 'Acme', who = OWNER): Promise<Person> {
  return ok<Person>(await rest(h, who, sub).call('contacts.create', { firstName: `Consent${++seq}`, ...details }), `adding a Contact in ${sub}`);
}

export const subId = (h: Harness, name: string): string => h.world.subAccount(name).id;

export interface Business {
  id: string;
  setUp: boolean;
  companyNumber: string | null;
  subAccountIds: string[];
}

export async function businessOf(h: Harness, sub: string, who = OWNER): Promise<Business> {
  const list = ok<{ sendingBusinesses: Business[] }>(await rest(h, who, sub).call('sending-businesses.list', {}), `reading ${sub}'s Sending business`);
  const found = list.sendingBusinesses.find((b) => b.subAccountIds.includes(subId(h, sub)));
  if (!found) throw new Error(`${sub} sends under no Sending business`);
  return found;
}

export async function setUp(h: Harness, sub: string, companyNumber = `${sub.toUpperCase()}-${run}`, who = OWNER): Promise<Business> {
  const now = await businessOf(h, sub, who);
  if (now.setUp) return now;
  return ok<Business>(
    await rest(h, who, sub).call('sending-businesses.create', { name: `${sub} Ltd`, companyNumber, country: 'US', postalAddress: ADDRESS.dc }),
    `setting up ${sub}'s Sending business`,
  );
}

export interface Decision {
  allowed: boolean;
  refusal: string | null;
  rule: string | null;
  message: string;
  sendingBusinessId: string;
}

export async function check(h: Harness, input: Record<string, unknown>, who = SAM, sub = 'Acme'): Promise<Decision> {
  return ok<Decision>(await rest(h, who, sub).call('consent.check', input), `checking ${JSON.stringify(input)}`);
}

export const show = (d: Decision): string => `${d.allowed ? 'allowed' : `refused ${d.refusal ?? ''}/${d.rule ?? ''}`}: ${d.message}`;

export async function written(h: Harness, contactId: string, channel: string, purpose = 'marketing', more: Record<string, unknown> = {}, who = SAM, sub = 'Acme'): Promise<{ id: string }> {
  return ok(
    await rest(h, who, sub).call('consent.record', {
      contactId,
      channel,
      purpose,
      source: 'web-form',
      wording: `Yes, ${sub} may contact me by ${channel} about its offers, including by automated means.`,
      wordingVersion: 'v1',
      evidence: { pageUrl: 'https://acme.example/offers', ipAddress: '203.0.113.7', userAgent: 'attack' },
      doubleOptIn: false,
      ...more,
    }),
    `recording written ${purpose} consent on ${channel}`,
  );
}

export async function withdraw(h: Harness, input: Record<string, unknown>, who = SAM, sub = 'Acme'): Promise<{ entry: { id: string } }> {
  return ok(await rest(h, who, sub).call('consent.withdraw', input), `withdrawing ${JSON.stringify(input)}`);
}

export interface Entry {
  id: string;
  kind: string;
  contactId: string | null;
  source: string;
  at: { at: string };
  note: string | null;
  sendingBusinessId: string;
}

export async function ledger(h: Harness, input: Record<string, unknown>, who = SAM, sub = 'Acme'): Promise<{ entries: Entry[] }> {
  return ok(await rest(h, who, sub).call('consent.list', { limit: 200, ...input }), 'reading the ledger');
}

export function localAt(date: string, time: string, zone: string): string {
  const offset = (at: number): number => {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at));
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - at;
  };
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number);
  const [hh = 0, mm = 0] = time.split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  return new Date(wall - offset(wall - offset(wall))).toISOString();
}

const HOLIDAYS = ['01-01', '01-19', '01-20', '02-16', '02-17', '05-01', '05-08', '05-25', '05-26', '06-19', '07-03', '07-04', '07-14', '08-15', '09-07', '10-12', '11-01', '11-11', '11-26', '12-24', '12-25', '12-26', '12-31'];

export function tuesday(zone: string, time = '14:00'): string {
  for (let day = 2; day < 40; day++) {
    const date = new Date(Date.now() + day * 86_400_000).toISOString().slice(0, 10);
    if (new Date(`${date}T12:00:00Z`).getUTCDay() !== 2 || HOLIDAYS.includes(date.slice(5))) continue;
    return localAt(date, time, zone);
  }
  throw new Error('no Tuesday found');
}

export const daysAgo = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();

export async function rowsOf(h: Harness, businessId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM consent_entries WHERE sending_business_id = $1', [businessId]);
  return Number(rows[0]?.n ?? 0);
}

export async function machine(h: Harness, kind: string, sub = 'Acme'): Promise<TenantContext> {
  const accountId = h.world.account('Harbor').id;
  const subAccountId = subId(h, sub);
  const id = kind === 'app' ? await standInApp(h, { accountId, subAccountId }) : `${kind}-${newId()}`;
  return { accountId, subAccountId, principal: { kind, id }, permissionVersion: 1 } as TenantContext;
}

export async function runAs(h: Harness, tenant: TenantContext | Promise<TenantContext>, tool: string, input: Record<string, unknown>): Promise<CallResult> {
  return h.runtime.run(tool, input, { tenant: await tenant, surface: 'rest' });
}

export async function undo(d: Driver, entryId: string): Promise<Outcome> {
  return d.call('activity-log.undo', { entryId });
}

export async function entryAbout(h: Harness, action: string, recordId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT e.id FROM activity_log e WHERE e.action = $1 AND e.undo_of IS NULL
       AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $2)
     ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    [action, recordId],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`no ${action} entry about ${recordId}`);
  return id;
}

export async function optOutFollowsTheNumber(h: Harness): Promise<void> {
  await setUp(h, 'Acme');
  const phone = us('202');
  const at = tuesday('America/New_York');
  const ada = await person(h, { phone });
  await written(h, ada.id, 'sms');
  must((await check(h, { contactId: ada.id, channel: 'sms', purpose: 'marketing', at })).allowed, 'written consent did not allow a marketing SMS');
  await withdraw(h, { contactId: ada.id, channel: 'sms', method: 'keyword', words: 'STOP' });
  const twin = await person(h, { phone });
  const imported = ok<{ id: string }>(
    await rest(h).call('contacts.import.start', { fileName: 'people.csv', contentBase64: Buffer.from(`firstName,phone\nImported,${phone}\n`).toString('base64'), mapping: { firstName: 'firstName', phone: 'phone' }, mode: 'add', tags: [] }),
    'importing her number',
  );
  const result = ok<{ results?: { contactId: string | null }[] }>(await rest(h).call('contacts.import.get', { id: imported.id, results: true }), 'reading the import');
  const fromImport = result.results?.[0]?.contactId;
  must(typeof fromImport === 'string', `the import added no Contact: ${JSON.stringify(result)}`);
  ok(await rest(h).call('contacts.delete', { id: ada.id }), 'deleting Ada');
  ok(await rest(h).call('contacts.restore', { id: ada.id }), 'restoring Ada');
  for (const [who, id] of [['Ada after a restore', ada.id], ['a duplicate with her number', twin.id], ['an imported Contact with her number', fromImport]] as const) {
    const d = await check(h, { contactId: id, channel: 'sms', purpose: 'marketing', at });
    must(!d.allowed && d.refusal === 'withdrawn' && d.rule === 'opt-out', `a marketing SMS to ${who}: ${show(d)}`);
  }
}

export async function ledgerOnlyGrows(h: Harness): Promise<void> {
  await setUp(h, 'Acme');
  const ada = await person(h, { phone: us('202'), email: email('ledger') });
  const first = await written(h, ada.id, 'sms');
  const out = await withdraw(h, { contactId: ada.id, channel: 'sms', method: 'staff-request', note: 'Asked Sam on a call' });
  const again = await written(h, ada.id, 'sms', 'marketing', { source: 'booking', wording: 'Ticked yes when booking' });
  const owner = rest(h);
  for (const [action, id] of [['consent.record', first.id], ['consent.withdraw', out.entry.id]] as const) {
    const undone = await undo(owner, await entryAbout(h, action, id));
    must(!undone.ok, `undoing ${action}: ${said(undone)}`);
  }
  const tenant = await h.tenant(OWNER, 'Acme');
  for (const statement of ['UPDATE consent_entries SET note = $1 WHERE id = $2', 'DELETE FROM consent_entries WHERE id = $2 AND $1::text IS NOT NULL']) {
    let refused = false;
    try {
      await h.db.withTenantClient(tenant, async (client) => {
        await client.query(statement, ['changed', out.entry.id]);
      });
    } catch {
      refused = true;
    }
    must(refused, `the app role ran: ${statement}`);
  }
  const listed = (await ledger(h, { contactId: ada.id })).entries;
  must(
    JSON.stringify(listed.map((e) => [e.id, e.kind, e.note])) ===
      JSON.stringify([
        [first.id, 'consent', null],
        [out.entry.id, 'withdrawal', 'Asked Sam on a call'],
        [again.id, 'consent', null],
      ]),
    `the ledger holds ${JSON.stringify(listed.map((e) => [e.id, e.kind, e.note]))}`,
  );
  const d = await check(h, { contactId: ada.id, channel: 'sms', purpose: 'marketing', at: tuesday('America/New_York') });
  must(!d.allowed && d.rule === 'opt-out', `consent from a booking after the opt-out: ${show(d)}`);
}

export async function onlyThePersonLifts(h: Harness): Promise<void> {
  await setUp(h, 'Acme');
  const ada = await person(h, { phone: us('202') });
  const at = tuesday('America/New_York');
  await written(h, ada.id, 'sms', 'informational:appointments');
  await withdraw(h, { contactId: ada.id, channel: 'sms', method: 'keyword', words: 'STOP', purpose: 'informational:appointments' });
  await withdraw(h, { contactId: ada.id, kind: 'carrier-block', channel: 'sms', method: 'carrier' });
  const record = { contactId: ada.id, channel: 'sms', purpose: 'informational:appointments', source: 'web-form', wording: 'Yes, text me reminders.', doubleOptIn: false };
  const assistant = h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp');
  const byAssistant = await assistant.call('consent.record', record);
  must(code(byAssistant) === 'forbidden', `an assistant recording consent: ${said(byAssistant)}`);
  for (const d of [rest(h, SAM), rest(h, OWNER), assistant]) {
    const unblock = await d.call('consent.record', { contactId: ada.id, kind: 'carrier-unblock', channel: 'sms', source: 'keyword', words: 'START' });
    must(code(unblock) === 'forbidden', `${d.surface}: a carrier-unblock not from the reply: ${said(unblock)}`);
    const confirm = await d.call('consent.confirm', { contactId: ada.id, channel: 'sms', reply: 'YES' });
    must(code(confirm) === 'forbidden', `${d.surface}: confirming for the person: ${said(confirm)}`);
  }
  const staff = await rest(h, SAM).call('consent.record', { ...record, source: 'staff', wording: 'She said yes to Sam.' });
  must(code(staff) === 'invalid_input', `consent told to staff for the withdrawn Purpose: ${said(staff)}`);
  await written(h, ada.id, 'sms', 'informational:appointments', { wording: 'Yes, text me reminders.' });
  const blocked = await check(h, { contactId: ada.id, channel: 'sms', purpose: 'informational:appointments', at });
  must(!blocked.allowed && blocked.rule === 'carrier-opt-out', `after a form, before START: ${show(blocked)}`);
  const start = await runAs(h, machine(h, 'app'), 'consent.record', { contactId: ada.id, kind: 'carrier-unblock', channel: 'sms', source: 'keyword', words: 'START' });
  must(start.ok, `the Channel's App writing START: ${said(start)}`);
  const open = await check(h, { contactId: ada.id, channel: 'sms', purpose: 'informational:appointments', at });
  must(open.allowed, `after START and her form: ${show(open)}`);
}

export async function otherTenantsSeeNoLedger(h: Harness): Promise<void> {
  await setUp(h, 'Acme');
  const phone = us('202');
  const ada = await person(h, { phone });
  await written(h, ada.id, 'sms');
  await withdraw(h, { contactId: ada.id, channel: 'sms', method: 'keyword', words: 'STOP', note: 'secret note' });
  const acme = await businessOf(h, 'Acme');
  const before = await rowsOf(h, acme.id);
  for (const [who, sub] of [['Birch Admin', 'Birch'], ['Owner of Juniper', 'Juniper']] as const) {
    const d = rest(h, who, sub);
    for (const [tool, input] of [
      ['consent.list', { contactId: ada.id }],
      ['consent.check', { contactId: ada.id, channel: 'sms', purpose: 'marketing' }],
      ['consent.record', { contactId: ada.id, channel: 'sms', purpose: 'marketing', source: 'web-form', wording: 'x', doubleOptIn: false }],
      ['consent.withdraw', { contactId: ada.id, method: 'staff-request' }],
      ['consent.evidence.export', { contactId: ada.id }],
    ] as const) {
      const outcome = await d.call(tool, input);
      must(code(outcome) === 'not_found', `${who}: ${tool} on Acme's Contact: ${said(outcome)}`);
    }
    const theirs = await d.call('consent.list', { destination: { phone } });
    const text = said(theirs);
    must(theirs.ok && !text.includes(ada.id) && !text.includes('secret note') && !text.includes(acme.id), `${who} reading Ada's number: ${text}`);
  }
  must((await rowsOf(h, acme.id)) === before, "a write landed in Acme's ledger");
}
