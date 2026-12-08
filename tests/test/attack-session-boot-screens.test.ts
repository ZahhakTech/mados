// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserPage, HarnessBrowser } from '../src/browser.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await boot();
  browser = await h.browser();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const OWNER = 'Owner of Harbor';
const ADMIN = 'Admin of Harbor';
const WAIT = 30_000;
const QUIET_MS = 3_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const said = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 200)}` : `${o.error.code}: ${o.error.message}`);
const rest = (who: string, place: string | null): Driver => h.as(who, { subAccount: place }).driver('rest');
function ok<T>(o: Outcome, what: string): T {
  if (!o.ok) throw new Error(`${what}: ${said(o)}`);
  return o.data as T;
}
async function until(check: () => Promise<boolean>, ms = WAIT): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check().catch(() => false)) return true;
    await sleep(250);
  }
  return false;
}

type Screen = 'home' | 'contacts' | 'contact' | 'workflows' | 'payments';
const SCREENS: readonly Screen[] = ['home', 'contacts', 'contact', 'workflows', 'payments'];

const BUDGET: Readonly<Record<'Sam' | typeof OWNER, Record<Screen, number>>> = {
  Sam: { home: 32, contacts: 23, contact: 32, workflows: 22, payments: 20 },
  [OWNER]: { home: 34, contacts: 25, contact: 34, workflows: 24, payments: 22 },
};

interface Count {
  total: number;
  byTool: Record<string, number>;
  signedInTheme: number;
  ringPolls: number;
}

let contactId = '';
let making: Promise<void> | undefined;
const patient = (): Promise<void> => (making ??= makePatient());
async function makePatient(): Promise<void> {
  const made = ok<{ id: string }>(
    await rest(OWNER, 'Acme').call('contacts.create', { firstName: 'Marisol', lastName: 'Vega', email: 'marisol.vega@baysidedental.example', phone: '+14155550142', source: 'referral' }),
    'a patient of Acme',
  );
  contactId = made.id;
}

function pathOf(screen: Screen): string {
  switch (screen) {
    case 'home':
      return browser.path('Acme', 'home');
    case 'contacts':
      return browser.path('Acme', 'contacts');
    case 'contact':
      return browser.path('Acme', `contacts/${contactId}`);
    case 'workflows':
      return browser.path('Acme', 'automation');
    case 'payments':
      return browser.path('Acme', 'payments');
  }
}

const toolOf = (url: URL): string => url.pathname.replace(/^\/api\//, '').split('/').join('.');

async function countScreen(as: string, screen: Screen): Promise<Count> {
  const page = await browser.page({ as, subAccount: 'Acme' });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    const count: Count = { total: 0, byTool: {}, signedInTheme: 0, ringPolls: 0 };
    let last = Date.now();
    page.on('request', (r) => {
      const url = new URL(r.url());
      if (url.origin !== browser.origin || !url.pathname.startsWith('/api/')) return;
      const tool = toolOf(url);
      if (tool === 'calls.list' && url.searchParams.get('ringing') === 'true') {
        count.ringPolls++;
        return;
      }
      count.total++;
      count.byTool[tool] = (count.byTool[tool] ?? 0) + 1;
      if (tool === 'brands.theme.get' && r.headers()['authorization'] !== undefined) count.signedInTheme++;
      last = Date.now();
    });
    last = Date.now();
    await page.goto(pathOf(screen));
    await page.locator('nav a[data-module]').first().waitFor({ state: 'visible', timeout: WAIT });
    const end = Date.now() + 60_000;
    while (Date.now() - last < QUIET_MS && Date.now() < end) await sleep(200);
    return count;
  } finally {
    await page.context().close().catch(() => undefined);
  }
}

describe('/api calls per screen on a fresh load, with the boot read', () => {
  for (const who of ['Sam', OWNER] as const) {
    for (const screen of SCREENS) {
      it(`${who}: ${screen} asks no brands.menu.get, no signed-in brands.theme.get, at most two session.boot, and stays within its budget of ${BUDGET[who][screen]} calls`, async () => {
        await patient();
        expect(contactId, 'guard: a Contact to open').not.toBe('');
        const count = await countScreen(who, screen);
        const tally = Object.entries(count.byTool)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([t, n]) => `${t}=${n}`)
          .join(' ');
        console.log(`CALLS ${who.replace(/ /g, '_')} ${screen} total=${count.total} session.boot=${count.byTool['session.boot'] ?? 0} brands.menu.get=${count.byTool['brands.menu.get'] ?? 0} signed-in-theme=${count.signedInTheme} session.get=${count.byTool['session.get'] ?? 0} ring-polls=${count.ringPolls} | ${tally}`);
        expect(
          {
            'brands.menu.get': count.byTool['brands.menu.get'] ?? 0,
            'signed-in brands.theme.get': count.signedInTheme,
            'session.boot at most 2': (count.byTool['session.boot'] ?? 0) <= 2,
            [`total at most ${BUDGET[who][screen]}`]: count.total <= BUDGET[who][screen],
          },
          `${who} on ${screen}: ${count.total} calls: ${tally}`,
        ).toEqual({ 'brands.menu.get': 0, 'signed-in brands.theme.get': 0, 'session.boot at most 2': true, [`total at most ${BUDGET[who][screen]}`]: true });
      }, 120_000);
    }
  }
});

async function sidebar(page: BrowserPage): Promise<string[]> {
  type Link = { getAttribute(name: string): string | null };
  return page.locator('nav a[data-module]').evaluateAll((links: Link[]) => links.map((a) => a.getAttribute('data-module') ?? ''));
}

async function awayAndBack(page: BrowserPage): Promise<void> {
  await sleep(2_500);
  await page.locator('nav a[data-module="conversations"]').first().click();
  await page.waitForURL(/\/conversations/, { timeout: WAIT });
  await sleep(500);
  if ((await page.locator('nav a[data-module="contacts"]').count()) === 0) await page.locator('[data-menu-group="crm"] button').first().click();
  await page.locator('nav a[data-module="contacts"]').first().click();
  await page.waitForURL(/\/contacts(\?|$)/, { timeout: WAIT });
}

const marker = (page: BrowserPage) => page.evaluate(() => (globalThis as unknown as { __kimsTab?: string }).__kimsTab ?? null);

describe("an Admin changes Kim's Role while Kim's Contacts tab is open", () => {
  it("narrowed: the stale Add and a call with the tab's session are refused at once; after moving away and back, Add and Opportunities are gone; widened, they and Payments come back", async () => {
    const admin = rest(ADMIN, null);
    const kim = h.world.user('Kim').id;
    const role = ok<{ id: string }>(
      await admin.call('roles.create', { name: 'Reception desk', rights: { contacts: ['view', 'create', 'edit'], opportunities: ['view'], conversations: ['view'] } }),
      "Harbor's Admin makes the Reception desk Role",
    );
    ok(await admin.call('users.role.set', { userId: kim, role: { roleId: role.id } }), 'and gives it to Kim');
    const page = await browser.page({ as: 'Kim', subAccount: 'Acme' });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      let headers: Record<string, string> | null = null;
      page.on('request', (r) => {
        const url = new URL(r.url());
        if (url.origin === browser.origin && url.pathname.startsWith('/api/') && r.method() === 'GET' && r.headers()['sub-account-id'] !== undefined) headers = r.headers();
      });
      await page.goto(browser.path('Acme', 'contacts'));
      const add = page.getByTestId('add-record-button');
      await add.waitFor({ state: 'visible', timeout: WAIT });
      expect(await until(async () => (await sidebar(page)).includes('opportunities')), `before: Opportunities in Kim's sidebar: ${JSON.stringify(await sidebar(page))}`).toBe(true);
      expect(await sidebar(page), 'before: no Payments').not.toContain('payments');
      await page.evaluate(() => {
        (globalThis as unknown as { __kimsTab?: string }).__kimsTab = 'open since before the change';
      });

      ok(await admin.call('roles.update', { id: role.id, rights: { contacts: ['view', 'edit'], conversations: ['view'] } }), 'the Admin takes away adding Contacts and Opportunities');

      await add.click();
      await page.getByTestId('add-record').waitFor({ state: 'visible', timeout: WAIT });
      for (const [field, value] of [
        ['add-firstName', 'Priya'],
        ['add-lastName', 'Raman'],
        ['add-email', 'priya.raman@baysidedental.example'],
      ] as const) {
        if ((await page.getByTestId(field).count()) > 0) await page.getByTestId(field).fill(value);
      }
      const answered = page.waitForResponse((r) => r.url().includes('/api/contacts/create'), { timeout: WAIT });
      await page.getByTestId('add-record-save').click();
      expect((await answered).status(), "the stale Add's save").toBe(403);
      await page.keyboard.press('Escape');
      expect(headers, "guard: the tab's own request headers").not.toBeNull();
      const tab = { ...(headers ?? {}), 'content-type': 'application/json', 'operation-id': `kims-tab-${Date.now()}` };
      const direct = await page.request.post(`${browser.origin}/api/contacts/create`, { headers: tab, data: { firstName: 'Tomás', lastName: 'Herrera', email: 'tomas.herrera@baysidedental.example' } });
      expect(direct.status(), `contacts.create with the tab's session: ${await direct.text()}`).toBe(403);
      const listed = await page.request.get(`${browser.origin}/api/opportunities/list`, { headers: headers ?? {} });
      expect(listed.status(), `opportunities.list with the tab's session: ${await listed.text()}`).toBe(403);
      for (const email of ['priya.raman@baysidedental.example', 'tomas.herrera@baysidedental.example']) {
        const found = ok<{ contacts: unknown[] }>(await rest(ADMIN, 'Acme').call('contacts.list', { filter: { field: 'email', op: 'is', value: email } }), 'looking for a refused Contact');
        expect(found.contacts, `no Contact ${email} was added`).toEqual([]);
      }

      await awayAndBack(page);
      expect(await marker(page), 'the same tab, never reloaded').toBe('open since before the change');
      expect(await until(async () => (await page.getByTestId('add-record-button').count()) === 0 && !(await sidebar(page)).includes('opportunities'), 15_000), `narrowed: Add ${await page.getByTestId('add-record-button').count()}, sidebar ${JSON.stringify(await sidebar(page))}`).toBe(true);

      ok(
        await admin.call('roles.update', { id: role.id, rights: { contacts: ['view', 'create', 'edit'], opportunities: ['view'], conversations: ['view'], payments: ['view'] } }),
        'the Admin gives them back, with Payments',
      );
      await awayAndBack(page);
      expect(await marker(page), 'still the same tab').toBe('open since before the change');
      expect(
        await until(async () => (await page.getByTestId('add-record-button').count()) > 0 && (await sidebar(page)).includes('opportunities') && (await sidebar(page)).includes('payments'), 15_000),
        `widened: Add ${await page.getByTestId('add-record-button').count()}, sidebar ${JSON.stringify(await sidebar(page))}`,
      ).toBe(true);
    } finally {
      await page.context().close().catch(() => undefined);
      await admin.call('users.role.set', { userId: kim, role: { builtIn: 'user' } });
    }
  }, 240_000);
});

