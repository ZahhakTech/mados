// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import AxeBuilder from '@axe-core/playwright';
import { expect } from 'vitest';
import type { Harness } from '../src/index.ts';
import type { BrowserPage, HarnessBrowser } from '../src/browser.ts';
import { ADMIN, BRAND, allDay, calendar, ok, resource, rest, unique } from './attack-calendars.ts';

export const WAIT = 30_000;

export interface Break {
  name: string;
  find: RegExp;
  put: string;
}

export interface FormContext {
  h: Harness;
  browser: HarnessBrowser;
  breaks?: readonly Break[];
}

const FORM_MODULE = /\/shared\/questions\/questions-form\.tsx/;

async function open(ctx: FormContext, options: { host?: string; width?: number } = {}): Promise<{ page: BrowserPage; broken: () => void }> {
  const page = await ctx.browser.page(options.host ? { host: options.host } : {});
  if (options.width) await page.setViewportSize({ width: options.width, height: 844 });
  const breaks = ctx.breaks ?? [];
  const applied = new Set<string>();
  if (breaks.length > 0) {
    await page.route(FORM_MODULE, async (route) => {
      const url = new URL(route.request().url());
      const response = await route.fetch({ url: `${ctx.browser.origin}${url.pathname}${url.search}` });
      let body = await response.text();
      for (const b of breaks) {
        const next = body.replace(b.find, b.put);
        if (next !== body) applied.add(b.name);
        body = next;
      }
      await route.fulfill({ response, body });
    });
  }
  return { page, broken: () => expect([...applied], 'the served questions form carries every break').toEqual(breaks.map((b) => b.name)) };
}

const words = async (page: BrowserPage) => ((await page.locator('body').textContent()) ?? '').replace(/\s+/g, ' ').slice(0, 1200);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function problemsIn(scope: ReturnType<BrowserPage['getByTestId']>): Promise<Record<string, string>> {
  return scope.locator('[data-testid^="question-"]').evaluateAll((els) => {
    const out: Record<string, string> = {};
    for (const el of els as unknown as { getAttribute(n: string): string | null; querySelectorAll(s: string): ArrayLike<{ textContent: string | null }> }[]) {
      const alerts = Array.from(el.querySelectorAll('[role="alert"]')).map((a) => (a.textContent ?? '').trim());
      if (alerts.length > 0) out[(el.getAttribute('data-testid') ?? '').replace(/^question-/, '')] = alerts.join(' | ');
    }
    return out;
  });
}

async function tile(scope: ReturnType<BrowserPage['getByTestId']>, key: string, option: string): Promise<void> {
  await scope.getByTestId(`question-${key}`).locator('label').filter({ hasText: option }).first().click({ timeout: WAIT });
}

const DEMO = '/gallery/questions';

async function demo(ctx: FormContext, options: { width?: number; query?: string } = {}) {
  const { page, broken } = await open(ctx, options.width ? { width: options.width } : {});
  await page.goto(`${DEMO}${options.query ?? ''}`, { timeout: 120_000 });
  await page.getByTestId('questions-panel-light').getByTestId('questions').waitFor({ state: 'visible', timeout: 120_000 });
  broken();
  return { page, light: page.getByTestId('questions-panel-light'), dark: page.getByTestId('questions-panel-dark') };
}

async function sentFrom(panel: ReturnType<BrowserPage['getByTestId']>): Promise<unknown> {
  const box = panel.getByTestId('questions-sent');
  if ((await box.count()) === 0) return null;
  return JSON.parse((await box.locator(':scope > :nth-child(2)').textContent()) ?? 'null');
}

