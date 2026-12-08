// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import type { BrowserPage } from '../src/browser.ts';
import { asRole } from './attack-records.ts';

const OWNER = 'Owner of Harbor';
const WAIT = 30_000;

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const rest = (who: string, subAccount: string | null): Driver => h.as(who, { subAccount }).driver('rest');
const harbor = (): Driver => rest(OWNER, null);
const sub = (name: string): string => h.world.subAccount(name).id;
const tag = (): string => randomUUID().slice(0, 6);
const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const why = (outcome: Outcome): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 200)}` : `${outcome.error.code}: ${outcome.error.message}`);

function ok<T = Record<string, unknown>>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  return outcome.data as T;
}

interface Item {
  key: string;
  hidden?: boolean;
  label?: string;
}
type Entry = { type: 'item'; key: string; hidden?: boolean } | { type: 'group'; id: string; label: string; hidden?: boolean; items: Item[] };
interface Layout {
  id: string;
  name: string;
  entries: Entry[];
  subAccountIds: string[];
}

function defaultEntries(): Entry[] {
  const items = (...keys: string[]): Item[] => keys.map((key) => ({ key, hidden: false }));
  return [
    { type: 'item', key: 'home', hidden: false },
    { type: 'item', key: 'conversations', hidden: false },
    { type: 'group', id: 'crm', label: 'CRM', hidden: false, items: items('contacts', 'companies', 'opportunities', 'tasks', 'calendars') },
    { type: 'group', id: 'ai', label: 'AI', hidden: false, items: items('ai-agents') },
    { type: 'group', id: 'automation', label: 'Automation', hidden: false, items: items('automation') },
    { type: 'group', id: 'marketing', label: 'Marketing', hidden: false, items: items('marketing') },
    { type: 'item', key: 'reputation', hidden: false },
    { type: 'group', id: 'sites', label: 'Sites', hidden: false, items: items('sites') },
    { type: 'item', key: 'media', hidden: false },
    { type: 'group', id: 'reporting', label: 'Reporting', hidden: false, items: items('reporting') },
    { type: 'group', id: 'commerce', label: 'Commerce', hidden: false, items: items('payments') },
    { type: 'group', id: 'client-apps', label: 'Client Apps', hidden: false, items: items('memberships') },
    { type: 'item', key: 'marketplace', hidden: false },
  ];
}

const withCrmNamed = (label: string): Entry[] => defaultEntries().map((e) => (e.type === 'group' && e.id === 'crm' ? { ...e, label } : e));
const withReputationHidden = (): Entry[] => defaultEntries().map((e) => (e.type === 'item' && e.key === 'reputation' ? { ...e, hidden: true } : e));

async function makeLayout(entries: Entry[], name = `Clinics ${tag()}`): Promise<Layout> {
  return ok<Layout>(await harbor().call('menu.layouts.create', { name, entries }), 'adding a layout');
}
async function assign(layoutId: string | null, names: string[]): Promise<void> {
  ok(await harbor().call('menu.layouts.assign', { layoutId, subAccountIds: names.map(sub) }), `assigning ${layoutId ?? 'Default'} to ${names.join(', ')}`);
}
async function layouts(): Promise<Layout[]> {
  return ok<{ layouts: Layout[] }>(await harbor().call('menu.layouts.list', {}), 'listing layouts').layouts;
}
async function layoutOf(who: string, place: string): Promise<{ id: string; entries: Entry[] } | null> {
  return ok<{ layout: { id: string; entries: Entry[] } | null }>(await rest(who, place).call('menu.layout.get', {}), `${who}'s layout in ${place}`).layout;
}
async function pinsOf(who: string, place: string): Promise<string[]> {
  return ok<{ pins: string[] }>(await rest(who, place).call('menu.pins.get', {}), `${who}'s pins in ${place}`).pins;
}

async function until(check: () => Promise<boolean>, ms = WAIT): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check().catch(() => false)) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const ASIDE = 'aside[data-menu]';

async function menuText(page: BrowserPage, scope = ASIDE): Promise<string> {
  return (await page.locator(scope).first().innerText().catch(() => '')).replace(/\s+/g, ' ');
}

