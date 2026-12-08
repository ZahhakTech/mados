// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { ADMIN, BRAND, allDay, calendar, ok, resource, rest, unique, userId } from './attack-calendars.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  for (const who of ['Sam', 'Kim']) ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, who), hours: allDay('UTC') }), `setting ${who}'s hours`);
  browser = await h.browser();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const WAIT = 20_000;
const admin = () => rest(h, ADMIN);
const host = () => h.world.brands.find((brand) => brand.name === BRAND)?.host ?? '';

it("regression: a group page whose Calendar has a required question asks it, or says why the booking was refused", async () => {
  const room = await resource(h, 'UTC');
  const cal = await calendar(h, { name: unique('Bayside Dental new patient exam'), timeZone: 'UTC', hours: allDay('UTC'), resources: { pick: 'all', resourceIds: [room] } });
  const question = 'Insurance provider';
  ok(await admin().call('calendars.pages.update', { calendarId: cal.id, published: true, form: { fields: [{ key: 'insurer', label: question, required: true }], consent: null } }), 'a required question on the page');
  const group = ok<{ link: string }>(await admin().call('calendars.groups.create', { name: unique('Bayside Dental visits'), calendarIds: [cal.id] }), 'a group page');
  const page = await browser.page({ host: host() });
  await page.goto(new URL(group.link, `https://${host()}`).href);
  const slot = page.getByTestId('booking-slot').first();
  await slot.or(page.getByText('No open times this month')).first().waitFor({ state: 'visible', timeout: WAIT });
  if (!(await slot.isVisible())) await page.getByTestId('month-next').click({ timeout: WAIT });
  await slot.click({ timeout: WAIT });
  const askedBefore = (await page.locator('form').innerText()).includes(question);
  await page.locator('#b-first').fill('Rosa');
  await page.locator('#b-last').fill('Delgado');
  await page.locator('#b-email').fill(`rosa.delgado.${Date.now()}@example.com`);
  if (askedBefore) await page.locator('#b-insurer').fill('Delta Dental');
  await page.getByTestId('booking-submit').click();
  await page.waitForTimeout(2_000);
  const body = await page.locator('body').innerText();
  const booked = (await page.getByTestId('booking-confirmed').count()) > 0;
  expect({ askedOrSaid: askedBefore || body.includes(question) || booked }, `asked before: ${askedBefore}; booked: ${booked}; page: ${body.slice(0, 800)}`).toEqual({ askedOrSaid: true });
}, 5 * 60_000);

async function opportunityOf(contactId: string): Promise<string> {
  const p = ok<{ id: string; stages: { id: string }[] }>(await admin().call('pipelines.create', { name: unique('Bayside Dental treatment plans'), stages: [{ name: 'Proposed' }] }), 'a pipeline');
  return ok<{ id: string }>(await admin().call('opportunities.create', { name: unique('Implant plan'), pipelineId: p.id, stageId: p.stages[0]?.id ?? '', contactId }), 'an Opportunity').id;
}

it("regression: an appointment links only an Opportunity of its own Contact", async () => {
  const cal = await calendar(h, { name: unique('Bayside Dental implant consult'), timeZone: 'UTC', hours: allDay('UTC'), assignment: { mode: 'one', userIds: [userId(h, 'Kim')], bookerPicks: false } });
  const rosa = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: 'Rosa', lastName: 'Delgado' }), 'Rosa').id;
  const marcus = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: 'Marcus', lastName: 'Bell' }), 'Marcus').id;
  const his = await opportunityOf(marcus);
  const out = await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: rosa, local: { date: '2028-02-01', time: '10:00' }, timeZone: 'UTC', opportunityId: his });
  expect(out.ok ? 'booked with his Opportunity' : out.error.code, JSON.stringify(out).slice(0, 400)).toBe('invalid_input');
}, 120_000);