export async function demoEveryType(ctx: FormContext): Promise<void> {
  const { page, light } = await demo(ctx);
  try {
    const seen: Record<string, unknown> = {};
    const role = (r: Parameters<BrowserPage['getByRole']>[0], name: RegExp) => light.getByRole(r, { name });
    seen['text'] = await role('textbox', /^Full name/).count();
    seen['email'] = await role('textbox', /^Email/).count();
    seen['phone'] = await role('textbox', /^Phone/).count();
    seen['date'] = await light.getByLabel('Preferred date').getAttribute('type');
    seen['number'] = await role('spinbutton', /^Number of guests/).count();
    seen['choice tiles'] = await role('group', /^Which service\?/).getByRole('radio').count();
    seen['choice list'] = await role('combobox', /^Country/).count();
    seen['checkbox options'] = await role('group', /^Anything else\?/).getByRole('checkbox').count();
    seen['address'] = await role('group', /^Address/).getByRole('textbox').count();
    seen['multiline'] = await role('textbox', /^Notes/).evaluate((e) => (e as unknown as { tagName: string }).tagName);
    seen['single checkbox'] = await role('checkbox', /^I agree to the cancellation policy/).count();
    seen['consent ticked'] = await role('checkbox', /^Send me offers by email/).isChecked();
    seen['consent wording'] = await role('checkbox', /^Send me offers by email/).getAttribute('aria-describedby').then(async (id) => (id ? (await page.locator(`[id="${id.split(' ')[0]}"]`).textContent())?.trim() : null));
    const text = (await light.getByTestId('questions').textContent()) ?? '';
    seen['content words'] = text.includes('Tell us a little about your visit.');
    seen['nothing for hidden, file, calculated or html alone'] = {
      html: text.includes('Runs only in the hosted form'),
      file: await light.locator('input[type="file"]').count(),
      labels: ['Source', 'Photo', 'Total', 'Own HTML'].filter((l) => text.includes(l)),
      boxes: await light.locator('[data-testid="question-source"], [data-testid="question-upload"], [data-testid="question-total"], [data-testid="question-widget"]').count(),
    };
    const unlabelled = (await new AxeBuilder({ page }).include('[data-testid="questions-panel-light"]').withRules(['label', 'aria-input-field-name', 'aria-toggle-field-name']).analyze()).violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.target.join(' ')}`));
    seen['unlabelled'] = unlabelled;
    expect(seen, `each type of the demo with its label (${await words(page)})`).toEqual({
      text: 1,
      email: 1,
      phone: 1,
      date: 'date',
      number: 1,
      'choice tiles': 3,
      'choice list': 1,
      'checkbox options': 2,
      address: 4,
      multiline: 'TEXTAREA',
      'single checkbox': 1,
      'consent ticked': true,
      'consent wording': 'You can unsubscribe at any time from any email we send.',
      'content words': true,
      'nothing for hidden, file, calculated or html alone': { html: false, file: 0, labels: [], boxes: 0 },
      unlabelled: [],
    });

    await role('textbox', /^Full name/).fill('Rosa Delgado');
    await role('textbox', /^Email/).fill('rosa.delgado@example.com');
    await role('textbox', /^Phone/).fill('+44 20 7946 0123');
    await light.getByLabel('Preferred date').fill('2027-03-14');
    await role('spinbutton', /^Number of guests/).fill('3');
    await tile(light, 'service', 'Colour');
    await tile(light, 'colour', 'Cool');
    const shadeShown = await light.getByTestId('question-colour').count();
    await tile(light, 'service', 'Haircut');
    const shadeAfter = await light.getByTestId('question-colour').count();
    await role('combobox', /^Country/).click({ timeout: WAIT });
    await page.getByRole('option', { name: 'Portugal' }).click({ timeout: WAIT });
    await tile(light, 'extras', 'Head massage');
    await tile(light, 'extras', 'Beard trim');
    const address = role('group', /^Address/);
    await address.getByRole('textbox', { name: 'Street' }).fill('12 Harbour Road');
    await address.getByRole('textbox', { name: 'City' }).fill('Bristol');
    await address.getByRole('textbox', { name: 'Postcode' }).fill('BS1 4DJ');
    await role('textbox', /^Notes/).fill('Window seat please.\nNo fragrance.');
    await role('checkbox', /^I agree to the cancellation policy/).click({ timeout: WAIT });
    await light.getByTestId('questions-send').click({ timeout: WAIT });
    const sent = await sentFrom(light);
    expect({ shadeShown, shadeAfter, sent }, `Send hands on each shown answer, and not the shade of a service no longer picked (${await words(page)})`).toEqual({
      shadeShown: 1,
      shadeAfter: 0,
      sent: {
        name: 'Rosa Delgado',
        email: 'rosa.delgado@example.com',
        phone: '+44 20 7946 0123',
        visit: '2027-03-14',
        guests: 3,
        service: 'Haircut',
        country: 'Portugal',
        extras: ['Head massage', 'Beard trim'],
        address: { lines: ['12 Harbour Road'], city: 'Bristol', postalCode: 'BS1 4DJ' },
        notes: 'Window seat please.\nNo fragrance.',
        terms: true,
        news: true,
        source: 'newsletter',
      },
    });
  } finally {
    await page.context().close();
  }
}

export async function demoRequired(ctx: FormContext): Promise<void> {
  const { page, light } = await demo(ctx);
  try {
    await light.getByTestId('questions-send').click({ timeout: WAIT });
    await sleep(300);
    const first = {
      sent: await sentFrom(light),
      problems: await problemsIn(light),
      focused: await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { id: string } | null } }).document.activeElement?.id ?? null),
      invalid: await light.getByRole('textbox', { name: /^Full name/ }).getAttribute('aria-invalid'),
      starred: await light.getByRole('textbox', { name: /^Full name\s*\(required\)$/ }).count(),
    };
    expect(first, `Send with the required questions empty sends nothing and says so at each, the first taking the focus (${await words(page)})`).toEqual({
      sent: null,
      problems: { name: 'This is required.', email: 'This is required.', service: 'This is required.', terms: 'This is required.' },
      focused: 'q-light-name',
      invalid: 'true',
      starred: 1,
    });
    await light.getByRole('textbox', { name: /^Full name/ }).fill('Rosa Delgado');
    await light.getByRole('textbox', { name: /^Email/ }).fill('rosa@');
    await tile(light, 'service', 'Colour');
    await light.getByRole('checkbox', { name: /^I agree to the cancellation policy/ }).click({ timeout: WAIT });
    await light.getByTestId('questions-send').click({ timeout: WAIT });
    await sleep(300);
    const second = { sent: await sentFrom(light), problems: await problemsIn(light) };
    expect(second, `a shade required once Colour is picked, and an email that is not one, are held at their questions (${await words(page)})`).toEqual({
      sent: null,
      problems: { email: 'This must be an email address.', colour: 'This is required.' },
    });
  } finally {
    await page.context().close();
  }
}

export async function demoRefusal(ctx: FormContext): Promise<void> {
  const { page, light } = await demo(ctx);
  try {
    await light.getByTestId('questions-refuse').click({ timeout: WAIT });
    const seen = {
      problems: await problemsIn(light),
      alerts: await light.getByRole('alert').count(),
      emailInvalid: await light.getByRole('textbox', { name: /^Email/ }).getAttribute('aria-invalid'),
      nameInvalid: await light.getByRole('textbox', { name: /^Full name/ }).getAttribute('aria-invalid'),
    };
    expect(seen, `a refusal's problems at answers.email and answers.address.postalCode land on those two questions alone (${await words(page)})`).toEqual({
      problems: { email: 'Email must be an email address.', address: 'Address needs a postcode.' },
      alerts: 2,
      emailInvalid: 'true',
      nameInvalid: null,
    });
  } finally {
    await page.context().close();
  }
}

