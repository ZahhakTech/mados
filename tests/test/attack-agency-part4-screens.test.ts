// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import type { RoleAction } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import type { BrowserPage } from '../src/browser.ts';

const OWNER = 'Owner of Harbor';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const userId = (name: string): string => h.world.user(name).id;
const stamp = (): string => newId().slice(-6);

function ok<T = Record<string, unknown>>(o: Outcome, what: string): T {
  if (!o.ok) throw new Error(`${what}: ${JSON.stringify(o.error)}`);
  return o.data as T;
}

interface RoleOut {
  id: string;
  name: string;
  builtIn: string | null;
  rights: Record<string, string[]>;
}
const roles = async (): Promise<RoleOut[]> => ok<{ roles: RoleOut[] }>(await h.as(OWNER, { subAccount: null }).driver('rest').call('roles.list', {}), "Harbor's Roles").roles;

let roleCount = 0;
async function asRole<T>(who: string, rights: Record<string, readonly RoleAction[]>, fn: () => Promise<T>): Promise<T> {
  const owner = await h.tenant(OWNER, null);
  const role = await h.roles.create(owner, { name: `Screen role ${++roleCount} ${stamp()}`, rights: Object.fromEntries(Object.entries(rights).map(([m, a]) => [m, [...a]])) });
  if (!role.id) throw new Error('the Role has no id');
  await h.roles.assign(owner, userId(who), { roleId: role.id });
  try {
    return await fn();
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), userId(who), { builtIn: 'user' });
  }
}

async function words(page: BrowserPage, max = 600): Promise<string> {
  const said = await page.locator('body').innerText({ timeout: 3_000 }).catch(() => '');
  return said.replace(/\s+/g, ' ').trim().slice(0, max);
}

async function counts(page: BrowserPage): Promise<Record<string, [number, number]>> {
  const out: Record<string, [number, number]> = {};
  for (const badge of await page.locator('[data-testid^="role-card-"][data-testid$="-count"]').all()) {
    const id = ((await badge.getAttribute('data-testid')) ?? '').replace(/^role-card-/, '').replace(/-count$/, '');
    const m = /(\d+)\s*\/\s*(\d+)/.exec(await badge.innerText());
    if (m) out[id] = [Number(m[1]), Number(m[2])];
  }
  return out;
}

async function newRole(who: string): Promise<{ page: BrowserPage; sent: () => Record<string, unknown>[]; status: () => number[] }> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount: null });
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = `${browser.origin}/api/roles/create`;
  const bodies: Record<string, unknown>[] = [];
  const statuses: number[] = [];
  page.on('request', (r) => {
    if (r.url().startsWith(api) && r.method() !== 'GET') bodies.push(JSON.parse(r.postData() ?? '{}') as Record<string, unknown>);
  });
  page.on('response', (r) => {
    if (r.url().startsWith(api) && r.request().method() !== 'GET') statuses.push(r.status());
  });
  await page.goto('/agency/settings/roles');
  const open = page.getByTestId('role-create-open');
  const shown = await open.waitFor({ state: 'visible', timeout: 30_000 }).then(() => true, () => false);
  if (!shown) throw new Error(`${who} sees no New Role button at ${page.url()}; the page says: ${await words(page)}`);
  await expect.poll(async () => open.isEnabled(), { timeout: 20_000, message: await words(page) }).toBe(true);
  await open.click();
  await page.getByTestId('role-dialog').waitFor({ state: 'visible', timeout: 10_000 });
  return { page, sent: () => bodies, status: () => statuses };
}

async function save(page: BrowserPage, name: string): Promise<void> {
  await page.locator('#role-name').fill(name);
  const answered = page.waitForResponse((r) => r.url().includes('/api/roles/create') && r.request().method() !== 'GET', { timeout: 20_000 });
  await page.getByTestId('role-dialog-submit').click();
  await answered.catch(() => null);
}

const rightsCount = (rights: unknown): number => Object.values((rights ?? {}) as Record<string, string[]>).reduce((n, a) => n + a.length, 0);

