// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect } from 'vitest';
import type { Harness } from '../src/index.ts';
import type { BrowserPage, HarnessBrowser } from '../src/browser.ts';
import type { Outcome } from '../src/drivers.ts';
import { ADMIN, allDay, calendar, freshDay, ok, resource, rest, slotsOn, unique, visitor } from './attack-calendars.ts';
import { bookingCalendar, host, type Break } from './attack-questions-form.ts';

const WAIT = 30_000;
const FORM_MODULE = /\/shared\/questions\/questions-form\.tsx/;

export interface PatternContext {
  h: Harness;
  browser: HarnessBrowser;
  breaks?: readonly Break[];
}

async function open(ctx: PatternContext): Promise<{ page: BrowserPage; broken: () => void }> {
  const page = await ctx.browser.page({ host: host(ctx.h) });
  const applied = new Set<string>();
  const breaks = ctx.breaks ?? [];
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

function problemsIn(scope: ReturnType<BrowserPage['locator']>): Promise<Record<string, string>> {
  return scope.locator('[data-testid^="question-"]').evaluateAll((els) => {
    const out: Record<string, string> = {};
    for (const el of els as unknown as { getAttribute(n: string): string | null; querySelectorAll(s: string): ArrayLike<{ textContent: string | null }> }[]) {
      const alerts = Array.from(el.querySelectorAll('[role="alert"]')).map((a) => (a.textContent ?? '').trim());
      if (alerts.length > 0) out[(el.getAttribute('data-testid') ?? '').replace(/^question-/, '')] = alerts.join(' | ');
    }
    return out;
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const CODE_FIELDS = [
  { key: 'code', label: 'Booking code', type: 'text', required: true, pattern: '[A-Z]{3}-\\d{4}', description: 'Three capitals, a dash and four digits, as on your letter.' },
  { key: 'insurer', label: 'Insurance provider', type: 'choice', options: ['Delta Dental', 'Bupa'], pattern: '^x$' },
];

export async function bookingPattern(ctx: PatternContext): Promise<void> {
  const cal = await bookingCalendar(ctx.h, 'Bayside Dental cleaning', CODE_FIELDS);
  const { page, broken } = await open(ctx);
  const sends: unknown[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && /calendars[./]bookings[./]create/.test(request.url())) sends.push(request.postData());
  });
  try {
    await page.goto(new URL(cal.link, `https://${host(ctx.h)}`).href, { timeout: 120_000 });
    await page.getByTestId('booking-slot').first().click({ timeout: 120_000 });
    await page.locator('#b-first').waitFor({ state: 'visible', timeout: WAIT });
    broken();
    const form = page.locator('form').filter({ has: page.getByTestId('booking-submit') });
    await page.locator('#b-first').fill('Rosa');
    await page.locator('#b-last').fill('Delgado');
    await page.locator('#b-email').fill(`rosa.delgado.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.com`);
    const help = (await form.getByTestId('question-code').textContent()) ?? '';
    expect(help, "the Calendar's help shows under its question").toContain('Three capitals, a dash and four digits, as on your letter.');
    await form.getByLabel(/^Booking code/).fill('Code ABC-1234');
    await form.getByTestId('question-insurer').locator('label').filter({ hasText: 'Bupa' }).first().click({ timeout: WAIT });
    await page.getByTestId('booking-submit').click({ timeout: WAIT });
    await sleep(1_500);
    const held = { problems: await problemsIn(form), sent: sends.length, invalid: await form.getByLabel(/^Booking code/).getAttribute('aria-invalid') };
    expect(held, 'an answer outside the pattern is held in the browser, under its question, before anything is sent').toEqual({ problems: { code: "This doesn't match the format." }, sent: 0, invalid: 'true' });
    await form.getByLabel(/^Booking code/).fill(' ABC-1234 ');
    await page.getByTestId('booking-submit').click({ timeout: WAIT });
    const confirmed = await page.getByTestId('booking-confirmed').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
    const listed = ok<{ bookings: { answers: Record<string, unknown> }[] }>(await rest(ctx.h, ADMIN).call('calendars.bookings.list', { calendarIds: [cal.id], filter: 'all' }), 'listing the bookings');
    expect({ confirmed, answers: listed.bookings.map((b) => b.answers) }, 'a good answer books and is kept trimmed, with the choice its kept pattern never refused').toEqual({ confirmed: true, answers: [{ code: 'ABC-1234', insurer: 'Bupa' }] });
  } finally {
    await page.context().close();
  }
}

export function patternChecks(h: Harness) {
  const problems = (outcome: Outcome): Record<string, unknown> => (outcome.ok ? { ok: true } : Object.fromEntries((outcome.error.fields ?? []).map((f) => [f.path, outcome.error.code])));

  const REFUSED_PATTERNS: Record<string, string> = {
    'a repeat of a repeat': '(a+)+$',
    'a repeat of a starred word': '(\\w*)*',
    'a counted repeat of a repeat': '(?:\\d+){2,}',
    'a back reference': '(a)\\1',
    'a named back reference': '(?<x>a)\\k<x>',
    'an unbalanced group': '([A-Z]{3}',
    'a pattern of 201 characters': `[A-Z]${'x'.repeat(196)}`,
  };

  const CODE = '[A-Z]{3}-\\d{4}';

  async function sitesForm(fields: readonly Record<string, unknown>[]): Promise<Outcome> {
    return rest(h, 'Sam').call('sites.forms.create', { name: unique('Bayside Dental booking code'), fields });
  }

  async function publishedForm(fields: readonly Record<string, unknown>[]): Promise<string> {
    const made = ok<{ id: string }>(await sitesForm(fields), 'building the form');
    ok(await rest(h, 'Sam').call('sites.forms.update', { id: made.id, publish: true }), 'publishing it');
    return made.id;
  }

  async function submissionsOf(formId: string): Promise<Record<string, unknown>[]> {
    return ok<{ submissions: { answers: Record<string, unknown> }[] }>(await rest(h, 'Sam').call('sites.submissions.list', { formId, limit: 100 }), 'listing the submissions').submissions.map((s) => s.answers);
  }

  async function patternCalendar(fields: readonly Record<string, unknown>[]): Promise<string> {
    const room = await resource(h, 'UTC');
    const cal = await calendar(h, { name: unique('Bayside Dental cleaning'), timeZone: 'UTC', hours: allDay('UTC'), resources: { pick: 'all', resourceIds: [room] } });
    ok(await rest(h, ADMIN).call('calendars.pages.update', { calendarId: cal.id, published: true, form: { fields, consent: null } }), 'publishing the page with its questions');
    return cal.id;
  }

  let booked = 0;
  async function bookWith(calendarId: string, answers: Record<string, unknown>): Promise<Outcome> {
    const day = freshDay(2 + (booked++ % 20));
    const slots = await slotsOn(visitor(h), calendarId, day, day, { timeZone: 'UTC' });
    const start = slots[booked % Math.max(1, slots.length)]?.start ?? slots[0]?.start ?? '';
    return visitor(h).call('calendars.bookings.create', { calendarId, start, timeZone: 'UTC', person: { firstName: 'Rosa', lastName: 'Delgado', email: `rosa.delgado.${Date.now()}.${booked}@example.com` }, answers });
  }

  const FIELDS = [
    { key: 'code', label: 'Booking code', type: 'text', pattern: CODE, description: 'Three capitals, a dash and four digits, as on your letter.' },
    { key: 'work', label: 'Work email', type: 'email', pattern: '.+@baysidedental\\.example' },
    { key: 'day', label: 'Preferred day', type: 'choice', options: ['Monday', 'Tuesday'], pattern: '^x$' },
    { key: 'visits', label: 'Visits a year', type: 'number', pattern: '^x$' },
    { key: 'extras', label: 'Extras', type: 'checkbox', options: ['Whitening', 'Fluoride'], pattern: '^x$' },
  ];

  async function refusedAtSave(): Promise<void> {
    const cal = await calendar(h, { name: unique('Bayside Dental exam'), timeZone: 'UTC', hours: allDay('UTC') });
    const madeForm = ok<{ id: string }>(await sitesForm([{ key: 'code', label: 'Booking code', type: 'text' }]), 'a form to change');
    const seen: Record<string, unknown> = {};
    for (const [what, pattern] of Object.entries(REFUSED_PATTERNS)) {
      const field = { key: 'code', label: 'Booking code', type: 'text', pattern };
      seen[what] = {
        'sites.forms.create': problems(await sitesForm([field]))['fields.0.pattern'],
        'sites.forms.update': problems(await rest(h, 'Sam').call('sites.forms.update', { id: madeForm.id, fields: [field] }))['fields.0.pattern'],
        'calendars.create': problems(await rest(h, ADMIN).call('calendars.create', { name: unique('Bayside Dental exam'), timeZone: 'UTC', hours: allDay('UTC'), form: { fields: [field], consent: null } }))['form.fields.0.pattern'],
        'calendars.update': problems(await rest(h, ADMIN).call('calendars.update', { id: cal.id, form: { fields: [field], consent: null } }))['form.fields.0.pattern'],
        'calendars.pages.update': problems(await rest(h, ADMIN).call('calendars.pages.update', { calendarId: cal.id, form: { fields: [field], consent: null } }))['form.fields.0.pattern'],
      };
    }
    const refusedEverywhere = { 'sites.forms.create': 'invalid_input', 'sites.forms.update': 'invalid_input', 'calendars.create': 'invalid_input', 'calendars.update': 'invalid_input', 'calendars.pages.update': 'invalid_input' };
    expect(seen, 'each pattern refused at fields.0.pattern (Sites) and form.fields.0.pattern (Calendars)').toEqual(Object.fromEntries(Object.keys(REFUSED_PATTERNS).map((k) => [k, refusedEverywhere])));
    const kept = ok<{ form: { fields: { pattern?: string }[] } }>(await rest(h, ADMIN).call('calendars.get', { id: cal.id }), 'reading the Calendar');
    expect(kept.form.fields.map((f) => f.pattern ?? null), 'no refused pattern was kept').not.toContain(REFUSED_PATTERNS['a repeat of a repeat']);
  }

  async function keptAtSave(): Promise<void> {
    const long = `[A-Z]${'x'.repeat(195)}`;
    expect(long.length).toBe(200);
    for (const pattern of [long, CODE, '\\+?[0-9 ]{6,20}']) {
      const field = { key: 'code', label: 'Booking code', type: 'text', pattern };
      const made = ok<{ id: string }>(await sitesForm([field]), `a form with ${pattern.slice(0, 30)}`);
      const read = ok<{ draft?: { fields: { pattern?: string }[] }; fields?: { pattern?: string }[] }>(await rest(h, 'Sam').call('sites.forms.get', { id: made.id }), 'reading the form');
      expect((read.draft?.fields ?? read.fields ?? [])[0]?.pattern, 'the pattern is kept as written').toBe(pattern);
      const calId = await patternCalendar([field]);
      const cal = ok<{ form: { fields: { pattern?: string }[] } }>(await rest(h, ADMIN).call('calendars.get', { id: calId }), 'reading the Calendar');
      expect(cal.form.fields[0]?.pattern, 'and on the Calendar').toBe(pattern);
    }
  }

  async function sitesSubmit(): Promise<void> {
    const formId = await publishedForm(FIELDS);
    const send = (answers: Record<string, unknown>) => h.anonymous('Harbor Digital', 'Acme').driver('rest').call('sites.forms.submit', { formId, answers });
    const refused = {
      partial: problems(await send({ code: 'xABC-1234y' })),
      short: problems(await send({ code: 'AB-1234' })),
      lower: problems(await send({ code: 'abc-1234' })),
      email: problems(await send({ work: 'rosa@gmail.example' })),
    };
    expect(refused, 'each answer outside its pattern refused at its key').toEqual({ partial: { 'answers.code': 'invalid_input' }, short: { 'answers.code': 'invalid_input' }, lower: { 'answers.code': 'invalid_input' }, email: { 'answers.work': 'invalid_input' } });
    const out = await send({ code: '  ABC-1234  ', work: 'rosa@baysidedental.example', day: 'Monday', visits: 2, extras: ['Fluoride'] });
    expect(problems(out), 'good answers, and a choice, a number and a box whose pattern never runs, are taken').toEqual({ ok: true });
    expect(problems(await send({ day: 'Tuesday' })), 'an empty optional patterned answer is not checked').toEqual({ ok: true });
    const kept = await submissionsOf(formId);
    expect(kept.map((a) => a['code'] ?? null).sort(), 'the code is kept trimmed').toEqual(['ABC-1234', null]);
  }

  async function bookingCreate(): Promise<void> {
    const calId = await patternCalendar(FIELDS);
    const refused = { partial: problems(await bookWith(calId, { code: 'Code ABC-1234' })), email: problems(await bookWith(calId, { work: 'rosa@baysidedental.example.org' })) };
    expect(refused, 'each answer outside its pattern refused at its key').toEqual({ partial: { 'answers.code': 'invalid_input' }, email: { 'answers.work': 'invalid_input' } });
    const good = await bookWith(calId, { code: 'ABC-1234', work: 'rosa@baysidedental.example', day: 'Monday', visits: 3, extras: ['Whitening'] });
    expect(problems(good), 'good answers, and unpatterned types with a pattern kept on them, book').toEqual({ ok: true });
    const listed = ok<{ bookings: { answers: Record<string, unknown> }[] }>(await rest(h, ADMIN).call('calendars.bookings.list', { calendarIds: [calId], filter: 'all' }), 'listing the bookings');
    expect(listed.bookings.map((b) => b.answers), 'the booking keeps the answers').toEqual([{ code: 'ABC-1234', work: 'rosa@baysidedental.example', day: 'Monday', visits: 3, extras: ['Whitening'] }]);
  }

  return { problems, sitesForm, refusedAtSave, keptAtSave, sitesSubmit, bookingCreate };
}