interface Box {
  key: string;
  left: number;
  right: number;
}

async function layoutOf(page: BrowserPage): Promise<{ scroll: number; width: number; outside: Box[]; dir: string | null }> {
  const boxes = await page.locator('[data-testid^="question-"]').evaluateAll((els) =>
    (els as unknown as { getAttribute(n: string): string | null; getBoundingClientRect(): { left: number; right: number } }[]).map((el) => {
      const r = el.getBoundingClientRect();
      return { key: el.getAttribute('data-testid') ?? '', left: Math.round(r.left), right: Math.round(r.right) };
    }),
  );
  const { scroll, width } = await page.evaluate(() => {
    const d = (globalThis as unknown as { document: { documentElement: { scrollWidth: number; clientWidth: number } } }).document.documentElement;
    return { scroll: d.scrollWidth, width: d.clientWidth };
  });
  return { scroll, width, outside: boxes.filter((b) => b.left < 0 || b.right > width), dir: await page.getByTestId('questions-panel-light').getAttribute('dir') };
}

export async function demoNarrowAndRtl(ctx: FormContext): Promise<void> {
  const seen: Record<string, unknown> = {};
  for (const dir of ['rtl', 'ltr'] as const) {
    const { page, light } = await demo(ctx, { width: 390, query: dir === 'rtl' ? '?dir=rtl' : '' });
    try {
      await light.getByTestId('questions-refuse').click({ timeout: WAIT });
      await tile(light, 'service', 'Colour');
      const layout = await layoutOf(page);
      const option = light.getByTestId('question-service').locator('label').first();
      const letter = await option.locator('span[aria-hidden]').boundingBox();
      const optionWords = await option.locator('span').last().boundingBox();
      seen[dir] = { dir: layout.dir, sideways: layout.scroll > layout.width, outside: layout.outside, letterAtStart: letter && optionWords ? (dir === 'rtl' ? letter.x > optionWords.x : letter.x < optionWords.x) : null };
    } finally {
      await page.context().close();
    }
  }
  expect(seen, 'at 390px, right to left and left to right, no question leaves the screen and the page never scrolls sideways').toEqual({
    rtl: { dir: 'rtl', sideways: false, outside: [], letterAtStart: true },
    ltr: { dir: 'ltr', sideways: false, outside: [], letterAtStart: true },
  });
}

