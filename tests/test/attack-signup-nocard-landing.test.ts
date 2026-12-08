// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { NEUTRAL_HOST, boot, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { signIn } from '../src/sign-in.ts';
import { signUpWithCard } from '../src/sign-up.ts';

let h: Harness;
let n = 0;
const PASSWORD = 'correct horse battery staple 2026';

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const said = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`);
function ok<T>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${said(outcome)}`);
  return outcome.data as T;
}

const neutral = (address: string): Driver =>
  restDriver({ registry: h.registry, client: h.client, fetch: (url, init) => h.fetch(url, { ...init, headers: { ...init.headers, 'x-forwarded-for': address } }), host: NEUTRAL_HOST, subAccountId: null, token: () => Promise.resolve(null) });

async function signedUp(kind: 'agency' | 'single-business'): Promise<{ email: string; host: string; accountId: string }> {
  const i = ++n;
  const email = `owner${i}.${Date.now().toString(36)}@nocard-landing.example`;
  const made = await signUpWithCard(h, neutral(`198.18.79.${i}`), { name: 'Robin', accountName: `No Card ${i} ${randomBytes(3).toString('hex')}`, email, kind });
  signIn(h).setPasswordFor(made.id, made.email, PASSWORD);
  return { email: made.email, host: made.host, accountId: made.id };
}

async function signedInTab(s: { email: string; host: string }) {
  const browser = await h.browser();
  const page = await browser.page({ host: s.host });
  await page.goto(`https://${s.host}/`);
  await page.locator('#sign-in-password').waitFor({ state: 'visible', timeout: 60_000 });
  await page.locator('#sign-in-email').fill(s.email);
  await page.locator('#sign-in-password').fill(PASSWORD);
  await page.locator('[data-testid="sign-in-submit"]').click();
  const signedIn = (url: URL) => url.host === s.host && !url.pathname.startsWith('/sign-in') && !url.pathname.startsWith('/oauth/');
  await page.waitForURL(signedIn, { timeout: 60_000 });
  return page;
}

it('creates the empty single-business owner’s workspace on first sign-in and reopens that same business on the next sign-in', async () => {
  const signup = await signedUp('single-business');
  const owner = (await h.signedIn(signup.email)).driver('rest');
  const workspaces = async () => ok<{ clients: { id: string }[] }>(await owner.call('clients.list', {}), 'read the owner’s workspaces').clients;
  expect(await workspaces()).toEqual([]);
  const first = await signedInTab(signup);
  try {
    await expect.poll(async () => (await workspaces()).length, { timeout: 30_000 }).toBe(1);
    const [workspace] = await workspaces();
    if (!workspace) throw Error('Expected the new business workspace');
    const home = '/s/' + workspace.id + '/home';
    await first.waitForURL(url => url.pathname === home, { timeout: 30_000 });
    const second = await signedInTab(signup);
    try {
      await second.waitForURL(url => url.pathname === home, { timeout: 30_000 });
      await second.goto('https://' + signup.host + '/agency/settings/billing');
      await second.waitForURL(url => url.pathname === '/s/' + workspace.id + '/settings/billing', { timeout: 30_000 });
      await second.getByTestId('settings-billing').waitFor();
      expect((await workspaces()).map(row => row.id)).toEqual([workspace.id]);
    } finally { await second.close(); }
  } finally { await first.close(); }
}, 180_000);

