// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { BRAND, allDay, instant, ok, rest, type BookingOut, type CalendarOut } from './attack-calendars.ts';

let h: Harness;
let browser: HarnessBrowser;
const SHOTS = fileURLToPath(new URL('../.check/screens/', import.meta.url));
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  browser = await h.browser();
  mkdirSync(SHOTS, { recursive: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const WHO = 'Acme Owner';
const SUB = 'Acme';
const ZONE = 'Europe/London';
const PHONE = { width: 390, height: 844 };
const WAIT = 20_000;
const owner = () => rest(h, WHO, SUB);
const host = () => h.world.brands.find((brand) => brand.name === BRAND)?.host ?? '';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Page = Awaited<ReturnType<HarnessBrowser['page']>>;
type Locator = ReturnType<Page['locator']>;

async function poll<T>(read: () => Promise<T | null>, ms = WAIT): Promise<T | null> {
  const until = Date.now() + ms;
  for (;;) {
    const got = await read();
    if (got !== null || Date.now() > until) return got;
    await sleep(250);
  }
}

function dayAhead(days: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + days * 86_400_000));
}

async function practiceCalendar(name: string, room: string): Promise<CalendarOut> {
  const resourceId = ok<{ id: string }>(await owner().call('calendars.resources.create', { name: room, timeZone: ZONE, hours: allDay(ZONE) }), `adding ${room}`).id;
  return ok<CalendarOut>(
    await owner().call('calendars.create', { name, timeZone: ZONE, durationMinutes: 30, slotIntervalMinutes: 30, noticeMinutes: 0, windowDays: 365, hours: allDay(ZONE), resources: { pick: 'all', resourceIds: [resourceId] } }),
    `creating ${name}`,
  );
}

async function patient(firstName: string, lastName: string): Promise<string> {
  const email = `${firstName}.${lastName}@example.com`.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  return ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
}

async function appointment(calendarId: string, contactId: string, date: string, time: string): Promise<BookingOut> {
  return ok<BookingOut>(await owner().call('calendars.bookings.create', { calendarId, contactId, local: { date, time }, timeZone: ZONE }), `booking ${date} ${time}`);
}

const getBooking = async (id: string) => ok<BookingOut>(await owner().call('calendars.bookings.get', { id }), 'reading the appointment');

async function phonePage(path: string): Promise<Page> {
  const page = await browser.page({ as: WHO, subAccount: SUB, timezoneId: ZONE });
  await page.setViewportSize(PHONE);
  await page.goto(browser.path(SUB, path));
  return page;
}

async function visitorPage(link: string): Promise<Page> {
  const page = await browser.page({ host: host(), timezoneId: ZONE });
  await page.setViewportSize(PHONE);
  await page.goto(new URL(link, `https://${host()}`).href);
  return page;
}

const sideways = (page: Page) =>
  page.evaluate<number>("(() => { const main = document.getElementById('main'); return Math.max(Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth, main ? main.scrollWidth - main.clientWidth : 0); })()");

const within = (panel: Locator) => panel.evaluate((el) => {
  const node = el as unknown as { scrollWidth: number; clientWidth: number };
  return node.scrollWidth - node.clientWidth;
});

interface Reach {
  x: number;
  y: number;
  w: number;
  h: number;
  inside: boolean;
  onTop: boolean;
  hit?: string;
}

async function reach(target: Locator): Promise<Reach> {
  await target.scrollIntoViewIfNeeded({ timeout: WAIT });
  const box = (await target.boundingBox()) ?? { x: -1, y: -1, width: 0, height: 0 };
  const { onTop, hit } = await target.evaluate((el) => {
    type El = { getBoundingClientRect(): { left: number; top: number; width: number; height: number }; contains(other: unknown): boolean };
    type Hit = { tagName: string; className: unknown; textContent: string | null; getAttribute(name: string): string | null; closest(selector: string): Hit | null };
    const node = el as unknown as El;
    const doc = (globalThis as unknown as { document: { elementFromPoint(x: number, y: number): Hit | null } }).document;
    const r = node.getBoundingClientRect();
    const at = doc.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const on = at !== null && node.contains(at);
    const tested = at?.closest('[data-testid]')?.getAttribute('data-testid') ?? '';
    const said = at ? `${at.tagName.toLowerCase()} [${tested}] .${String(at.className).slice(0, 80)} "${(at.textContent ?? '').trim().slice(0, 40)}"` : 'nothing';
    return { onTop: on, hit: on ? '' : said };
  });
  const round = (n: number) => Math.round(n);
  return {
    x: round(box.x),
    y: round(box.y),
    w: round(box.width),
    h: round(box.height),
    inside: box.width > 0 && box.x >= -0.5 && box.x + box.width <= PHONE.width + 0.5 && box.y >= -0.5 && box.y + box.height <= PHONE.height + 0.5,
    onTop,
    ...(hit ? { hit } : {}),
  };
}