async function opened(who: string, place: string, path: string, viewport = { width: 1440, height: 900 }): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount: place });
  await page.setViewportSize(viewport);
  const layoutRead = page.waitForResponse((r) => r.url().includes('/api/menu/layout/get'), { timeout: WAIT }).catch(() => null);
  await page.goto(browser.path(place, path));
  expect((await layoutRead)?.status(), `${who}: menu.layout.get answered in ${place}`).toBe(200);
  if (viewport.width >= 768) await page.locator(`${ASIDE} a[data-module="settings"]`).waitFor({ state: 'visible', timeout: WAIT });
  return page;
}

async function openGroup(page: BrowserPage, id: string, scope = ASIDE): Promise<void> {
  const group = page.locator(`${scope} [data-menu-group="${id}"]`).first();
  await group.waitFor({ state: 'visible', timeout: WAIT });
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);
  if ((await group.locator('button[aria-expanded]').count()) === 0 && (await group.locator('a[data-module]').count()) === 1) return;
  const button = group.locator('button[aria-expanded]').first();
  await button.waitFor({ state: 'visible', timeout: WAIT });
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
}

async function allPageKeys(page: BrowserPage): Promise<string[]> {
  await page.getByTestId('menu-view-all').click({ timeout: WAIT });
  const sheet = page.getByTestId('menu-all-pages');
  await sheet.waitFor({ state: 'visible', timeout: WAIT });
  type El = { getAttribute(name: string): string | null };
  const keys = await sheet.locator('[data-all-page]').evaluateAll((els: El[]) => els.map((e) => e.getAttribute('data-all-page') ?? ''));
  await page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'detached', timeout: WAIT }).catch(() => undefined);
  return keys;
}

describe('a page the layout hides', () => {
  it("Reputation hidden on Acme's layout leaves Acme's menu, yet All pages lists it and its address opens for the Sub-account's Admin, whose Role may view it", async () => {
    const premise = await rest('Acme Admin', 'Acme').call('reviews.list', {});
    expect(code(premise), `the premise: Acme Admin may read reviews: ${why(premise)}`).toBe('ok');
    const layout = await makeLayout(withReputationHidden());
    await assign(layout.id, ['Acme']);
    try {
      const page = await opened('Acme Admin', 'Acme', 'home');
      await openGroup(page, 'marketing');
      await page.locator(`${ASIDE} a[data-module="marketing"]`).first().waitFor({ state: 'visible', timeout: WAIT });
      const reputationLinks = await page.locator(`${ASIDE} a[href*="/reputation"]`).count();
      expect(reputationLinks, `Reputation in Acme's menu though the layout hides it: ${await menuText(page)}`).toBe(0);

      const listed = await allPageKeys(page);
      expect(listed, 'All pages lists the hidden Reputation for whoever may open it').toContain('reputation');

      const statuses: number[] = [];
      page.on('response', (r) => {
        if (r.url().includes('/api/reviews/')) statuses.push(r.status());
      });
      await page.goto(`/s/${sub('Acme')}/reputation/reviews`);
      expect(await until(() => Promise.resolve(statuses.some((s) => s === 200))), `reviews read on the hidden page's address: ${JSON.stringify(statuses)}`).toBe(true);
      expect(await page.getByText('Page not found').count(), 'the address is no dead end').toBe(0);
      expect(await page.getByTestId('read-no-access').count(), 'and no refusal').toBe(0);
    } finally {
      await assign(null, ['Acme']);
    }
  });

  it('a Role without Reputation never sees it in All pages, and its address stays refused: no reviews are read', async () => {
    const layout = await makeLayout(withReputationHidden());
    await assign(layout.id, ['Acme']);
    try {
      await asRole(h, 'Sam', { rights: { conversations: ['view'] } }, async () => {
        const premise = await rest('Sam', 'Acme').call('reviews.list', {});
        expect(code(premise), `the premise: the Role refuses reviews: ${why(premise)}`).toBe('forbidden');
        const page = await opened('Sam', 'Acme', 'home');
        await page.locator(`${ASIDE} a[data-module="conversations"]`).waitFor({ state: 'visible', timeout: WAIT });
        expect(await until(async () => (await page.locator(`${ASIDE} [data-menu-group="crm"]`).count()) === 0), `CRM leaves Sam's menu once may answers: ${await menuText(page)}`).toBe(true);
        const listed = await allPageKeys(page);
        expect(listed, 'All pages lists conversations').toContain('conversations');
        expect(listed.filter((k) => k === 'reputation' || k.startsWith('p.reputation')), `All pages lists Reputation's pages to a Role that may not open them: ${JSON.stringify(listed)}`).toEqual([]);
        expect(listed.filter((k) => ['contacts', 'marketing', 'payments', 'reporting'].includes(k)), 'nor other refused modules').toEqual([]);

        const read: { status: number; body: string }[] = [];
        page.on('response', (r) => {
          if (r.url().includes('/api/reviews/')) void r.text().then((body) => read.push({ status: r.status(), body: body.slice(0, 200) }), () => read.push({ status: r.status(), body: '' }));
        });
        await page.goto(`/s/${sub('Acme')}/reputation/reviews`);
        await page.locator(`${ASIDE} a[data-module="settings"]`).waitFor({ state: 'visible', timeout: WAIT });
        await pause(4_000);
        expect(read.filter((r) => r.status >= 200 && r.status < 300), `reviews answered to a Role without them: ${JSON.stringify(read)}`).toEqual([]);
      });
    } finally {
      await assign(null, ['Acme']);
    }
  });

  it("regression: standing on Reputation's address, a Role without it is never offered Reputation's Reviews in the menu's Recents or All pages", async () => {
    const layout = await makeLayout(withReputationHidden());
    await assign(layout.id, ['Acme']);
    try {
      await asRole(h, 'Sam', { rights: { conversations: ['view'] } }, async () => {
        const page = await opened('Sam', 'Acme', 'reputation/reviews');
        expect(await until(async () => (await page.locator(`${ASIDE} [data-menu-group="crm"]`).count()) === 0), `may answers: ${await menuText(page)}`).toBe(true);
        await pause(1_000);
        const inMenu = await page.locator(`${ASIDE} a[href*="/reputation"]`).count();
        expect(inMenu, `Reputation links in Sam's menu: ${await menuText(page)}`).toBe(0);
        const listed = await allPageKeys(page);
        expect(listed.filter((k) => k === 'reputation' || k.startsWith('p.reputation')), `All pages lists Reputation to a Role that may not open it: ${JSON.stringify(listed)}`).toEqual([]);
      });
    } finally {
      await assign(null, ['Acme']);
    }
  });
});

