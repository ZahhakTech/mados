// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Harness } from '../src/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { OWNER, field, heading, ok, para, prose, rest, text, tree } from './attack-documents-fields.ts';

export type Page = Awaited<ReturnType<HarnessBrowser['page']>>;
export type Locator = ReturnType<Page['locator']>;

export const SUB = 'Acme';
export const WAIT = 20_000;
export const SLOW = 60_000;
export const SHOTS = fileURLToPath(new URL('../.check/screens/', import.meta.url));
mkdirSync(SHOTS, { recursive: true });

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface Size {
  width: number;
  height: number;
}

export interface DocRecipient {
  contactId: string;
  role: string;
  order: number | null;
  as: string | null;
  status: string;
  url: string | null;
  declineReason?: string | null;
}

export interface DocOut {
  id: string;
  title: string;
  status: string;
  templateId: string;
  recipients: DocRecipient[];
  business: { role: string; signedAt: string | null } | null;
  history: { contactId: string | null; action: string; at: string }[];
}

export const owner = (h: Harness) => rest(h, OWNER, SUB);

export function retainerTree(): Record<string, unknown> {
  return tree(
    heading('Website retainer for {{contact.first_name}}'),
    para(text('Monthly design and development for the Client, billed on the first of each month.')),
    para(text('Client: '), field({ id: 'client-sign', kind: 'signature', role: 'Client' }), field({ id: 'client-date', kind: 'date', role: 'Client' })),
    para(text('For Northwind Studio: '), field({ id: 'biz-sign', kind: 'signature', role: 'Business' })),
  );
}

export function internalTree(): Record<string, unknown> {
  return tree(heading('Studio purchase approval'), para(text('Approved for the studio: '), field({ id: 'biz-sign', kind: 'signature', role: 'Business' })));
}

export interface Template {
  id: string;
  title: string;
  roles: string[];
}

export async function template(h: Harness, title: string, body: Record<string, unknown> = retainerTree()): Promise<Template> {
  const made = ok<{ id: string; roles: string[] }>(await owner(h).call('payments.documents.templates.create', { title, body: prose(body) }), `making the template ${title}`);
  return { id: made.id, title, roles: made.roles };
}

export interface Person {
  id: string;
  name: string;
  email: string | null;
}

export async function person(h: Harness, first: string, last: string, extra: { email?: boolean; ownerId?: string } = {}): Promise<Person> {
  const email = extra.email === false ? null : `${first}.${last}.${randomUUID().slice(0, 6)}@example.com`.toLowerCase();
  const made = ok<{ id: string }>(
    await owner(h).call('contacts.create', { firstName: first, lastName: last, ...(email ? { email } : {}), ...(extra.ownerId ? { ownerId: extra.ownerId } : {}) }),
    `adding ${first} ${last}`,
  );
  return { id: made.id, name: `${first} ${last}`, email };
}

export async function getDoc(h: Harness, id: string): Promise<DocOut> {
  return ok<DocOut>(await owner(h).call('payments.documents.get', { id }), 'the Owner reading the document');
}

export async function docsOf(h: Harness, templateId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM payments.documents WHERE template_id = $1 AND deleted_at IS NULL ORDER BY created_at, id', [templateId]);
  return rows.map((r) => r.id);
}

export async function docsOnce(h: Harness, templateId: string, n: number): Promise<string[]> {
  const until = Date.now() + WAIT;
  for (;;) {
    const ids = await docsOf(h, templateId);
    if (ids.length >= n || Date.now() > until) return ids;
    await sleep(250);
  }
}

export async function settle(h: Harness): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
  }
}

export const mailsTo = (h: Harness, email: string | null, mark: number) => (email === null ? [] : h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(email)));

export async function openPage(browser: HarnessBrowser, size: Size, path: string, as: string = OWNER): Promise<Page> {
  const page = await browser.page({ as, subAccount: SUB });
  await page.setViewportSize(size);
  await page.goto(browser.path(SUB, path));
  return page;
}

export async function openEditor(browser: HarnessBrowser, size: Size, templateId: string, as: string = OWNER): Promise<Page> {
  const page = await openPage(browser, size, `payments/documents/templates/${templateId}`, as);
  await page.getByTestId('document-editor').waitFor({ state: 'visible', timeout: WAIT });
  return page;
}

export async function openRequest(browser: HarnessBrowser, size: Size, templateId: string, as: string = OWNER): Promise<{ page: Page; panel: Locator }> {
  const page = await openEditor(browser, size, templateId, as);
  await page.getByTestId('template-send').click({ timeout: WAIT });
  const panel = page.getByTestId('document-dialog');
  await panel.waitFor({ state: 'visible', timeout: WAIT });
  await panel.getByTestId('document-send-now').waitFor({ state: 'visible', timeout: WAIT }).catch(() => undefined);
  return { page, panel };
}

export const roleRow = (panel: Locator, role: string) => panel.locator(`[data-testid="request-role"][data-role="${role}"]`);

export async function pick(page: Page, row: Locator, name: string): Promise<boolean> {
  await row.locator('[data-slot="combobox-trigger"]').first().click({ timeout: WAIT });
  const search = page.locator('[data-slot="combobox-content"] input[role="combobox"]');
  await search.fill(name, { timeout: WAIT });
  const option = page.locator('[data-slot="combobox-content"] [role="option"]').filter({ hasText: name }).first();
  const found = await option.waitFor({ state: 'visible', timeout: WAIT }).then(
    () => true,
    () => false,
  );
  if (found) await option.click();
  else await page.keyboard.press('Escape');
  return found;
}

export async function optionsFor(page: Page, row: Locator, query: string): Promise<string[]> {
  await row.locator('[data-slot="combobox-trigger"]').first().click({ timeout: WAIT });
  const search = page.locator('[data-slot="combobox-content"] input[role="combobox"]');
  await search.fill(query, { timeout: WAIT });
  await page.waitForFunction("!document.querySelector('[data-slot=\"combobox-content\"] [role=\"listbox\"][aria-busy=\"true\"]')", undefined, { timeout: WAIT });
  await sleep(500);
  const words = await page.locator('[data-slot="combobox-content"] [role="option"]').allInnerTexts();
  await page.keyboard.press('Escape');
  return words;
}

export const words = async (target: Locator): Promise<string> => ((await target.innerText({ timeout: WAIT }).catch(() => '')) ?? '').replace(/\s+/g, ' ').trim();

export async function buttons(panel: Locator): Promise<{ send: boolean; links: boolean; draft: boolean }> {
  const enabled = async (id: string) => (await panel.getByTestId(id).count()) === 1 && (await panel.getByTestId(id).isEnabled());
  return { send: await enabled('document-send-now'), links: await enabled('document-get-links'), draft: await enabled('document-save') };
}

export const sideways = (page: Page) =>
  page.evaluate<number>(
    "(() => { const sheet = document.querySelector('[data-testid=\"document-dialog\"], [data-testid=\"document-detail\"]'); return Math.max(Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth, sheet ? sheet.scrollWidth - sheet.clientWidth : 0); })()",
  );

export async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${SHOTS}documents-request-${name}.png` }).catch(() => undefined);
}

export const focused = (page: Page) => page.evaluate<string>('document.activeElement ? document.activeElement.id : ""');

export async function inside(target: Locator, size: Size): Promise<boolean> {
  await target.scrollIntoViewIfNeeded({ timeout: WAIT }).catch(() => undefined);
  const box = await target.boundingBox();
  return box !== null && box.width > 0 && box.x >= -0.5 && box.x + box.width <= size.width + 0.5;
}