describe('the Role editor', () => {
  it("a never-touched new Role sends exactly the rights its cards count as on (Contacts and Conversations ticked by the editor), and the Role saved holds those", async () => {
    const { page, sent } = await newRole(OWNER);
    try {
      const shown = await counts(page);
      const name = `Untouched ${stamp()}`;
      await save(page, name);
      const body = sent()[0];
      expect(body, `one roles.create; the page says: ${await words(page)}`).toBeDefined();
      const on = Object.values(shown).reduce((n, [c]) => n + c, 0);
      expect({ shownOn: on, conversations: shown['conversations'] }, JSON.stringify({ shown, body })).toEqual({ shownOn: rightsCount(body?.['rights']), conversations: [2, 27] });
      expect(body?.['rights']).toEqual({ contacts: ['view', 'create', 'edit'], conversations: ['view', 'send'] });
      const saved = (await roles()).find((r) => r.name === name);
      expect(saved?.rights).toEqual({ contacts: ['view', 'create', 'edit'], conversations: ['view', 'send'] });
    } finally {
      await page.close();
    }
  }, 300_000);

  it("Conversations' card switch sends every right of Conversations, Email and Phone, and Contacts' switch off sends no Contacts right, as the counts show", async () => {
    const { page, sent } = await newRole(OWNER);
    try {
      await page.getByTestId('role-card-conversations-all').click();
      await page.getByTestId('role-card-contacts-all').click();
      await page.getByTestId('role-card-contacts-all').click();
      const shown = await counts(page);
      expect(shown['conversations'], JSON.stringify(shown)).toEqual([27, 27]);
      expect(shown['contacts']?.[0], JSON.stringify(shown)).toBe(0);
      await save(page, `Switched ${stamp()}`);
      const body = sent()[0];
      const rights = (body?.['rights'] ?? {}) as Record<string, string[]>;
      const all = ['view', 'create', 'edit', 'delete', 'export', 'send', 'publish', 'refund', 'manage-settings'];
      for (const m of ['conversations', 'email', 'phone']) expect([...(rights[m] ?? [])].sort(), `${m}: ${JSON.stringify(body)}`).toEqual([...all].sort());
      expect(Object.keys(rights).filter((m) => ['contacts', 'notes', 'custom-objects'].includes(m)), JSON.stringify(body)).toEqual([]);
      expect(rightsCount(rights), JSON.stringify({ shown, body })).toBe(Object.values(shown).reduce((n, [c]) => n + c, 0));
    } finally {
      await page.close();
    }
  }, 300_000);

  it("a maker whose Role manages Roles but not staff, copying Admin, is refused, and no Role is made", async () => {
    await asRole('Kim', { roles: ['view', 'manage-settings'], clients: ['view'], settings: ['view'], contacts: ['view', 'create', 'edit'], conversations: ['view', 'send'] }, async () => {
      const { page, sent, status } = await newRole('Kim');
      try {
        await page.getByTestId('role-copy-from').click();
        await page.getByRole('option', { name: 'Admin', exact: true }).click();
        const shown = await counts(page);
        const name = `Kim's Admin ${stamp()}`;
        await save(page, name);
        expect(sent().length, `one roles.create; the page says: ${await words(page)}`).toBe(1);
        expect(rightsCount(sent()[0]?.['rights']), 'Copy from Admin sends what the cards count').toBe(Object.values(shown).reduce((n, [c]) => n + c, 0));
        expect(status()[0], `refused; the page says: ${await words(page)}`).toBe(403);
        expect((await roles()).some((r) => r.name === name)).toBe(false);
      } finally {
        await page.close();
      }
    });
  }, 300_000);

  it("a maker narrower than the editor's ticked rights (Contacts view alone) saving a never-touched new Role: what they get", async () => {
    await asRole('Kim', { roles: ['view', 'manage-settings'], clients: ['view'], settings: ['view'], contacts: ['view'] }, async () => {
      const { page, sent, status } = await newRole('Kim');
      try {
        const name = `Kim's untouched ${stamp()}`;
        await save(page, name);
        const made = (await roles()).find((r) => r.name === name);
        expect(made === undefined || rightsCount(made.rights) <= 1, JSON.stringify({ made, sent: sent(), status: status(), page: await words(page, 300) })).toBe(true);
      } finally {
        await page.close();
      }
    });
  }, 300_000);
});