describe("a layout stays in the Sub-accounts it was put on", () => {
  it("a group renamed on Acme's layout shows in Acme and never in Birch's (same Account) or Kestrel's menus", async () => {
    const label = `Patients ${tag()}`;
    const layout = await makeLayout(withCrmNamed(label));
    await assign(layout.id, ['Acme']);
    try {
      const acme = await opened('Acme User', 'Acme', 'home');
      expect(await until(async () => (await menuText(acme)).includes(label)), `Acme's menu shows ${label}: ${await menuText(acme)}`).toBe(true);
      for (const [who, place] of [
        ['Birch User', 'Birch'],
        ['Lee', 'Cedar'],
        ['Kestrel User', 'Kestrel'],
        [OWNER, 'Birch'],
      ] as const) {
        expect(await layoutOf(who, place), `${who}'s menu.layout.get in ${place}`).toBeNull();
        const page = await opened(who, place, 'home');
        await page.locator(`${ASIDE} [data-menu-group="crm"]`).waitFor({ state: 'visible', timeout: WAIT });
        await pause(1_000);
        expect(await menuText(page), `${who} in ${place}`).not.toContain(label);
      }
    } finally {
      await assign(null, ['Acme']);
    }
  });
});

describe('pins', () => {
  it("Harbor's Owner pins Conversations in Acme: it shows under Recents, survives a reload, Sam in Acme and the Owner in Birch don't see it, and Unpin takes it out", async () => {
    const page = await opened(OWNER, 'Acme', 'home');
    const row = page.locator(`${ASIDE} a[data-module="conversations"]`).first();
    await row.waitFor({ state: 'visible', timeout: WAIT });
    await row.hover();
    const saved = page.waitForResponse((r) => r.url().includes('/api/menu/pins/set'), { timeout: WAIT });
    await page.getByTestId('menu-pin-conversations').click({ timeout: WAIT });
    expect((await saved).status(), 'menu.pins.set').toBe(200);
    await page.getByTestId('menu-unpin-conversations').waitFor({ state: 'visible', timeout: WAIT });
    expect(await page.getByTestId('menu-recents-list').locator('[data-recent="conversations"]').count(), 'under Recents').toBe(1);
    expect(await pinsOf(OWNER, 'Acme')).toEqual(['conversations']);

    await page.reload();
    expect(await page.getByTestId('menu-unpin-conversations').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false), 'the pin after a reload').toBe(true);

    for (const [who, place] of [
      ['Sam', 'Acme'],
      [OWNER, 'Birch'],
    ] as const) {
      const other = await opened(who, place, 'home');
      await other.locator(`${ASIDE} a[data-module="conversations"]`).first().waitFor({ state: 'visible', timeout: WAIT });
      await pause(1_500);
      expect(await other.getByTestId('menu-unpin-conversations').count(), `${who} in ${place} sees the Owner's Acme pin`).toBe(0);
      expect(await pinsOf(who, place), `${who}'s pins in ${place}`).toEqual([]);
    }

    const unpinned = page.waitForResponse((r) => r.url().includes('/api/menu/pins/set'), { timeout: WAIT });
    await page.getByTestId('menu-unpin-conversations').click();
    expect((await unpinned).status(), 'menu.pins.set').toBe(200);
    await page.getByTestId('menu-unpin-conversations').waitFor({ state: 'detached', timeout: WAIT });
    expect(await pinsOf(OWNER, 'Acme')).toEqual([]);
    await page.reload();
    await page.locator(`${ASIDE} a[data-module="settings"]`).waitFor({ state: 'visible', timeout: WAIT });
    await pause(1_500);
    expect(await page.getByTestId('menu-unpin-conversations').count(), 'still unpinned after a reload').toBe(0);
  });
});