const usable = (r: Reach) => r.inside && r.onTop;

async function shot(page: Page, name: string): Promise<string> {
  const path = `${SHOTS}calendars-phone-${name}.png`;
  await page.screenshot({ path });
  return path;
}

async function dayViewOn(page: Page, date: string): Promise<boolean> {
  const column = page.getByTestId('day-column').first();
  await column.waitFor({ state: 'visible', timeout: WAIT });
  for (let i = 0; i < 8; i++) {
    if ((await column.getAttribute('data-date')) === date) return true;
    await page.getByRole('toolbar').getByRole('button', { name: 'Next', exact: true }).click({ timeout: WAIT });
    await page.waitForTimeout(300);
  }
  return (await column.getAttribute('data-date')) === date;
}

const event = (page: Page, name: string) => page.locator(`[data-testid="booking-event"][aria-label*="${name}"]`).first();

it('regression: the Calendar view at 390px opens on Day with Today, the arrows and Book appointment on screen, fits without sideways scroll, and Week and Month squeeze seven columns onto the screen', async () => {
  const cal = await practiceCalendar('Bayside Dental check-up', 'Treatment room 1');
  const day = dayAhead(1);
  await appointment(cal.id, await patient('Rosa', 'Delgado'), day, '10:00');
  await appointment(cal.id, await patient('Marcus', 'Bell'), day, '11:30');
  const page = await phonePage('calendars');
  await page.getByTestId('calendar-grid').waitFor({ state: 'visible', timeout: WAIT });
  const toolbar = page.getByRole('toolbar');
  const controls = {
    today: await reach(page.getByTestId('calendar-today')),
    previous: await reach(toolbar.getByRole('button', { name: 'Previous', exact: true })),
    next: await reach(toolbar.getByRole('button', { name: 'Next', exact: true })),
    book: await reach(page.getByTestId('book-appointment')),
    week: await reach(page.getByTestId('view-week')),
    month: await reach(page.getByTestId('view-month')),
  };
  const opensOn = (await page.getByTestId('view-day').getAttribute('aria-pressed')) === 'true' ? 'day' : 'other';
  const reachedDay = await dayViewOn(page, day);
  const dayColumns = await page.getByTestId('day-column').count();
  const dayColumn = await reach(page.getByTestId('day-column').first());
  const rosa = event(page, 'Rosa Delgado');
  await rosa.waitFor({ state: 'visible', timeout: WAIT });
  const rosaOnDay = await reach(rosa);
  const daySideways = await sideways(page);
  await shot(page, 'day');

  await page.getByTestId('view-week').click();
  await page.waitForFunction('document.querySelectorAll(\'[data-testid="day-column"]\').length === 7', undefined, { timeout: WAIT });
  const weekColumns = page.getByTestId('day-column');
  const firstWeek = await reach(weekColumns.first());
  const lastWeek = await reach(weekColumns.last());
  const weekSideways = await sideways(page);
  await event(page, 'Rosa Delgado').click({ timeout: WAIT });
  const weekOpens = await page.getByTestId('booking-sheet').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
  await shot(page, 'week');
  await page.keyboard.press('Escape');
  await page.getByTestId('booking-sheet').waitFor({ state: 'hidden', timeout: WAIT });

  await page.getByTestId('view-month').click();
  await page.getByTestId('month-grid').waitFor({ state: 'visible', timeout: WAIT });
  const monthDays = page.getByTestId('month-day');
  const monthDayCount = await monthDays.count();
  const firstMonth = await reach(monthDays.first());
  const seventhMonth = await reach(monthDays.nth(6));
  const monthSideways = await sideways(page);
  await shot(page, 'month');
  await page.locator('[data-testid="month-grid"] [data-testid="booking-event"]').filter({ hasText: 'Rosa Delgado' }).first().click({ timeout: WAIT });
  const monthOpens = await page.getByTestId('booking-sheet').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);

  const seen = { controls, opensOn, reachedDay, dayColumns, dayColumn, rosaOnDay, daySideways, firstWeek, lastWeek, weekSideways, weekOpens, monthDayCount, firstMonth, seventhMonth, monthSideways, monthOpens };
  expect(
    {
      controlsUsable: Object.fromEntries(Object.entries(controls).map(([k, r]) => [k, usable(r)])),
      opensOn,
      reachedDay,
      dayColumns,
      dayColumnWide: dayColumn.w >= 250,
      rosaOnDay: usable(rosaOnDay),
      daySideways: daySideways <= 0,
      weekInside: firstWeek.x >= 0 && lastWeek.x + lastWeek.w <= PHONE.width + 0.5,
      weekSideways: weekSideways <= 0,
      weekOpens,
      monthDays: monthDayCount >= 28,
      monthInside: firstMonth.x >= 0 && seventhMonth.x + seventhMonth.w <= PHONE.width + 0.5,
      monthSideways: monthSideways <= 0,
      monthOpens,
    },
    JSON.stringify(seen),
  ).toEqual({
    controlsUsable: { today: true, previous: true, next: true, book: true, week: true, month: true },
    opensOn: 'day',
    reachedDay: true,
    dayColumns: 1,
    dayColumnWide: true,
    rosaOnDay: true,
    daySideways: true,
    weekInside: true,
    weekSideways: true,
    weekOpens: true,
    monthDays: true,
    monthInside: true,
    monthSideways: true,
    monthOpens: true,
  });
}, 5 * 60_000);