describe("a Role change and a screen that asks nothing of the boot read", () => {
  it("regression: moving from Contacts to Conversations after the Role changes removes Payments from the sidebar", async () => {
    const admin = rest(ADMIN, null);
    const kim = h.world.user('Kim').id;
    const role = ok<{ id: string }>(
      await admin.call('roles.create', { name: 'Front office', rights: { contacts: ['view', 'create', 'edit'], conversations: ['view'], payments: ['view'] } }),
      "Harbor's Admin makes the Front office Role",
    );
    ok(await admin.call('users.role.set', { userId: kim, role: { roleId: role.id } }), 'and gives it to Kim');
    const page = await browser.page({ as: 'Kim', subAccount: 'Acme' });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(browser.path('Acme', 'contacts'));
      expect(await until(async () => (await sidebar(page)).includes('payments')), `before: Payments in Kim's sidebar: ${JSON.stringify(await sidebar(page))}`).toBe(true);
      ok(await admin.call('roles.update', { id: role.id, rights: { contacts: ['view', 'create', 'edit'], conversations: ['view'] } }), 'the Admin takes Payments away');
      await sleep(2_500);
      await page.locator('nav a[data-module="conversations"]').first().click();
      await page.waitForURL(/\/conversations/, { timeout: WAIT });
      expect(await until(async () => !(await sidebar(page)).includes('payments'), 15_000), `on Conversations: ${JSON.stringify(await sidebar(page))}`).toBe(true);
    } finally {
      await page.context().close().catch(() => undefined);
      await admin.call('users.role.set', { userId: kim, role: { builtIn: 'user' } });
    }
  }, 180_000);
});