describe('Edit menu', () => {
  it("shows for Harbor's Owner, never for Sam (an Account User) or Acme's own Admin", async () => {
    for (const who of ['Sam', 'Acme Admin']) {
      const page = await opened(who, 'Acme', 'home');
      await pause(4_000);
      expect(await page.getByTestId('menu-edit').count(), `${who} sees Edit menu`).toBe(0);
    }
    const owner = await opened(OWNER, 'Acme', 'home');
    expect(await owner.getByTestId('menu-edit').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false), "Harbor's Owner sees Edit menu").toBe(true);
  });

  it('renaming CRM and saving from the Default layout names a new layout Acme moves onto; Undo in the toast puts Acme back on the Default and takes the layout away', async () => {
    await assign(null, ['Acme']);
    const label = `Patients ${tag()}`;
    const name = `Dental ${tag()}`;
    const page = await opened(OWNER, 'Acme', 'home');
    try {
      await page.getByTestId('menu-edit').click({ timeout: WAIT });
      const editor = page.getByTestId('menu-editor');
      await editor.waitFor({ state: 'visible', timeout: WAIT });
      expect((await page.getByTestId('menu-edit-layout').innerText()).trim(), 'editing the Default layout').toBe('Default layout');
      await editor.locator('[data-edit-group="crm"]').getByRole('button', { name: 'Options for CRM' }).click();
      await page.getByRole('menuitem', { name: 'Rename' }).click();
      await page.getByTestId('menu-edit-name-input').fill(label);
      await page.getByTestId('menu-edit-name-submit').click();
      await page.getByTestId('menu-edit-name').waitFor({ state: 'detached', timeout: WAIT });
      await page.getByTestId('menu-edit-save').click();
      await page.getByTestId('menu-edit-name').waitFor({ state: 'visible', timeout: WAIT });
      await page.getByTestId('menu-edit-name-input').fill(name);
      const assigned = page.waitForResponse((r) => r.url().includes('/api/menu/layouts/assign'), { timeout: WAIT });
      await page.getByTestId('menu-edit-name-submit').click();
      expect((await assigned).status(), 'menu.layouts.assign').toBe(200);

      const made = (await layouts()).find((l) => l.name === name);
      expect(made?.subAccountIds, 'the new layout holds Acme').toEqual([sub('Acme')]);
      expect((await layoutOf(OWNER, 'Acme'))?.id, "Acme's layout").toBe(made?.id);
      expect(await until(async () => (await menuText(page)).includes(label), 8_000), `the menu shows ${label}: ${await menuText(page)}`).toBe(true);

      await page.getByTestId('toast').getByRole('button', { name: 'Undo' }).click({ timeout: 5_000 });
      expect(await until(async () => (await layoutOf(OWNER, 'Acme')) === null), 'Acme back on the Default layout').toBe(true);
      expect(await until(async () => !(await layouts()).some((l) => l.name === name)), 'the new layout taken away').toBe(true);
      expect(await until(async () => !(await menuText(page)).includes(label)), `the menu back as it was: ${await menuText(page)}`).toBe(true);
    } finally {
      await assign(null, ['Acme']);
    }
  });

  it("after Save as, Edit menu opens on the new layout by its name, and a second rename saves that layout (menu.layouts.update), not another new one", async () => {
    await assign(null, ['Acme']);
    const first = `Patients ${tag()}`;
    const second = `Clients ${tag()}`;
    const name = `Dental ${tag()}`;
    const page = await opened(OWNER, 'Acme', 'home');
    const rename = async (from: string, to: string) => {
      await page.getByTestId('menu-editor').locator('[data-edit-group="crm"]').getByRole('button', { name: `Options for ${from}` }).click();
      await page.getByRole('menuitem', { name: 'Rename' }).click();
      await page.getByTestId('menu-edit-name-input').fill(to);
      await page.getByTestId('menu-edit-name-submit').click();
      await page.getByTestId('menu-edit-name').waitFor({ state: 'detached', timeout: WAIT });
    };
    try {
      await page.getByTestId('menu-edit').click({ timeout: WAIT });
      await rename('CRM', first);
      await page.getByTestId('menu-edit-save').click();
      await page.getByTestId('menu-edit-name-input').fill(name);
      const assigned = page.waitForResponse((r) => r.url().includes('/api/menu/layouts/assign'), { timeout: WAIT });
      await page.getByTestId('menu-edit-name-submit').click();
      expect((await assigned).status()).toBe(200);
      await page.getByTestId('menu-editor').waitFor({ state: 'detached', timeout: WAIT });
      expect(await until(async () => (await menuText(page)).includes(first), 8_000), `the menu shows ${first}`).toBe(true);
      const count = (await layouts()).length;

      await page.getByTestId('menu-edit').click({ timeout: WAIT });
      await page.getByTestId('menu-editor').waitFor({ state: 'visible', timeout: WAIT });
      expect(await until(async () => (await page.getByTestId('menu-edit-layout').innerText()).trim() === name, 8_000), `Edit menu names the layout Acme is on: ${await page.getByTestId('menu-edit-layout').innerText()}`).toBe(true);
      await rename(first, second);
      const updated = page.waitForResponse((r) => r.url().includes('/api/menu/layouts/') && r.request().method() !== 'GET', { timeout: WAIT });
      await page.getByTestId('menu-edit-save').click();
      const response = await updated;
      expect(new URL(response.url()).pathname, 'the save').toBe('/api/menu/layouts/update');
      expect(response.status()).toBe(200);
      expect((await layouts()).length, 'no second layout').toBe(count);
      expect(await until(async () => (await menuText(page)).includes(second), 8_000), `the menu shows ${second}: ${await menuText(page)}`).toBe(true);
    } finally {
      await assign(null, ['Acme']);
    }
  });
});

