// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../src/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { agreementTree, makeDocument, person, prose, send, template, type Doc, type Person } from './attack-documents-fields.ts';

export const DAY = 24 * 60 * 60 * 1000;
export const PHONE = { width: 375, height: 812 };
export const WIDE = { width: 1280, height: 800 };
export const WAIT = 20_000;
export const BUSINESS = 'Acme';

export type Page = Awaited<ReturnType<HarnessBrowser['page']>>;
export type Locator = ReturnType<Page['locator']>;
export type Size = { width: number; height: number };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function open(browser: HarnessBrowser, link: string, size: Size): Promise<Page> {
  const page = await browser.page({ host: new URL(link).host });
  await page.setViewportSize(size);
  await page.goto(link);
  await page.getByTestId('document-sign').waitFor({ timeout: WAIT });
  await page.getByRole('heading', { level: 1 }).first().waitFor({ timeout: WAIT });
  return page;
}

export async function agreement(h: Harness, names: { ada: [string, string]; bob: [string, string] }, parallel = false): Promise<{ doc: Doc; ada: Person; bob: Person; title: string }> {
  const t = await template(h, { body: prose(agreementTree()) });
  const ada = await person(h, ...names.ada);
  const bob = await person(h, ...names.bob);
  const made = await makeDocument(h, t.id, [
    { contactId: ada.id, as: 'Client', ...(parallel ? {} : { order: 1 }) },
    { contactId: bob.id, as: 'Business', ...(parallel ? {} : { order: 2 }) },
  ]);
  const doc = await send(h, made.id);
  return { doc, ada, bob, title: (doc as Doc & { title: string }).title };
}

export interface El {
  tagName: string;
  textContent: string | null;
  parentElement: El | null;
  getAttribute(name: string): string | null;
  closest(selector: string): El | null;
}
export type Win = { document: { activeElement: El | null; body: El; querySelector(selector: string): El | null }; getComputedStyle(el: El): { boxShadow: string; color: string } };

export const focused = (page: Page) =>
  page.evaluate(() => {
    const doc = (globalThis as unknown as Win).document;
    const a = doc.activeElement;
    if (!a || a === doc.body) return { field: null, tag: '', name: '' };
    const f = a.closest('[data-field-id]');
    return { field: f ? f.getAttribute('data-field-id') : null, tag: a.tagName.toLowerCase(), name: (a.getAttribute('aria-label') ?? a.textContent ?? '').trim() };
  });

export const current = (page: Page) => page.locator('[data-current="true"]').evaluateAll((els) => (els as unknown as El[]).map((e) => e.getAttribute('data-field-id') ?? ''));

export async function progress(page: Page): Promise<{ text: string; now: string | null; max: string | null; valuetext: string | null }> {
  const bar = page.getByRole('progressbar', { name: 'Your progress', exact: true });
  return {
    text: (await page.getByTestId('signing-progress').innerText()).trim(),
    now: await bar.getAttribute('aria-valuenow'),
    max: await bar.getAttribute('aria-valuemax'),
    valuetext: await bar.getAttribute('aria-valuetext'),
  };
}

export async function progressReads(page: Page, text: string) {
  await page.getByTestId('signing-progress').filter({ hasText: text }).waitFor({ timeout: WAIT }).catch(() => undefined);
  return progress(page);
}

export async function onField(page: Page, id: string): Promise<{ ringed: boolean; onScreen: boolean; why: string }> {
  await sleep(400);
  const el = page.locator(`[data-field-id="${id}"]`);
  const look = await el.evaluate((node) => {
    const style = (globalThis as unknown as Win).getComputedStyle(node as unknown as El);
    return { shadow: style.boxShadow, color: style.color };
  });
  const box = await el.boundingBox();
  const header = await page.getByTestId('signing-header').boundingBox();
  const size = page.viewportSize();
  const onScreen = box !== null && header !== null && size !== null && box.y >= header.y + header.height - 1 && box.y + box.height <= size.height + 1 && box.x >= 0 && box.x + box.width <= size.width + 1;
  return { ringed: look.shadow !== 'none' && look.shadow.includes(look.color), onScreen, why: `${id}: shadow ${look.shadow}; color ${look.color}; box ${JSON.stringify(box)}; header ${JSON.stringify(header)}` };
}

export async function marker(page: Page): Promise<{ shown: boolean; words: string; onScreen: boolean }> {
  const flag = page.getByTestId('signing-marker');
  if ((await flag.count()) === 0) return { shown: false, words: '', onScreen: false };
  const shown = await flag.isVisible();
  const box = await flag.boundingBox();
  const size = page.viewportSize();
  return { shown, words: shown ? (await flag.innerText()).trim() : '', onScreen: shown && box !== null && size !== null && box.x >= 0 && box.x + box.width <= size.width };
}

export async function small(controls: [string, Locator][]): Promise<string[]> {
  const out: string[] = [];
  for (const [name, control] of controls) {
    const box = await control.boundingBox();
    if (box === null) out.push(`${name}: not on screen`);
    else if (box.height < 43.5 || box.width < 43.5) out.push(`${name}: ${Math.round(box.width)}x${Math.round(box.height)}`);
  }
  return out;
}

export const everything = async (page: Page) => `${await page.content()}\n${await page.locator('body').innerText()}`;

export async function review(page: Page): Promise<{ label: string; shown: string; fillIn: boolean }[]> {
  const rows = page.getByTestId('review-row');
  await rows.first().waitFor({ timeout: WAIT });
  const out: { label: string; shown: string; fillIn: boolean }[] = [];
  for (let i = 0; i < (await rows.count()); i++) {
    const r = rows.nth(i);
    const words = (await r.locator('span.flex-col > span').allInnerTexts()).map((w) => w.trim());
    out.push({ label: words[0] ?? '', shown: words[1] ?? '', fillIn: (await r.getByRole('button', { name: 'Fill in', exact: true }).count()) === 1 });
  }
  return out;
}

export async function tabTo(page: Page, name: string, most = 15): Promise<string[]> {
  const passed: string[] = [];
  for (let i = 0; i < most; i++) {
    await page.keyboard.press('Tab');
    const at = await focused(page);
    passed.push(at.name);
    if (at.name === name) return passed;
  }
  throw new Error(`Tab never reached "${name}"; passed ${JSON.stringify(passed)}`);
}

export const step = (page: Page, name: 'Start' | 'Next field' | 'Finish' | 'Sign' | 'Approve') => page.getByTestId('signing-header').getByRole('button', { name, exact: true });

export const inputs = async (page: Page) => (await page.getByRole('textbox').count()) + (await page.getByRole('combobox').count()) + (await page.getByRole('checkbox').count());

export const waiting = async (page: Page) => (await page.getByTestId('signed-waiting').locator('li > span:first-of-type').allInnerTexts()).map((w) => w.trim());