function luminance(rgb: string): number {
  const [r, g, b] = (rgb.match(/\d+(\.\d+)?/g) ?? ['0', '0', '0']).slice(0, 3).map((v) => {
    const c = Number(v) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export async function demoDarkContrast(ctx: FormContext): Promise<void> {
  const { page, dark } = await demo(ctx);
  try {
    await dark.getByTestId('questions-refuse').click({ timeout: WAIT });
    await tile(dark, 'service', 'Colour');
    await tile(dark, 'extras', 'Beard trim');
    const background = await dark.evaluate((e) => {
      const g = globalThis as unknown as { getComputedStyle(e: unknown): { backgroundColor: string }; document: { createElement(t: string): { width: number; height: number; getContext(k: string): { fillStyle: string; fillRect(x: number, y: number, w: number, h: number): void; getImageData(x: number, y: number, w: number, h: number): { data: number[] } } } } };
      const canvas = g.document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      const c = canvas.getContext('2d');
      c.fillStyle = g.getComputedStyle(e).backgroundColor;
      c.fillRect(0, 0, 1, 1);
      const [r, gr, b] = c.getImageData(0, 0, 1, 1).data;
      return `rgb(${r}, ${gr}, ${b})`;
    });
    const result = await new AxeBuilder({ page }).include('[data-testid="questions-panel-dark"]').withRules(['color-contrast']).analyze();
    const low = result.violations.flatMap((v) => v.nodes.map((n) => `${n.target.join(' ')}: ${n.failureSummary?.split('\n').pop()?.trim() ?? ''}`));
    expect({ dark: luminance(background) < 0.2, low }, `the dark panel (${background}) has no words below WCAG AA contrast`).toEqual({ dark: true, low: [] });
  } finally {
    await page.context().close();
  }
}

export const host = (h: Harness) => h.world.brands.find((brand) => brand.name === BRAND)?.host ?? '';

export async function bookingCalendar(h: Harness, name: string, fields: readonly Record<string, unknown>[]): Promise<{ id: string; link: string }> {
  const room = await resource(h, 'UTC');
  const cal = await calendar(h, { name: unique(name), timeZone: 'UTC', hours: allDay('UTC'), resources: { pick: 'all', resourceIds: [room] } });
  const page = ok<{ link: string }>(await rest(h, ADMIN).call('calendars.pages.update', { calendarId: cal.id, published: true, form: { fields, consent: null } }), 'publishing the page with its questions');
  return { id: cal.id, link: page.link };
}

async function bookingPage(ctx: FormContext, link: string, query = '') {
  const { page, broken } = await open(ctx, { host: host(ctx.h) });
  await page.goto(new URL(`${link}${query}`, `https://${host(ctx.h)}`).href, { timeout: 120_000 });
  await page.getByTestId('booking-slot').first().click({ timeout: 120_000 });
  await page.locator('#b-first').waitFor({ state: 'visible', timeout: WAIT });
  broken();
  const form = page.locator('form').filter({ has: page.getByTestId('booking-submit') });
  await form.getByTestId('questions').waitFor({ state: 'attached', timeout: WAIT });
  await page.locator('#b-first').fill('Rosa');
  await page.locator('#b-last').fill('Delgado');
  await page.locator('#b-email').fill(`rosa.delgado.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.com`);
  return { page, form };
}

async function answersOf(h: Harness, calendarId: string): Promise<Record<string, unknown>[]> {
  const out = ok<{ bookings: { answers: Record<string, unknown> }[] }>(await rest(h, ADMIN).call('calendars.bookings.list', { calendarIds: [calendarId], filter: 'all' }), 'listing the bookings');
  return out.bookings.map((b) => b.answers);
}

async function submit(page: BrowserPage): Promise<boolean> {
  await page.getByTestId('booking-submit').click({ timeout: WAIT });
  return page
    .getByTestId('booking-confirmed')
    .waitFor({ state: 'visible', timeout: WAIT })
    .then(() => true)
    .catch(() => false);
}

const FIRST_VISIT = [
  { key: 'reason', label: 'Reason for visit', type: 'text', required: true },
  { key: 'returning', label: 'Have you visited before?', type: 'choice', options: ['Yes', 'No'], required: true },
  { key: 'lastVisit', label: 'When was your last visit?', type: 'date', showWhen: { field: 'returning', equals: 'Yes' }, requiredWhen: { field: 'returning', equals: 'Yes' } },
  { key: 'referrer', label: 'Who referred you?', type: 'text', showWhen: { field: 'returning', equals: 'No' } },
  { key: 'notes', label: 'Anything we should know?', type: 'text', multiline: true },
  { key: 'reminders', label: 'Text me reminders', type: 'consent', consent: { channel: 'sms', purpose: 'reminders', wording: 'Reply STOP to any text to opt out.', checkedByDefault: true } },
  { key: 'source', label: 'Source', type: 'hidden', prefillFrom: 'utm_source' },
];

export async function bookingAnswers(ctx: FormContext): Promise<void> {
  const cal = await bookingCalendar(ctx.h, 'Bayside Dental new patient exam', FIRST_VISIT);
  const { page, form } = await bookingPage(ctx, cal.link, '?utm_source=postcard');
  try {
    const start = { reminders: await page.getByRole('checkbox', { name: /^Text me reminders/ }).isChecked(), shown: await form.locator('[data-testid^="question-"]').evaluateAll((els) => els.map((e) => (e as unknown as { getAttribute(n: string): string | null }).getAttribute('data-testid'))) };
    expect(start, `the page asks the shown questions, the consent ticked as its Calendar says (${await words(page)})`).toEqual({ reminders: true, shown: ['question-reason', 'question-returning', 'question-notes', 'question-reminders'] });

    await page.getByTestId('booking-submit').click({ timeout: WAIT });
    await sleep(1_000);
    const held = {
      problems: await problemsIn(form),
      focused: await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { id: string } | null } }).document.activeElement?.id ?? null),
      booked: (await answersOf(ctx.h, cal.id)).length,
    };
    expect(held, `Schedule with the required questions empty books nothing and says so at each (${await words(page)})`).toEqual({ problems: { reason: 'This is required.', returning: 'This is required.' }, focused: 'b-reason', booked: 0 });

    await page.getByLabel(/^Reason for visit/).fill('  Chipped front tooth  ');
    await tile(form, 'returning', 'No');
    await page.getByLabel(/^Who referred you\?/).fill('Dr Okafor');
    await tile(form, 'returning', 'Yes');
    const referrerAfter = await form.getByTestId('question-referrer').count();
    await page.getByLabel(/^When was your last visit\?/).fill('2026-05-02');
    const booked = await submit(page);
    const answers = await answersOf(ctx.h, cal.id);
    expect({ referrerAfter, booked, answers }, `the booking keeps the shown answers, trimmed, the hidden source and the ticked consent, and not the referrer of a question no longer shown (${await words(page)})`).toEqual({
      referrerAfter: 0,
      booked: true,
      answers: [{ reason: 'Chipped front tooth', returning: 'Yes', lastVisit: '2026-05-02', reminders: true, source: 'postcard' }],
    });
  } finally {
    await page.context().close();
  }
}