describe("the menu layouts on the agency's Settings › Menu page", () => {
  it("Apply puts Birch on a layout (one menu.layouts.assign naming Birch), Birch's menu shows it, and Apply on the Default takes Birch back", async () => {
    const label = `Guests ${tag()}`;
    const layout = await makeLayout(withCrmNamed(label));
    try {
      const browser = await h.browser();
      const page = await browser.page({ as: OWNER, subAccount: null });
      await page.setViewportSize({ width: 1440, height: 900 });
      const sent: string[] = [];
      page.on('request', (r) => {
        if (r.url().includes('/api/menu/layouts/assign')) sent.push(r.postData() ?? '');
      });
      await page.goto('/agency/settings/brand-menu');
      await page.getByTestId(`menu-layout-apply-${layout.id}`).click({ timeout: WAIT });
      await page.getByTestId('menu-layout-apply').waitFor({ state: 'visible', timeout: WAIT });
      await page.getByTestId(`menu-layout-client-${sub('Birch')}`).click({ timeout: WAIT });
      const applied = page.waitForResponse((r) => r.url().includes('/api/menu/layouts/assign'), { timeout: WAIT });
      await page.getByTestId('menu-layout-apply-submit').click();
      expect((await applied).status(), 'menu.layouts.assign').toBe(200);
      expect(sent.map((b) => JSON.parse(b) as { layoutId: string; subAccountIds: string[] }), 'one assign naming Birch').toEqual([{ layoutId: layout.id, subAccountIds: [sub('Birch')] }]);
      expect((await layoutOf('Birch User', 'Birch'))?.id).toBe(layout.id);
      await page.locator(`[data-layout-row="${layout.id}"]`).getByText('Birch').waitFor({ state: 'visible', timeout: WAIT });

      const birch = await opened('Birch User', 'Birch', 'home');
      expect(await until(async () => (await menuText(birch)).includes(label)), `Birch's menu shows ${label}: ${await menuText(birch)}`).toBe(true);

      await page.getByTestId('menu-layout-apply-default').click({ timeout: WAIT });
      await page.getByTestId('menu-layout-apply').waitFor({ state: 'visible', timeout: WAIT });
      const box = page.getByTestId(`menu-layout-client-${sub('Birch')}`);
      if ((await box.getAttribute('data-state')) !== 'checked') await box.click();
      const back = page.waitForResponse((r) => r.url().includes('/api/menu/layouts/assign'), { timeout: WAIT });
      await page.getByTestId('menu-layout-apply-submit').click();
      const answer = await back;
      expect(answer.status(), `Apply on the Default: ${await answer.text()}`).toBe(200);
      expect(await layoutOf('Birch User', 'Birch'), "Birch's layout").toBeNull();
      const again = await opened('Birch User', 'Birch', 'home');
      await again.locator(`${ASIDE} [data-menu-group="crm"]`).waitFor({ state: 'visible', timeout: WAIT });
      expect(await menuText(again), 'Birch back on the Default').not.toContain(label);
    } finally {
      await assign(null, ['Birch']);
    }
  });
});