describe("the billing screen's Active Sub-accounts card", () => {
  it('regression: a Studio agency with its own workspace and 3 clients reads "Open: 4 of 4" and "Used this period: 0", not "0 active from"', async () => {
    const s = await signedUp('agency');
    const owner = (await h.signedIn(s.email)).driver('rest');
    ok(await owner.call('billing.subscription.start', { planId: 'studio', paymentMethodToken: 'fake_pm_visa_4242' }), 'starting the Studio Plan with a card');
    for (const name of ['North Clinic', 'South Clinic', 'East Clinic']) ok(await owner.call('clients.create', { name, timeZone: 'Europe/London' }), `adding ${name}`);
    const { clients } = ok<{ clients: { name: string; operatingBusiness?: true }[] }>(await owner.call('clients.list', {}), 'read the four open workspaces');
    expect(clients.filter((client) => client.operatingBusiness)).toHaveLength(1);
    expect(clients.filter((client) => !client.operatingBusiness).map((client) => client.name).sort()).toEqual(['East Clinic', 'North Clinic', 'South Clinic']);
    const b = ok<{ status: string; plan: { id: string } | null }>(await owner.call('billing.get', {}), 'reading billing');
    const page = await signedInTab(s);
    await page.goto(`https://${s.host}/agency/settings/billing`);
    await page.locator('[data-testid="billing-active"]').waitFor({ state: 'visible', timeout: 60_000 });
    await settle(3_000);
    const card = (await page.locator('[data-testid="billing-active"]').innerText()).replace(/\s+/g, ' ');
    const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    expect(
      { open: text.includes('Open: 4 of 4'), used: text.includes('Used this period: 0'), zeroActive: /\b0 active from/.test(text) },
      `${b.plan?.id ?? 'no plan'} ${b.status} | card: ${card}`,
    ).toEqual({ open: true, used: true, zeroActive: false });
  }, 5 * 60_000);
});

it('a no-match business search still takes a Free agency to the upgrade choice before its first client', async () => {
  const agency = await signedUp('agency');
  const page = await signedInTab(agency);
  try {
    await page.goto(`https://${agency.host}/agency/clients?q=NoMatchingBakeryInTheList`);
    await page.getByRole('button', { name: 'Clear filters', exact: true }).waitFor({ state: 'visible' });
    await page.getByTestId('create-client-open').click();
    const dialog = page.getByTestId('create-client');
    await dialog.waitFor({ state: 'visible' });
    expect(await dialog.getByTestId('plan-room-choose').isVisible(), 'Free includes the agency workspace even when it is filtered out').toBe(true);
    expect(await dialog.getByTestId('client-start-from').count(), 'starter choices require a client slot').toBe(0);
  } finally {
    await page.close();
  }
}, 300_000);

it('offers workspace management actions only where the Owner can use them', async () => {
  const agency = await signedUp('agency');
  const owner = (await h.signedIn(agency.email, { subAccountId: null })).driver('rest');
  const { clients } = ok<{ clients: { id: string; name: string; operatingBusiness?: true }[] }>(await owner.call('clients.list', {}), 'read the agency workspace');
  const own = clients.find((client) => client.operatingBusiness);
  if (!own) throw new Error('The agency should have an operating workspace');
  ok(await owner.call('billing.plan.change', { planId: 'studio', paymentMethodToken: 'fake_pm_visa_4242' }), 'start a synthetic Studio trial');
  const client = ok<{ id: string; name: string }>(await owner.call('clients.create', { name: 'Dovetail Books' }), 'open a separate client workspace');
  const page = await signedInTab(agency);
  const origin = 'https://' + agency.host;
  try {
    for (const [workspace, mutable] of [[own, false], [client, true]] as const) {
      await page.goto(origin + '/agency/clients');
      await page.getByTestId('client-menu-' + workspace.name).click();
      await page.getByTestId('client-manage-' + workspace.name).waitFor({ state: 'visible' });
      expect(await page.getByRole('menuitem', { name: 'Pause', exact: true }).count()).toBe(mutable ? 1 : 0);
      if (!mutable) {
        expect(await page.getByRole('menuitem', { name: /^(Delete|Hand over)$/i }).count()).toBe(0);
      }
      await page.getByTestId('client-manage-' + workspace.name).click();
      await page.getByTestId('client-open').waitFor({ state: 'visible' });
      await page.getByTestId('client-actions').click();
      await page.getByTestId('client-snapshot-open').waitFor({ state: 'visible' });
      for (const id of ['client-pause', 'client-delete', 'client-hand-over']) {
        expect(await page.getByTestId(id).count(), workspace.name + ' ' + id).toBe(mutable ? 1 : 0);
      }
      await page.goto(origin + '/agency/clients/' + workspace.id + '?tab=handover');
      await page.getByTestId('client-name').waitFor({ state: 'visible' });
      if (mutable) await page.getByTestId('handover-start').waitFor({ state: 'visible' });
      else {
        expect(await page.getByTestId('client-tab-handover').count()).toBe(0);
        expect(await page.getByTestId('handover-start').count()).toBe(0);
      }
    }
  } finally {
    await page.close();
  }
}, 300_000);