const TWELVE = ['Check-up', 'Scale  and polish', 'Filling', 'Crown', 'Bridge', 'Veneers', 'Root canal', 'Extraction', 'Implant consult', 'Braces consult', 'Gum care', 'Night guard'];
const THIRTEEN = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday', 'Any weekday', 'Weekday  mornings', 'Weekday evenings', 'Weekend mornings', 'Weekend afternoons', 'No preference'];

export async function bookingChoices(ctx: FormContext): Promise<void> {
  const cal = await bookingCalendar(ctx.h, 'Bayside Dental treatment', [
    { key: 'treatment', label: 'Which treatment?', type: 'choice', options: TWELVE, required: true },
    { key: 'when', label: 'When suits you?', type: 'choice', options: THIRTEEN, required: true },
  ]);
  const { page, form } = await bookingPage(ctx, cal.link);
  try {
    const twelve = form.getByTestId('question-treatment');
    const thirteen = form.getByTestId('question-when');
    const valuesOf = (scope: ReturnType<BrowserPage['getByTestId']>, selector: string, read: 'value' | 'text') =>
      scope.locator(selector).evaluateAll((els, how) => (els as unknown as { value: string; textContent: string | null }[]).map((e) => (how === 'value' ? e.value : (e.textContent ?? ''))), read);
    const shape = {
      twelve: { radios: await twelve.getByRole('radio').count(), lists: await twelve.getByRole('combobox').count(), values: await valuesOf(twelve, 'input[type="radio"]', 'value') },
      thirteen: { radios: await thirteen.getByRole('radio').count(), lists: await thirteen.getByRole('combobox').count() },
    };
    await thirteen.getByRole('combobox').first().click({ timeout: WAIT }).catch(() => undefined);
    const listed = await page.getByRole('option').evaluateAll((els) => (els as unknown as { textContent: string | null }[]).map((e) => e.textContent ?? ''));
    expect({ ...shape, listed }, `twelve options are a tile each and thirteen a list, each option's words exactly as kept (${await words(page)})`).toEqual({
      twelve: { radios: 12, lists: 0, values: TWELVE },
      thirteen: { radios: 0, lists: 1 },
      listed: THIRTEEN,
    });
    await page.getByRole('option').nth(THIRTEEN.indexOf('Weekday  mornings')).click({ timeout: WAIT });
    await twelve.locator('label').nth(TWELVE.indexOf('Scale  and polish')).click({ timeout: WAIT });
    const booked = await submit(page);
    expect({ booked, answers: await answersOf(ctx.h, cal.id) }, `the booking keeps each option's exact words, two spaces and all (${await words(page)})`).toEqual({ booked: true, answers: [{ treatment: 'Scale  and polish', when: 'Weekday  mornings' }] });
  } finally {
    await page.context().close();
  }
}

