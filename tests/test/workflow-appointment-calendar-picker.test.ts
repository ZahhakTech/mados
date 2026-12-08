// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import type { BrowserPage } from '../src/browser.ts';
import { calendar } from './attack-calendars.ts';
import { asRole, draft, key, manual, ok, OWNER, publish, read, rest, role } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); }, 180_000);
afterAll(async () => { await h?.close(); });

async function opened(workflowId: string, stepId: string, who = OWNER) {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount: 'Acme' });
  const reads: string[] = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path.endsWith('/api/calendars/list')) reads.push(path);
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(browser.path('Acme', 'automation/workflows/' + workflowId + '?step=' + stepId));
  return { page, reads };
}

const picker = (page: BrowserPage) => page.getByRole('combobox', { name: /^Calendar(?:$|:)/ });
const saved = async (workflowId: string, stepId: string) => (await read(h, workflowId)).draft.steps.find(step => step.id === stepId);

it('opens the triggering appointment without fetching calendars, then keyboard-selects or clears the next appointment’s calendar', async () => {
  const calendarName = 'Saturday appointments';
  const cal = await calendar(h, { name: calendarName });
  const step = { id: key(), kind: 'appointment-status', status: 'confirmed' };
  const wf = await draft(h, manual([step]));
  const { page, reads } = await opened(wf.id, step.id);
  try {
    const which = page.getByRole('combobox', { name: 'Which appointment' });
    await which.waitFor();
    await page.waitForLoadState('networkidle');
    expect(await which.innerText()).toContain('The one that started this workflow');
    expect(await picker(page).count()).toBe(0);
    expect(reads).toHaveLength(0);
    await which.click();
    await page.getByRole('option', { name: "The Contact's next appointment" }).click();
    await picker(page).waitFor();
    await page.waitForLoadState('networkidle');
    expect(reads).toHaveLength(0);
    expect(await picker(page).innerText()).toMatch(/Any calendar/i);
    await picker(page).press('ArrowDown');
    const search = page.getByRole('combobox', { name: 'Search calendars' });
    await search.fill(calendarName);
    await page.getByRole('option', { name: new RegExp(calendarName) }).waitFor();
    expect(reads).toHaveLength(1);
    await search.press('Enter');
    await expect.poll(async () => (await saved(wf.id, step.id))?.['calendarId']).toBe(cal.id);
    await page.waitForLoadState('networkidle');
    const beforeReload = reads.length;
    await page.reload();
    const selected = page.getByRole('combobox', { name: 'Calendar: ' + calendarName });
    await selected.waitFor();
    expect(reads.length).toBeGreaterThan(beforeReload);
    await selected.click();
    await page.getByRole('option', { name: /^Any calendar$/i }).click();
    await expect.poll(async () => (await saved(wf.id, step.id))?.['calendarId']).toBeUndefined();
    expect(await saved(wf.id, step.id)).toMatchObject({ appointment: 'next', status: 'confirmed' });
    await picker(page).click();
    await page.getByRole('option', { name: new RegExp(calendarName) }).waitFor();
    await page.waitForLoadState('networkidle');
    const afterSave = reads.length;
    await search.press('Escape');
    await picker(page).click();
    await page.getByRole('option', { name: new RegExp(calendarName) }).waitFor();
    expect(reads).toHaveLength(afterSave);
  } finally { await page.context().close(); }
}, 180_000);

it('preserves a deleted calendar until edited, while a booking keeps a specific calendar and its read-only picker stays disabled', async () => {
  const old = await calendar(h, { name: 'Former clinic' });
  const currentName = 'Current clinic';
  const current = await calendar(h, { name: currentName });
  const update = { id: key(), kind: 'appointment-status', appointment: 'next', calendarId: old.id, status: 'confirmed' };
  const wf = await draft(h, manual([update]));
  ok(await rest(h).call('calendars.delete', { id: old.id }), 'retire the former clinic calendar');
  const { page } = await opened(wf.id, update.id);
  try {
    await page.getByRole('combobox', { name: 'Calendar: A deleted calendar' }).waitFor();
    await page.waitForLoadState('networkidle');
    expect((await saved(wf.id, update.id))?.['calendarId']).toBe(old.id);
  } finally { await page.context().close(); }

  const book = { id: key(), kind: 'book-appointment', calendarId: current.id };
  const bookFlow = await draft(h, manual([book]));
  const editor = await opened(bookFlow.id, book.id);
  try {
    await editor.page.getByRole('combobox', { name: 'Calendar: ' + currentName }).click();
    await editor.page.getByRole('listbox', { name: 'Calendar' }).waitFor();
    expect(await editor.page.getByRole('option', { name: /^Any calendar$/i }).count()).toBe(0);
    expect(await editor.page.getByRole('option', { name: new RegExp(currentName) }).isVisible()).toBe(true);
  } finally { await editor.page.context().close(); }
  await publish(rest(h), bookFlow.id);
  await asRole(h, 'Kim', role({ workflows: ['view'], calendars: ['view'] }), async () => {
    const viewer = await opened(bookFlow.id, book.id, 'Kim');
    try {
      const field = viewer.page.getByRole('combobox', { name: 'Calendar: ' + currentName });
      await field.waitFor();
      expect(await field.isDisabled()).toBe(true);
    } finally { await viewer.page.context().close(); }
  });
  expect((await saved(bookFlow.id, book.id))?.['calendarId']).toBe(current.id);
}, 180_000);

it('opens an empty Calendar by pointer and leaves its disabled counterpart closed without reading the catalogue', async () => {
  const name = 'Weekday estimates';
  const cal = await calendar(h, { name });
  const step = { id: key(), kind: 'appointment-status', appointment: 'next', status: 'confirmed' };
  const wf = await draft(h, manual([step]));
  await publish(rest(h), wf.id);
  await asRole(h, 'Kim', role({ workflows: ['view'], calendars: ['view'] }), async () => {
    const { page, reads } = await opened(wf.id, step.id, 'Kim');
    try {
      const field = picker(page);
      await field.waitFor();
      await page.waitForLoadState('networkidle');
      expect(await field.isDisabled()).toBe(true);
      expect(reads).toHaveLength(0);
      expect(await page.getByRole('listbox', { name: 'Calendar' }).count()).toBe(0);
    } finally { await page.context().close(); }
  });
  const { page, reads } = await opened(wf.id, step.id);
  try {
    await picker(page).waitFor();
    await page.waitForLoadState('networkidle');
    expect(reads).toHaveLength(0);
    await picker(page).click();
    await page.getByRole('option', { name: new RegExp(name) }).click();
    expect(reads).toHaveLength(1);
    await expect.poll(async () => (await saved(wf.id, step.id))?.['calendarId']).toBe(cal.id);
  } finally { await page.context().close(); }
}, 180_000);