it("regression: tapping an appointment at 390px opens its drawer across the whole screen with its Contact, time, status, Reschedule and Cancel, and both work", async () => {
  const cal = await practiceCalendar('Bayside Dental cleaning', 'Treatment room 2');
  const day = dayAhead(1);
  const made = await appointment(cal.id, await patient('Priya', 'Raman'), day, '09:00');
  const page = await phonePage('calendars');
  const reachedDay = await dayViewOn(page, day);
  await event(page, 'Priya Raman').click({ timeout: WAIT });
  const sheet = page.getByTestId('booking-sheet');
  await sheet.waitFor({ state: 'visible', timeout: WAIT });
  await sheet.getByTestId('booking-contact').waitFor({ state: 'visible', timeout: WAIT });
  const box = (await sheet.boundingBox()) ?? { x: -1, y: -1, width: 0, height: 0 };
  const contact = (await sheet.getByTestId('booking-contact').innerText()).includes('Priya Raman');
  const time = await reach(sheet.getByTestId('booking-time'));
  const statusText = (await sheet.getByTestId('booking-status').innerText()).trim();
  const reschedule = await reach(sheet.getByTestId('reschedule-open'));
  const cancel = await reach(sheet.getByTestId('booking-cancel'));
  const openSideways = await sideways(page);
  const sheetWithin = await within(sheet);
  await shot(page, 'drawer');

  await sheet.getByTestId('reschedule-open').click();
  const slot = sheet.getByTestId('slot').filter({ hasText: /^11:00/ }).first();
  await slot.click({ timeout: WAIT });
  const picked = (await slot.getAttribute('aria-selected')) === 'true';
  const submit = await reach(sheet.getByTestId('reschedule-submit'));
  await sheet.getByTestId('reschedule-submit').click();
  const want = instant(day, '11:00', ZONE);
  const moved = await poll(async () => ((await getBooking(made.id)).start === want ? true : null));

  await sheet.getByTestId('booking-cancel').click({ timeout: WAIT });
  const confirm = await reach(sheet.getByTestId('booking-cancel-confirm'));
  await sheet.getByTestId('booking-cancel-confirm').click();
  const cancelled = await poll(async () => ((await getBooking(made.id)).status === 'cancelled' ? true : null));
  const shownCancelled = await poll(async () => (/cancel/i.test(await sheet.getByTestId('booking-status').innerText()) ? true : null));
  await shot(page, 'drawer-cancelled');

  const seen = { reachedDay, box, time, statusText, reschedule, cancel, openSideways, sheetWithin, submit, confirm, start: (await getBooking(made.id)).start };
  expect(
    {
      reachedDay,
      fullWidth: Math.round(box.x) <= 0 && Math.round(box.x + box.width) >= PHONE.width,
      contact,
      time: usable(time),
      status: statusText,
      reschedule: usable(reschedule),
      cancel: usable(cancel),
      openSideways: openSideways <= 0,
      sheetWithin: sheetWithin <= 0,
      picked,
      submit: usable(submit),
      moved,
      confirm: usable(confirm),
      cancelled,
      shownCancelled,
    },
    JSON.stringify(seen),
  ).toEqual({
    reachedDay: true,
    fullWidth: true,
    contact: true,
    time: true,
    status: 'Booked',
    reschedule: true,
    cancel: true,
    openSideways: true,
    sheetWithin: true,
    picked: true,
    submit: true,
    moved: true,
    confirm: true,
    cancelled: true,
    shownCancelled: true,
  });
}, 5 * 60_000);

