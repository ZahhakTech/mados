// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { defineTool, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { defaultTools, type BootOptions, type Driver, type Harness, type Outcome, type ToolFactory } from '../src/index.ts';
import { bootWithBay, type AccessHarness } from './access/support.ts';

export const OWNER = 'Owner of Harbor';
export const ADMIN = 'Admin of Harbor';
export const JUNIPER = 'Owner of Juniper';
export const KESTREL = 'Owner of Kestrel';

export interface TestDns {
  setTxt(name: string, values: string[]): void;
  setCname(name: string, targets: string[]): void;
}

function dnsOf(h: Harness): TestDns {
  const set = (type: string, host: string, values: string[]) => {
    h.fakes.dns.remove(type, host);
    h.fakes.dns.publish(values.map((value) => ({ type, host, value })));
  };
  return { setTxt: (name, values) => set('TXT', name, values), setCname: (name, targets) => set('CNAME', name, targets) };
}

export function publishSending(dns: TestDns, domain: string, neutralDomain = 'brand-host.net'): void {
  dns.setTxt(domain, [`v=spf1 include:_spf.${neutralDomain} ~all`]);
  dns.setTxt(`brand._domainkey.${domain}`, ['v=DKIM1; k=rsa; p=MIGfMA0']);
  dns.setTxt(`_dmarc.${domain}`, ['v=DMARC1; p=none']);
  dns.setCname(`bounces.${domain}`, [`bounces.${neutralDomain}`]);
}