const LABEL = `<img src=x onerror="window.__owned='label'">Allergies`;
const BOLD = '<b>Yes</b>';
const SCRIPTED = `No <script>window.__owned='option'</script>`;
const WORDING = `<img src=x onerror="window.__owned='wording'">You can opt out at any time.`;
const NOTICE = `<script>window.__owned='text'</script>Bring your insurance card.`;

export async function bookingMarkup(ctx: FormContext): Promise<void> {
  const cal = await bookingCalendar(ctx.h, 'Bayside Dental hygiene visit', [
    { key: 'notice', label: 'Before you come', type: 'content', text: NOTICE, html: `<img src=x onerror="window.__owned='both'">` },
    { key: 'promo', label: 'Our offer', type: 'content', html: `<img src=x onerror="window.__owned='html'"><script>window.__owned='html2'</script><p>Half price whitening</p>` },
    { key: 'allergy', label: LABEL, type: 'text' },
    { key: 'insured', label: 'Are you insured?', type: 'choice', options: [BOLD, SCRIPTED] },
    { key: 'offers', label: 'Send me offers', type: 'consent', consent: { channel: 'email', purpose: 'marketing', wording: WORDING } },
  ]);
  const { page, form } = await bookingPage(ctx, cal.link);
  try {
    await sleep(500);
    const questions = form.getByTestId('questions');
    const seen = {
      owned: await page.evaluate(() => (globalThis as unknown as { __owned?: unknown }).__owned ?? null),
      elements: await questions.locator('img, script, b, iframe').count(),
      promo: await questions.getByTestId('question-promo').count(),
      promoWords: ((await questions.textContent()) ?? '').includes('Half price whitening'),
      notice: (await questions.getByTestId('question-notice').textContent())?.trim() ?? null,
      label: (await questions.getByTestId('question-allergy').locator('label').textContent())?.trim() ?? null,
      options: await questions.getByTestId('question-insured').locator('input[type="radio"]').evaluateAll((els) => (els as unknown as { value: string }[]).map((e) => e.value)),
      optionWords: await questions.getByTestId('question-insured').locator('label span:last-child').allTextContents(),
      wording: ((await questions.getByTestId('question-offers').textContent()) ?? '').includes(WORDING),
    };
    expect(seen, `labels, options, wording and content words show as written, and no content block's HTML runs (${await words(page)})`).toEqual({
      owned: null,
      elements: 0,
      promo: 0,
      promoWords: false,
      notice: NOTICE,
      label: LABEL,
      options: [BOLD, SCRIPTED],
      optionWords: [BOLD, SCRIPTED],
      wording: true,
    });
    await tile(form, 'insured', BOLD);
    const booked = await submit(page);
    expect({ booked, answers: await answersOf(ctx.h, cal.id), owned: await page.evaluate(() => (globalThis as unknown as { __owned?: unknown }).__owned ?? null) }, 'the booking keeps the option as written').toEqual({ booked: true, answers: [{ insured: BOLD }], owned: null });
  } finally {
    await page.context().close();
  }
}