it('regression: Book appointment at 390px picks the Calendar, the Contact, the day and a time, books, and the appointment shows on the grid', async () => {
  const name = 'Bayside Dental fillings';
  const cal = await practiceCalendar(name, 'Treatment room 3');
  const tomas = await patient('Tomás', 'Herrera');
  const day = dayAhead(2);
  const page = await phonePage('calendars');
  await page.getByTestId('calendar-grid').waitFor({ state: 'visible', timeout: WAIT });
  await page.getByTestId('book-appointment').click({ timeout: WAIT });
  const dialog = page.getByTestId('book-dialog');
  await dialog.waitFor({ state: 'visible', timeout: WAIT });
  const card = (await dialog.locator(':scope > div').first().boundingBox()) ?? { x: -1, y: -1, width: 0, height: 0 };

  await dialog.locator('#book-calendar').click({ timeout: WAIT });
  await page.getByRole('option', { name: new RegExp(name) }).first().click({ timeout: WAIT });
  await dialog.locator('button[aria-label^="Contact"]').first().click({ timeout: WAIT });
  await page.getByPlaceholder('Search by name, email or phone').fill('Herrera');
  await page.getByRole('option', { name: /Tomás Herrera/ }).first().click({ timeout: WAIT });
  const slotsRead = page.waitForResponse((r) => r.url().includes('calendars/slots/list') && decodeURIComponent(r.url()).includes(day) && r.ok(), { timeout: WAIT });
  await dialog.locator('#book-date').fill(day);
  await slotsRead;
  const slot = dialog.getByTestId('slot').filter({ hasText: /^10:30/ }).first();
  await slot.click({ timeout: WAIT });
  const picked = (await slot.getAttribute('aria-selected')) === 'true';
  const dialogSideways = await sideways(page);
  const cardWithin = await within(dialog.locator(':scope > div').first());
  const submit = await reach(dialog.getByTestId('book-submit'));
  await shot(page, 'book-dialog');
  await dialog.getByTestId('book-submit').click();
  const closed = await dialog.waitFor({ state: 'hidden', timeout: WAIT }).then(() => true, () => false);

  const booked = await poll(async () => {
    const out = ok<{ bookings: BookingOut[] }>(await owner().call('calendars.bookings.list', { filter: 'upcoming', from: day, to: day, calendarIds: [cal.id], timeZone: ZONE, view: 'list' }), 'listing the day');
    return out.bookings.find((b) => b.contactId === tomas) ?? null;
  });
  const reachedDay = await dayViewOn(page, day);
  const shown = await event(page, 'Tomás Herrera').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
  await shot(page, 'booked');

  const seen = { card, picked, dialogSideways, cardWithin, submit, closed, start: booked?.start ?? null };
  expect(
    {
      cardFits: card.width > 0 && card.x >= -0.5 && card.x + card.width <= PHONE.width + 0.5,
      picked,
      dialogSideways: dialogSideways <= 0,
      cardWithin: cardWithin <= 0,
      submit: usable(submit),
      closed,
      start: booked?.start ?? null,
      reachedDay,
      shown,
    },
    JSON.stringify(seen),
  ).toEqual({ cardFits: true, picked: true, dialogSideways: true, cardWithin: true, submit: true, closed: true, start: instant(day, '10:30', ZONE), reachedDay: true, shown: true });
}, 5 * 60_000);