export function paymentAccountOf(accountId: string): string {
  const hex = createHash('sha256').update(`fixture-payment-account:${accountId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable' } as const;

export function fixturePayments(): AnyTool[] {
  const list = defineTool({
    name: 'payments.accounts.list',
    title: 'List Payment accounts (fixture)',
    description: "Fixture: the caller's Account's one Payment account, which can take payments and whose negative balances the provider carries.",
    input: z.object({}),
    output: z.object({
      accounts: z.array(z.object({ id: z.string(), subAccountId: z.string().nullable(), canTakePayments: z.boolean(), provider: z.string(), lossesCarriedBy: z.string().nullable() })),
    }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    undo: { none: 'A read.' },
    caps: {},
    spends: false,
    permission: { module: 'payments', action: 'view' },
    principals: ['user', 'connected-assistant', 'in-app-assistant', 'routine'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: COPY,
    examples: [{}],
    handler: (_input, context) =>
      Promise.resolve({
        accounts: [{ id: paymentAccountOf(context.tenant.accountId), subAccountId: null, canTakePayments: true, provider: 'fake', lossesCarriedBy: 'provider' }],
      }),
  });
  return [list];
}

export interface AccountHarness extends AccessHarness {
  dns: TestDns;
}

export async function bootAccount(options: Omit<BootOptions, 'database'> & { tools?: ToolFactory } = {}): Promise<AccountHarness> {
  const { tools = defaultTools, ...others } = options;
  const fixtures = fixturePayments();
  const replaced = new Set(fixtures.map((t) => t.name));
  const h = await bootWithBay({ ...others, tools: (deps) => [...tools(deps).filter((t) => !replaced.has(t.name)), ...fixtures] });
  return Object.assign(h, { dns: dnsOf(h) });
}

export function rest(h: Harness, who: string = OWNER, subAccount: string | null = null): Driver {
  return h.as(who, { subAccount }).driver('rest');
}

export function ok<T = Record<string, unknown>>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  return outcome.data as T;
}

export function code(outcome: Outcome): string {
  return outcome.ok ? 'ok' : outcome.error.code;
}

export const said = (outcome: Outcome) => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 300)}` : JSON.stringify(outcome.error));

export function entryOf(outcome: Outcome, what: string): string {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  const id = (outcome.operation as { entryId?: string } | null)?.entryId;
  if (!id) throw new Error(`${what}: the write names no Activity log entry`);
  return id;
}

let names = 0;
export const fresh = (base: string) => `${base} ${process.pid}-${++names}`;
export const freshHost = (label: string) => `${label}-${process.pid}-${++names}.example`;

export interface BrandOut {
  id: string;
  name: string;
  linkHost: string;
  appHost: string;
  email: { domain: string; neutral: boolean };
  domains: { host: string; purpose: string; status: string; verification: { name: string; value: string } }[];
  subAccountIds: string[];
}

export async function brands(d: Driver): Promise<BrandOut[]> {
  return ok<{ brands: BrandOut[] }>(await d.call('brands.list', {}), 'listing Brands').brands;
}

export async function brandNamed(d: Driver, name: string): Promise<BrandOut> {
  const found = (await brands(d)).find((b) => b.name === name);
  if (!found) throw new Error(`no Brand ${name}`);
  return found;
}

export async function provenDomain(h: AccountHarness, d: Driver, brandId: string, host: string, purpose: string): Promise<void> {
  const added = ok<{ verification: { name: string; value: string } }>(await d.call('brands.domains.add', { brandId, host, purpose }), `adding ${host}`);
  h.dns.setTxt(added.verification.name, [added.verification.value]);
  ok(await d.call('brands.domains.verify', { brandId, host }), `verifying ${host}`);
}

export interface ClientOut {
  id: string;
  name: string;
  brandId: string;
  clientPlanId: string | null;
  pausedAt: string | null;
  deletedAt: string | null;
  tags: string[];
}

export async function newClient(h: Harness, brandId?: string): Promise<ClientOut> {
  return ok<ClientOut>(await rest(h).call('clients.create', { name: fresh('Client'), timeZone: 'Europe/London', ...(brandId ? { brandId } : {}) }), 'creating a Sub-account');
}

export async function sellThrough(h: Harness, brandId: string): Promise<void> {
  const accountId = h.world.account('Harbor').id;
  const paymentAccountId = paymentAccountOf(accountId);
  await h.pools.admin.query(
    `INSERT INTO payments.accounts (account_id, id, provider, provider_account_id, status, losses_carried_by, created_at)
     VALUES ($1, $2, 'fake', $3, 'ready', 'provider', now()) ON CONFLICT DO NOTHING`,
    [accountId, paymentAccountId, `acct_fake_fixture_${paymentAccountId.replace(/-/g, '').slice(0, 16)}`],
  );
  const out = await rest(h).call('brands.payment-account.set', { brandId, paymentAccountId });
  if (!out.ok && !/already as given/.test(out.error.message)) throw new Error(`choosing the Payment account: ${JSON.stringify(out.error)}`);
}

export async function plan(h: Harness, brandId: string, modules: string[]): Promise<{ id: string }> {
  return ok(await rest(h).call('client-plans.create', { brandId, name: fresh('Plan'), price: { amountMicros: 99_000_000, currency: 'USD' }, interval: 'month', modules }), 'creating a plan');
}

export interface FeatureOut {
  module: string;
  on: boolean;
  setBy: string;
}

export async function features(h: Harness, subAccountId: string): Promise<Record<string, boolean>> {
  const seats = ok<{ features: FeatureOut[] }>(await rest(h).call('client-plans.seats.get', { subAccountId }), 'reading switches');
  return Object.fromEntries(seats.features.map((f) => [f.module, f.on]));
}

function must(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

export async function brandsStayInTheirAccount(h: AccountHarness): Promise<void> {
  const harbor = rest(h);
  const bay = await brandNamed(harbor, 'Bay');
  for (const d of h.as(KESTREL).drivers) {
    const listed = await brands(d);
    must(!listed.some((b) => b.id === bay.id), `Kestrel lists Harbor's Brand over ${d.surface}`);
    for (const [tool, input] of [
      ['brands.update', { id: bay.id, name: fresh('Taken') }],
      ['brands.css.set', { brandId: bay.id, css: '.x { color: red; }' }],
      ['brands.menu.get', { brandId: bay.id }],
      ['brands.domains.add', { brandId: bay.id, host: freshHost('steal'), purpose: 'app' }],
      ['brands.delete', { id: bay.id }],
    ] as const) {
      const out = await d.call(tool, input);
      must(code(out) === 'not_found', `${tool} on Harbor's Brand from Kestrel over ${d.surface}: ${said(out)}`);
    }
  }
}

export async function lockedSettingHolds(h: AccountHarness): Promise<void> {
  const acme = h.world.subAccount('Acme').id;
  const lock = await rest(h).call('clients.settings.lock', { id: acme, settings: ['name'], locked: true });
  if (!lock.ok && !/already/.test(lock.error.message)) throw new Error(`locking Acme's name: ${said(lock)}`);
  for (const d of h.as('Acme Admin', { subAccount: 'Acme' }).drivers) {
    const out = await d.call('clients.update', { id: acme, name: fresh('Renamed') });
    must(code(out) === 'forbidden', `Acme's Admin renamed Acme over ${d.surface} though Harbor locked its name: ${said(out)}`);
  }
  const { rows } = await h.pools.admin.query<{ name: string }>('SELECT name FROM sub_accounts WHERE id = $1', [acme]);
  must(rows[0]?.name === 'Acme', `Acme is named ${rows[0]?.name ?? '(gone)'} now`);
}

export async function switchedOffLeavesMenu(h: AccountHarness): Promise<void> {
  const acme = h.world.subAccount('Acme').id;
  const off = await rest(h).call('clients.features.set', { target: { subAccountId: acme }, features: { reputation: false } });
  if (!off.ok && !/already/.test(off.error.message)) throw new Error(`switching Reputation off: ${said(off)}`);
  for (const who of ['Acme User', 'Acme Admin']) {
    const menu = ok<{ items: { key: string }[] }>(await rest(h, who, 'Acme').call('brands.menu.get', {}), `${who}'s menu`);
    must(menu.items.length > 0, `${who}'s menu is empty`);
    must(!menu.items.some((i) => i.key === 'reputation'), `${who}'s menu shows Reputation, which Harbor switched off for Acme`);
  }
}

export async function withdrawnOfferStays(h: AccountHarness): Promise<void> {
  const client = await newClient(h);
  const offer = ok<{ id: string }>(await rest(h).call('handovers.start', { subAccountId: client.id, toAccountId: h.world.account('Kestrel').id }), 'offering');
  ok(await rest(h).call('handovers.cancel', { id: offer.id }), 'withdrawing');
  const accepted = await rest(h, KESTREL).call('handovers.accept', { id: offer.id });
  must(!accepted.ok, `Kestrel accepted a withdrawn offer: ${said(accepted)}`);
  const { rows } = await h.pools.admin.query<{ account_id: string }>('SELECT account_id FROM sub_accounts WHERE id = $1', [client.id]);
  must(rows[0]?.account_id === h.world.account('Harbor').id, 'the Sub-account of a withdrawn offer moved');
}

export async function domainNeedsProof(h: AccountHarness): Promise<void> {
  const harbor = rest(h);
  const bay = await brandNamed(harbor, 'Bay');
  const host = freshHost('unproven');
  ok(await harbor.call('brands.domains.add', { brandId: bay.id, host, purpose: 'app' }), 'adding the domain');
  h.dns.setTxt(`_brand-verify.${host}`, ['brand-verify=somebody-elses-token']);
  for (const d of h.as(OWNER).drivers) {
    const out = await d.call('brands.domains.verify', { brandId: bay.id, host });
    must(code(out) === 'invalid_input', `${host} verified with no ownership record over ${d.surface}: ${said(out)}`);
  }
  const after = await brandNamed(harbor, 'Bay');
  must(after.appHost === bay.appHost, `Bay answers on ${after.appHost} with no proof`);
  must(after.domains.find((x) => x.host === host)?.status === 'pending', `${host} is not pending any more`);
}