const VISIT = [
  { key: 'visit', label: 'Reason for your visit', type: 'text' },
  { key: 'visit_notes', label: 'Notes for the hygienist', type: 'text' },
  { key: 'insurer', label: 'Insurance provider', type: 'choice', options: ['Delta Dental', 'Bupa', 'None'] },
];

export async function bookingServerRefusal(ctx: FormContext): Promise<void> {
  const cal = await bookingCalendar(ctx.h, 'Bayside Dental cleaning', VISIT);
  const { page, form } = await bookingPage(ctx, cal.link);
  try {
    await page.getByLabel(/^Notes for the hygienist/).fill('Sensitive on the left side');
    await tile(form, 'insurer', 'Bupa');
    ok(await rest(ctx.h, ADMIN).call('calendars.pages.update', { calendarId: cal.id, form: { fields: VISIT.map((f) => (f.key === 'visit' ? { ...f, required: true } : f)), consent: null } }), 'making the reason required');
    await page.getByTestId('booking-submit').click({ timeout: WAIT });
    const refused = await form
      .getByTestId('question-visit')
      .getByRole('alert')
      .waitFor({ state: 'visible', timeout: WAIT })
      .then(() => true)
      .catch(() => false);
    const message = 'Fill in Reason for your visit.';
    const body = (await page.locator('body').textContent()) ?? '';
    const seen = {
      refused,
      problems: await problemsIn(form),
      said: body.split(message).length - 1,
      invalid: await page.getByLabel(/^Reason for your visit/).getAttribute('aria-invalid'),
      booked: (await answersOf(ctx.h, cal.id)).length,
    };
    expect(seen, `the server's refusal at answers.visit shows under that question alone, not under visit_notes nor as a notice (${await words(page)})`).toEqual({ refused: true, problems: { visit: message }, said: 1, invalid: 'true', booked: 0 });
  } finally {
    await page.context().close();
  }
}

export async function bookingProblemClears(ctx: FormContext): Promise<void> {
  const cal = await bookingCalendar(ctx.h, 'Bayside Dental check-up', [{ key: 'reason', label: 'Reason for visit', type: 'text', required: true }]);
  const { page, form } = await bookingPage(ctx, cal.link);
  try {
    await page.getByTestId('booking-submit').click({ timeout: WAIT });
    await form.getByTestId('question-reason').getByRole('alert').waitFor({ state: 'visible', timeout: WAIT });
    await page.getByLabel(/^Reason for visit/).fill('Toothache');
    await sleep(500);
    expect(await problemsIn(form), 'once the visitor answers the question, "This is required." is no longer said under it').toEqual({});
  } finally {
    await page.context().close();
  }
}