it('regression: Blocked off time made at 390px shows on the Day grid', async () => {
  await practiceCalendar('Bayside Dental crowns', 'Treatment room 4');
  const day = dayAhead(3);
  const page = await phonePage('calendars');
  const reachedDay = await dayViewOn(page, day);
  await page.getByTestId('book-appointment').click({ timeout: WAIT });
  const dialog = page.getByTestId('book-dialog');
  await dialog.waitFor({ state: 'visible', timeout: WAIT });
  await dialog.getByTestId('book-tab-block').click();
  const form = dialog.getByTestId('block-form');
  await form.waitFor({ state: 'visible', timeout: WAIT });
  await form.getByTestId('block-title').fill('Staff training');
  const dateShown = await form.getByTestId('block-date').inputValue();
  await form.getByTestId('block-from').fill('16:00');
  await form.getByTestId('block-until').fill('17:00');
  const formSideways = await sideways(page);
  const submit = await reach(form.getByTestId('block-submit'));
  await shot(page, 'block-form');
  await form.getByTestId('block-submit').click();
  const closed = await dialog.waitFor({ state: 'hidden', timeout: WAIT }).then(() => true, () => false);
  const block = page.getByTestId('block-event').filter({ hasText: 'Staff training' }).first();
  const shown = await block.waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
  const onGrid = shown ? await reach(block) : null;
  const columnDate = await page.getByTestId('day-column').first().getAttribute('data-date');
  await shot(page, 'block-shown');
  const seen = { reachedDay, dateShown, formSideways, submit, closed, onGrid, columnDate };
  expect({ reachedDay, dateShown, formSideways: formSideways <= 0, submit: usable(submit), closed, shown, onGrid: onGrid !== null && usable(onGrid), columnDate }, JSON.stringify(seen)).toEqual({
    reachedDay: true,
    dateShown: day,
    formSideways: true,
    submit: true,
    closed: true,
    shown: true,
    onGrid: true,
    columnDate: day,
  });
}, 5 * 60_000);

it('regression: the appointment list at 390px searches, filters by status and opens a row, never scrolling the page sideways', async () => {
  const cal = await practiceCalendar('Bayside Dental orthodontics', 'Treatment room 5');
  const elena = await patient('Elena', 'Sokolova');
  await appointment(cal.id, elena, dayAhead(2), '10:00');
  const second = await appointment(cal.id, elena, dayAhead(4), '10:00');
  await appointment(cal.id, await patient('Daniel', 'Okafor'), dayAhead(2), '11:00');
  ok(await owner().call('calendars.bookings.update', { id: second.id, status: 'showed' }), 'Elena showed');
  const page = await phonePage('calendars/list');
  const list = page.getByTestId('appointment-list');
  await list.waitFor({ state: 'visible', timeout: WAIT });
  await page.getByTestId('appointment-row').first().waitFor({ state: 'visible', timeout: WAIT });
  const openSideways = await sideways(page);
  const search = await reach(page.getByTestId('list-search'));
  const statusFilter = await reach(page.getByTestId('list-status'));

  await page.getByTestId('list-search').fill('Sokolova');
  const rows = page.getByTestId('appointment-row');
  const searched = await poll(async () => {
    const texts = await rows.allInnerTexts();
    return texts.length === 2 && texts.every((t) => t.includes('Elena Sokolova')) ? texts.length : null;
  });
  const searchedRows = await rows.allInnerTexts();
  const searchSideways = await sideways(page);

  await page.getByTestId('list-status').click();
  await page.getByRole('option', { name: 'Showed', exact: true }).click({ timeout: WAIT });
  const filtered = await poll(async () => {
    const statuses = await rows.evaluateAll((els) => els.map((e) => (e as unknown as { dataset: { status?: string } }).dataset.status ?? ''));
    return statuses.length === 1 && statuses[0] === 'showed' ? statuses : null;
  });
  const filterSideways = await sideways(page);
  await shot(page, 'list-filtered');

  const row = rows.first();
  const rowReach = await reach(row.locator('button').first());
  await row.locator('button').first().click();
  const sheet = page.getByTestId('booking-sheet');
  const opened = await sheet.getByTestId('booking-contact').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
  const openedName = opened ? (await sheet.getByTestId('booking-contact').innerText()).includes('Elena Sokolova') : false;
  const sheetSideways = await sideways(page);
  await shot(page, 'list-row-open');

  const seen = { openSideways, search, statusFilter, searchedRows, searchSideways, filtered, filterSideways, rowReach, sheetSideways };
  expect(
    {
      openSideways: openSideways <= 0,
      search: usable(search),
      statusFilter: usable(statusFilter),
      searched,
      searchSideways: searchSideways <= 0,
      filtered: filtered !== null,
      filterSideways: filterSideways <= 0,
      row: usable(rowReach),
      opened: openedName,
      sheetSideways: sheetSideways <= 0,
    },
    JSON.stringify(seen),
  ).toEqual({ openSideways: true, search: true, statusFilter: true, searched: 2, searchSideways: true, filtered: true, filterSideways: true, row: true, opened: true, sheetSideways: true });
}, 5 * 60_000);