describe('the column of icons and the phone drawer', () => {
  const GROUPS: Record<string, string[]> = {
    crm: ['contacts', 'companies', 'opportunities', 'tasks', 'calendars'],
    ai: ['ai-agents'],
    automation: ['automation'],
    marketing: ['marketing'],
    sites: ['sites'],
    reporting: ['reporting'],
    commerce: ['payments'],
    'client-apps': ['memberships'],
  };
  const GROUP_NAMES: Record<string, string> = { crm: 'CRM', ai: 'AI', automation: 'Automation', marketing: 'Marketing', sites: 'Sites', reporting: 'Reporting', commerce: 'Commerce', 'client-apps': 'Client Apps' };
  const OWN_ROWS: [string, string][] = [
    ['reputation', 'a[data-module="reputation"]'],
    ['media', 'a[data-menu-link="media"]'],
  ];

  async function rowNames(page: BrowserPage, id: string, scope = ASIDE): Promise<string[]> {
    type El = { textContent: string | null };
    return page.locator(`${scope} [data-menu-group="${id}"]`).locator('a, button').evaluateAll((els: El[]) => els.map((e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim()));
  }

  const SINGLE = Object.entries(GROUPS).flatMap(([id, modules]) => (modules.length === 1 ? [[id, modules[0] ?? ''] as const] : []));
  const SEVERAL = Object.keys(GROUPS).filter((id) => (GROUPS[id]?.length ?? 0) > 1);

  async function single(page: BrowserPage, id: string, scope = ASIDE): Promise<{ buttons: number; links: number; toggles: number }> {
    const group = page.locator(`${scope} [data-menu-group="${id}"]`);
    return { buttons: await group.locator('button').count(), links: await group.locator('a').count(), toggles: await page.locator(`${scope} [data-menu-group-toggle="${id}"]`).count() };
  }

  it('in the Default layout no row of the menu has its group\'s name, open or collapsed (a group of several lists other names; a group of one is its own row)', async () => {
    await assign(null, ['Acme']);
    const page = await opened(OWNER, 'Acme', 'contacts');
    const named = async (collapsed: boolean): Promise<Record<string, string[]>> => {
      const out: Record<string, string[]> = {};
      for (const [id, name] of Object.entries(GROUP_NAMES)) {
        const rows = await rowNames(page, id);
        if (collapsed && SEVERAL.includes(id)) {
          type El = { textContent: string | null };
          await page.locator(`${ASIDE} button[data-menu-group="${id}"]`).click({ timeout: WAIT });
          const menu = page.getByRole('menu');
          await menu.waitFor({ state: 'visible', timeout: WAIT });
          rows.push(...(await menu.locator('[data-menu-link]').evaluateAll((els: El[]) => els.map((e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim()))));
          await page.keyboard.press('Escape');
          await menu.waitFor({ state: 'detached', timeout: WAIT });
        }
        if (rows.filter((r) => r === name).length > 1 || (SEVERAL.includes(id) && rows.slice(1).includes(name))) out[id] = rows;
      }
      return out;
    };
    expect(await named(false), `rows bearing their group's name, open: ${await menuText(page)}`).toEqual({});
    await page.getByTestId('menu-collapse').click({ timeout: WAIT });
    await page.waitForSelector(`${ASIDE}[data-collapsed]`, { timeout: WAIT });
    try {
      expect(await named(true), `rows bearing their group's name, collapsed: ${await menuText(page)}`).toEqual({});
    } finally {
      await page.getByTestId('menu-collapse').click().catch(() => undefined);
    }
  });

  it('open, on the Contacts page: AI, Automation, Marketing, Sites, Reporting, Commerce and Client Apps are each one link to their module, with no toggle and none of its pages; Reputation and the Media library are rows of their own; App Marketplace is in the menu', async () => {
    await assign(null, ['Acme']);
    const page = await opened(OWNER, 'Acme', 'contacts');
    for (const [group, module] of SINGLE) {
      const link = page.locator(`${ASIDE} [data-menu-group="${group}"] a[data-module="${module}"]`).first();
      expect(await link.isVisible(), `${group} is a link from Contacts: ${await menuText(page)}`).toBe(true);
      expect(await link.getAttribute('href'), `${group}'s link`).toMatch(new RegExp(`/s/${sub('Acme')}/${module}$`));
      expect(await single(page, group), `${group} is its module's link alone: ${await menuText(page)}`).toEqual({ buttons: 0, links: 1, toggles: 0 });
    }
    for (const [key, selector] of OWN_ROWS) {
      const row = page.locator(`${ASIDE} ${selector}`);
      expect(await row.count(), `${key} once in the menu: ${await menuText(page)}`).toBe(1);
      expect(await row.isVisible(), `${key} shown without opening a group`).toBe(true);
      expect(await row.evaluate((e) => (e as unknown as { closest(s: string): unknown }).closest('[data-menu-group]') === null), `${key} sits in no group`).toBe(true);
    }
    const market = page.locator(`${ASIDE} a[data-menu-link="marketplace"]`);
    expect(await market.isVisible(), `App Marketplace in the open menu: ${await menuText(page)}`).toBe(true);
    expect(await market.getAttribute('href')).toMatch(/\/settings\/marketplace$/);
    await page.locator(`${ASIDE} [data-menu-group="ai"] a[data-module="ai-agents"]`).first().click();
    await page.waitForURL(new RegExp(`/s/${sub('Acme')}/ai-agents`), { timeout: WAIT });
  });

  it("standing on a one-module group's sub-page (Payments' Products, Memberships' Offers), the group is still one lit link and lists none of its pages", async () => {
    await assign(null, ['Acme']);
    for (const [path, group, module] of [
      ['payments?type=products', 'commerce', 'payments'],
      ['memberships/offers', 'client-apps', 'memberships'],
    ] as const) {
      const page = await opened(OWNER, 'Acme', path);
      const link = page.locator(`${ASIDE} [data-menu-group="${group}"] a[data-module="${module}"]`);
      expect(await until(async () => (await link.getAttribute('aria-current')) === 'page', 8_000), `${module} lit on ${path}: ${await menuText(page)}`).toBe(true);
      expect(await single(page, group), `${group} on ${path}: ${await menuText(page)}`).toEqual({ buttons: 0, links: 1, toggles: 0 });
    }
  });

  it('collapsed, each group of several modules opens its modules beside the menu, each group of one is its module\'s link, and choosing either opens it', async () => {
    await assign(null, ['Acme']);
    const page = await opened(OWNER, 'Acme', 'home');
    await page.getByTestId('menu-collapse').click({ timeout: WAIT });
    await page.waitForSelector(`${ASIDE}[data-collapsed]`, { timeout: WAIT });
    try {
      type El = { getAttribute(name: string): string | null };
      const found: Record<string, string[]> = {};
      for (const id of SEVERAL) {
        await page.locator(`${ASIDE} button[data-menu-group="${id}"]`).click({ timeout: WAIT });
        const menu = page.getByRole('menu');
        await menu.waitFor({ state: 'visible', timeout: WAIT });
        found[id] = await menu.locator('[data-menu-link]').evaluateAll((els: El[]) => els.map((e) => e.getAttribute('data-menu-link') ?? ''));
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'detached', timeout: WAIT });
      }
      for (const id of SEVERAL) {
        for (const key of GROUPS[id] ?? []) expect(found[id], `${id} beside the menu: ${JSON.stringify(found)}`).toContain(key);
      }
      for (const [id, module] of SINGLE) {
        expect(await single(page, id), `${id} in the column of icons`).toEqual({ buttons: 0, links: 1, toggles: 0 });
        const link = page.locator(`${ASIDE} [data-menu-group="${id}"] a[data-module="${module}"]`);
        expect(await link.getAttribute('href'), `${id}'s link in the column`).toMatch(new RegExp(`/s/${sub('Acme')}/${module}$`));
      }
      for (const [key, selector] of OWN_ROWS) expect(await page.locator(`${ASIDE} ${selector}`).count(), `${key} a row of its own in the column of icons`).toBe(1);
      await page.locator(`${ASIDE} [data-menu-group="commerce"] a[data-module="payments"]`).click({ timeout: WAIT });
      await page.waitForURL(new RegExp(`/s/${sub('Acme')}/payments$`), { timeout: WAIT });
      expect(await page.getByRole('menu').count(), 'a group of one opens no list beside the column').toBe(0);
      const market = page.locator(`${ASIDE} a[data-menu-link="marketplace"]`);
      expect(await market.count(), 'App Marketplace in the column of icons').toBe(1);
      expect(await market.isVisible(), 'and shown').toBe(true);
      expect(await market.getAttribute('href'), "the Marketplace's address").toMatch(/\/settings\/marketplace$/);
      await page.locator(`${ASIDE} button[data-menu-group="crm"]`).click();
      await page.getByRole('menu').locator('[data-menu-link="contacts"]').click({ timeout: WAIT });
      await page.waitForURL(new RegExp(`/s/${sub('Acme')}/contacts`), { timeout: WAIT });
    } finally {
      await page.getByTestId('menu-collapse').click().catch(() => undefined);
    }
  });

  it("at 390px the drawer shows every group, the open page's group (CRM, on Contacts) open and the others closed", async () => {
    await assign(null, ['Acme']);
    const page = await opened(OWNER, 'Acme', 'contacts', { width: 390, height: 844 });
    await page.getByTestId('menu-toggle').click({ timeout: WAIT });
    const DRAWER = '[data-testid="menu-drawer"]';
    await page.locator(DRAWER).waitFor({ state: 'visible', timeout: WAIT });
    for (const id of Object.keys(GROUPS)) {
      expect(await page.locator(`${DRAWER} [data-menu-group="${id}"]`).count(), `the group ${id} in the drawer: ${await menuText(page, DRAWER)}`).toBe(1);
    }
    expect(await page.locator(`${DRAWER} [data-menu-group="crm"] button[aria-expanded]`).first().getAttribute('aria-expanded'), 'CRM open').toBe('true');
    expect(await page.locator(`${DRAWER} a[data-module="contacts"]`).first().isVisible(), 'Contacts shown in it').toBe(true);
    for (const [id] of SINGLE) expect(await single(page, id, DRAWER), `${id} in the drawer is its module's link alone`).toEqual({ buttons: 0, links: 1, toggles: 0 });
    for (const [key, selector] of OWN_ROWS) expect(await page.locator(`${DRAWER} ${selector}`).isVisible(), `${key} a row of its own in the drawer`).toBe(true);
    type El = { scrollWidth: number; clientWidth: number };
    const overflow = await page.locator(DRAWER).evaluate((e: El) => e.scrollWidth - e.clientWidth);
    expect(overflow, 'the drawer fits its width').toBeLessThanOrEqual(1);
  });

  it('at 390px, off CRM (on Payments), the drawer shows CRM closed, and it opens in place there', async () => {
    await assign(null, ['Acme']);
    const page = await opened(OWNER, 'Acme', 'payments', { width: 390, height: 844 });
    await page.getByTestId('menu-toggle').click({ timeout: WAIT });
    const DRAWER = '[data-testid="menu-drawer"]';
    await page.locator(DRAWER).waitFor({ state: 'visible', timeout: WAIT });
    expect(await page.locator(`${DRAWER} [data-menu-group="crm"] button[aria-expanded]`).first().getAttribute('aria-expanded'), 'CRM closed').toBe('false');
    expect(await page.locator(`${DRAWER} a[data-module="contacts"]`).count(), 'none of CRM shown while closed').toBe(0);
    await openGroup(page, 'crm', DRAWER);
    await page.locator(`${DRAWER} a[data-module="contacts"]`).first().waitFor({ state: 'visible', timeout: WAIT });
  });
});