export async function bookingOwnIds(ctx: FormContext): Promise<void> {
  const cal = await bookingCalendar(ctx.h, 'Bayside Dental recall', [{ key: 'phone', label: 'Best number for reminders', type: 'phone' }]);
  const { page, form } = await bookingPage(ctx, cal.link);
  try {
    await page.getByText('Best number for reminders').click({ timeout: WAIT });
    const focusedInQuestion = await form.getByTestId('question-phone').evaluate((q) => {
      const doc = (globalThis as unknown as { document: { activeElement: unknown } }).document;
      return (q as unknown as { contains(n: unknown): boolean }).contains(doc.activeElement);
    });
    const sameId = await page.locator('[id="b-phone"]').count();
    expect({ focusedInQuestion, sameId }, 'clicking the question\'s label focuses its own box, and no other box on the page has its id').toEqual({ focusedInQuestion: true, sameId: 1 });
  } finally {
    await page.context().close();
  }
}

export async function bookingEmptyOptionsCheckbox(ctx: FormContext): Promise<void> {
  const cal = await bookingCalendar(ctx.h, 'Bayside Dental whitening', [{ key: 'policy', label: 'I have read the aftercare advice', type: 'checkbox', options: [], required: true }]);
  const { page, form } = await bookingPage(ctx, cal.link);
  try {
    const boxes = await form.getByTestId('question-policy').getByRole('checkbox').count();
    if (boxes > 0) await form.getByTestId('question-policy').getByRole('checkbox').first().click({ timeout: WAIT });
    const booked = await submit(page);
    expect({ boxes, booked, answers: await answersOf(ctx.h, cal.id) }, `a required checkbox kept with no options offers one box, and booking with it ticked keeps true (${await words(page)})`).toEqual({ boxes: 1, booked: true, answers: [{ policy: true }] });
  } finally {
    await page.context().close();
  }
}

export async function bookingEmptyOptionList(ctx: FormContext): Promise<void> {
  const cal = await bookingCalendar(ctx.h, 'Bayside Dental emergency', [{ key: 'when', label: 'When suits you?', type: 'choice', options: [...THIRTEEN.slice(0, 12), ''] }]);
  const { page } = await open(ctx, { host: host(ctx.h) });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)));
  try {
    await page.goto(new URL(cal.link, `https://${host(ctx.h)}`).href, { timeout: 120_000 });
    await page.getByTestId('booking-slot').first().click({ timeout: 120_000 });
    const details = await page
      .locator('#b-first')
      .waitFor({ state: 'visible', timeout: WAIT })
      .then(() => true)
      .catch(() => false);
    const asked = await page.getByTestId('question-when').count();
    expect({ details, asked, errors }, `the details step opens with the question (${await words(page)})`).toEqual({ details: true, asked: 1, errors: [] });
  } finally {
    await page.context().close();
  }
}

export async function bookingRequiredConsent(ctx: FormContext): Promise<void> {
  const cal = await bookingCalendar(ctx.h, 'Bayside Dental orthodontic consult', [{ key: 'records', label: 'You may share my records with my orthodontist', type: 'consent', required: true, consent: { channel: 'email', purpose: 'records', wording: 'Only the records for this treatment.' } }]);
  const { page, form } = await bookingPage(ctx, cal.link);
  try {
    const starred = await page.getByRole('checkbox', { name: /\(required\)$/ }).count();
    await page.getByTestId('booking-submit').click({ timeout: WAIT });
    await sleep(2_000);
    const problems = await problemsIn(form);
    const booked = (await answersOf(ctx.h, cal.id)).length;
    expect({ starred, problems, booked }, `the page and our server agree on a required consent: marked and held before sending, or booked unticked (${await words(page)})`).toEqual(booked === 1 ? { starred: 0, problems: {}, booked: 1 } : { starred: 1, problems: { records: 'This is required.' }, booked: 0 });
  } finally {
    await page.context().close();
  }
}