it("regression: a Calendar's settings page at 390px reaches every section from its nav, keeps Save in view down a long section, and saves a change", async () => {
  const cal = await practiceCalendar('Bayside Dental whitening', 'Treatment room 6');
  const page = await phonePage(`calendars/settings/${cal.id}`);
  await page.getByTestId('calendar-editor').waitFor({ state: 'visible', timeout: WAIT });
  await page.getByTestId('editor-nav').waitFor({ state: 'visible', timeout: WAIT });
  const openSideways = await sideways(page);
  const firstTab = await reach(page.getByTestId('editor-nav-basics'));
  const lastTab = await reach(page.getByTestId('editor-nav-sync'));
  await page.getByTestId('editor-nav-sync').click();
  const syncOpen = await page.getByTestId('editor-section-sync').isVisible();

  await page.getByTestId('editor-nav-basics').scrollIntoViewIfNeeded();
  await page.getByTestId('editor-nav-basics').click();
  await page.locator('#cal-name').fill('Bayside Dental deep clean');
  await page.getByTestId('editor-nav-notifications').scrollIntoViewIfNeeded();
  await page.getByTestId('editor-nav-notifications').click();
  const section = page.getByTestId('editor-section-notifications');
  await section.waitFor({ state: 'visible', timeout: WAIT });
  await section.locator('[data-slot="editor-group"]').last().scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  const heading = (await section.locator('h3').first().boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
  const saveDown = await reach(page.getByTestId('calendar-editor-save'));
  const downSideways = await sideways(page);
  await shot(page, 'editor-scrolled');
  const save = saveDown;
  await page.getByTestId('calendar-editor-save').click();
  const saved = await poll(async () => (ok<{ name: string }>(await owner().call('calendars.get', { id: cal.id }), 'reading the Calendar').name === 'Bayside Dental deep clean' ? true : null));
  await shot(page, 'editor-saved');

  const seen = { openSideways, firstTab, lastTab, heading, saveDown, downSideways, save };
  expect(
    {
      openSideways: openSideways <= 0,
      firstTab: usable(firstTab),
      lastTab: usable(lastTab),
      syncOpen,
      scrolledDown: heading.y < 0,
      saveInView: usable(saveDown),
      downSideways: downSideways <= 0,
      save: usable(save),
      saved,
    },
    JSON.stringify(seen),
  ).toEqual({ openSideways: true, firstTab: true, lastTab: true, syncOpen: true, scrolledDown: true, saveInView: true, downSideways: true, save: true, saved: true });
}, 5 * 60_000);

it('regression: at 390px a visitor books on the public page and moves it on the change-or-cancel page, neither scrolling sideways', async () => {
  const cal = await practiceCalendar('Bayside Dental consultation', 'Treatment room 7');
  const link = ok<{ link: string }>(await owner().call('calendars.pages.update', { calendarId: cal.id, published: true }), 'publishing the page').link;
  const first = dayAhead(5);
  const later = dayAhead(6);
  const page = await visitorPage(link);
  await page.getByTestId('booking-page').waitFor({ state: 'visible', timeout: WAIT });
  const pick = async (date: string, scope: Locator) => {
    const day = scope.locator(`[data-testid="month-day"][data-date="${date}"]`);
    if ((await day.count()) === 0) await scope.getByTestId('month-next').click({ timeout: WAIT });
    await day.waitFor({ state: 'visible', timeout: WAIT });
    const r = await reach(day);
    await day.click();
    return r;
  };
  await page.getByTestId('month-day').first().waitFor({ state: 'visible', timeout: WAIT });
  const pageSideways = await sideways(page);
  const dayReach = await pick(first, page.getByTestId('booking-page'));
  const time = page.getByTestId('booking-slot').filter({ hasText: /^\s*10:00/ }).first();
  const timeReach = await reach(time);
  await time.click();
  await page.locator('#b-first').fill('Hannah');
  await page.locator('#b-last').fill('Whitfield');
  await page.locator('#b-email').fill('hannah.whitfield@example.com');
  const detailsSideways = await sideways(page);
  const submit = await reach(page.getByTestId('booking-submit'));
  await page.getByTestId('booking-submit').click();
  const confirmed = await page.getByTestId('booking-confirmed').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
  const confirmedSideways = await sideways(page);
  await shot(page, 'booking-page');
  const manage = (await page.getByTestId('booking-manage-link').getAttribute('href')) ?? '';

  const listed = async () => ok<{ bookings: BookingOut[] }>(await owner().call('calendars.bookings.list', { filter: 'upcoming', from: first, to: later, calendarIds: [cal.id], timeZone: ZONE, view: 'list' }), 'listing the Calendar').bookings;
  const made = await poll(async () => (await listed())[0] ?? null);

  const change = await visitorPage(manage);
  await change.getByTestId('booking-manage-page').waitFor({ state: 'visible', timeout: WAIT });
  await change.getByTestId('booking-manage-change').click({ timeout: WAIT });
  const form = change.getByTestId('booking-manage-change-form');
  await form.waitFor({ state: 'visible', timeout: WAIT });
  await form.getByTestId('month-day').first().waitFor({ state: 'visible', timeout: WAIT });
  const manageSideways = await sideways(change);
  const laterReach = await pick(later, form);
  const newTime = form.getByTestId('booking-manage-slot').filter({ hasText: /^\s*11:00/ }).first();
  const newTimeReach = await reach(newTime);
  await newTime.click();
  const move = await reach(form.getByTestId('booking-manage-move'));
  await form.getByTestId('booking-manage-move').click();
  const done = await change.getByTestId('booking-manage-done').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
  const doneSideways = await sideways(change);
  await shot(change, 'manage-page');
  const want = instant(later, '11:00', ZONE);
  const moved = made ? await poll(async () => ((await getBooking(made.id)).start === want ? true : null)) : null;

  const seen = { pageSideways, dayReach, timeReach, detailsSideways, submit, confirmedSideways, madeStart: made?.start ?? null, manageSideways, laterReach, newTimeReach, move, doneSideways };
  expect(
    {
      pageSideways: pageSideways <= 0,
      day: usable(dayReach),
      time: usable(timeReach),
      detailsSideways: detailsSideways <= 0,
      submit: usable(submit),
      confirmed,
      confirmedSideways: confirmedSideways <= 0,
      madeStart: made?.start ?? null,
      manageSideways: manageSideways <= 0,
      laterDay: usable(laterReach),
      newTime: usable(newTimeReach),
      move: usable(move),
      done,
      doneSideways: doneSideways <= 0,
      moved,
    },
    JSON.stringify(seen),
  ).toEqual({
    pageSideways: true,
    day: true,
    time: true,
    detailsSideways: true,
    submit: true,
    confirmed: true,
    confirmedSideways: true,
    madeStart: instant(first, '10:00', ZONE),
    manageSideways: true,
    laterDay: true,
    newTime: true,
    move: true,
    done: true,
    doneSideways: true,
    moved: true,
  });
}, 5 * 60_000);
