// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { BrowserPage, HarnessBrowser } from '../src/browser.ts';
import { boot, type Harness } from '../src/index.ts';
import { code, ok, rest } from './attack-records.ts';

const SHOTS = fileURLToPath(new URL('../.check/screens/', import.meta.url));

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  browser = await h.browser();
  mkdirSync(SHOTS, { recursive: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SAM = 'Sam';
const THANKS = 'Thank you. Your answers were sent.';
const OWN_SITE = 'www.baysidedental.example';
let n = 0;
const tag = () => `${Date.now().toString(36)}${++n}`;

type Kind = 'form' | 'survey' | 'quiz';
interface Hosted { id: string; url: string }
interface Submission { id: string; status: string; answers: Record<string, unknown> }

const CREATE: Record<Kind, string> = { form: 'sites.forms.create', survey: 'sites.surveys.create', quiz: 'sites.quizzes.create' };

async function published(kind: Kind, name: string, fields: readonly Record<string, unknown>[], extra: Record<string, unknown> = {}, exact = false): Promise<Hosted> {
  const made = ok<{ id: string }>(await rest(h, SAM).call(CREATE[kind], { name: exact ? name : `${name} ${tag()}`, fields, ...extra }), `building the ${kind} '${name}'`);
  ok(await rest(h, SAM).call('sites.forms.update', { id: made.id, publish: true }), `publishing the ${kind} '${name}'`);
  const embed = ok<{ url: string }>(await rest(h, SAM).call('sites.forms.embed-code', { id: made.id, mode: 'inline' }), "the hosted form's address");
  return { id: made.id, url: embed.url };
}

async function submissions(formId: string): Promise<Submission[]> {
  return ok<{ submissions: Submission[] }>(await rest(h, SAM).call('sites.submissions.list', { formId, limit: 200 }), 'listing the submissions').submissions;
}

interface Sent { body: Record<string, unknown>; reply: { data?: { status?: string; responseId?: string | null; submissionId?: string | null; result?: { score?: number | null; message?: string } | null }; error?: unknown } }
interface Visit { page: BrowserPage; sent: Sent[] }
const documents: { url: string; fetchDest: string | null }[] = [];

async function visit(url: string, options: { width?: number; framing?: string; slow?: number } = {}): Promise<Visit> {
  const page = await browser.page({});
  await page.setViewportSize({ width: options.width ?? 1280, height: 900 });
  const sent: Sent[] = [];
  const address = `203.0.113.${(n % 250) + 1}`;
  await page.context().route(/^https:\/\//, async (route) => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.host === OWN_SITE) {
      await route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: options.framing ?? '<!doctype html><title>Bayside Dental</title>' });
      return;
    }
    const submitting = request.method() === 'POST' && target.pathname.endsWith('/sites/forms/submit');
    const headers = new Headers(await request.allHeaders());
    if (request.resourceType() === 'document' && request.frame().parentFrame() !== null) headers.set('sec-fetch-dest', 'iframe');
    if (request.resourceType() === 'document') documents.push({ url: target.href, fetchDest: headers.get('sec-fetch-dest') });
    headers.set('host', target.host);
    headers.set('x-forwarded-for', address);
    const body = request.postDataBuffer();
    const answer = await h.api.fetch(new Request(target.href, { method: request.method(), headers, ...(body === null ? {} : { body }) }));
    const bytes = Buffer.from(await answer.arrayBuffer());
    if (submitting) {
      if (options.slow !== undefined) await new Promise((resolve) => setTimeout(resolve, options.slow));
      sent.push({ body: JSON.parse(request.postData() ?? '{}') as Record<string, unknown>, reply: JSON.parse(bytes.toString('utf8') || '{}') as Sent['reply'] });
    }
    await route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: bytes });
  });
  ++n;
  await page.goto(url);
  await page.waitForSelector(options.framing === undefined ? 'main.ps-page' : 'iframe');
  return { page, sent };
}

const tile = (page: BrowserPage, key: string, option: string) => page.locator(`.ps-field[data-key="${key}"] .ps-option`, { hasText: option });
const field = (page: BrowserPage, key: string) => page.locator(`.ps-field[data-key="${key}"]`);
function js<T>(page: BrowserPage, expression: string): Promise<T> {
  return page.evaluate<T>(expression);
}
const each = <T>(page: BrowserPage, selector: string, property: string) => js<T[]>(page, `[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e[${JSON.stringify(property)}])`);
async function shownScreen(page: BrowserPage): Promise<number> {
  const hidden = await each<boolean>(page, 'form .ps-screen', 'hidden');
  const shown = hidden.map((x, i) => (x ? -1 : i)).filter((i) => i >= 0);
  return shown.length === 1 ? (shown[0] ?? -1) : -1;
}
async function waitForScreen(page: BrowserPage, index: number): Promise<void> {
  const until = Date.now() + 5_000;
  while ((await shownScreen(page)) !== index && Date.now() < until) await page.waitForTimeout(50);
  expect(await shownScreen(page), `screen ${index} shown alone`).toBe(index);
}
const button = (page: BrowserPage) => page.locator('button[type=submit]');
const progress = (page: BrowserPage) => js<number>(page, `parseFloat(document.querySelector('.ps-progress > span').style.width || '0')`);
const pwned = (page: BrowserPage) => js<unknown>(page, 'window.__pwn');
async function waitForSends(v: Visit, count: number): Promise<void> {
  const until = Date.now() + 10_000;
  while (v.sent.length < count && Date.now() < until) await v.page.waitForTimeout(50);
  expect(v.sent.length, `${count} sends answered`).toBeGreaterThanOrEqual(count);
}
async function thanked(page: BrowserPage): Promise<string> {
  const done = page.locator('.ps-done[role=status]');
  await done.waitFor({ state: 'visible', timeout: 10_000 });
  return (await done.innerText()).trim();
}

const HOURS = ['8:00', '8:30', '9:00', '9:30', '10:00', '10:30', '11:00', '11:30', '12:00', '12:30', '13:00', '13:30'];
const DENTISTS = ['Dr. Maya Patel', 'Dr. Omar Haddad', 'Dr. Lena Fischer', 'Dr. Tom Okafor', 'Dr. Priya Nair', 'Dr. Sofia Rossi', 'Dr. Ben Carter', 'Dr. Aiko Tanaka', 'Dr. Luis Moreno', 'Dr. Grace Kim', 'Dr. Noah Levi', 'Dr. Emma Byrne', 'Dr. Ravi Shah'];

const newPatientFields = [
  { key: 'name', label: 'Your name', type: 'text', required: true },
  { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
  { key: 'day', label: 'Preferred day', type: 'choice', options: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'] },
  { key: 'hour', label: 'Preferred time', type: 'choice', options: HOURS },
  { key: 'dentist', label: 'Preferred dentist', type: 'choice', options: DENTISTS },
  { key: 'services', label: 'What would you like help with?', type: 'checkbox', options: ['Cleaning', 'Whitening', 'Check-up'] },
];

describe('a form on one page', () => {
  it('shows every question at once, choices as tiles up to 12 and a drop-down past that, a checkbox per option, and sends them to one submission', async () => {
    const form = await published('form', 'Bayside Dental new patient', newPatientFields);
    const { page, sent } = await visit(form.url);
    expect(await page.locator('form .ps-screen').count(), 'one screen').toBe(1);
    expect(await page.locator('form .ps-screen[hidden]').count(), 'nothing hidden').toBe(0);
    expect(await page.locator('.ps-progress').count(), 'no progress bar on a form').toBe(0);
    expect(await page.locator('.ps-back').isVisible(), 'no Back on a form').toBe(false);
    for (const f of newPatientFields) expect(await field(page, f.key).isVisible(), `${f.label} shows`).toBe(true);
    expect(await page.locator('input[name="name"]').count(), 'inputs keep their field key as name').toBe(1);
    expect(await page.locator('input[name="email"][type="email"]').count()).toBe(1);
    expect(await each(page, 'input[type=radio][name="day"]', 'value'), 'five options: five radio tiles').toEqual(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']);
    expect(await each(page, 'input[type=radio][name="hour"]', 'value'), 'twelve options: still tiles').toEqual(HOURS);
    expect(await page.locator('select[name="hour"]').count()).toBe(0);
    expect(await page.locator('input[type=radio][name="dentist"]').count(), 'thirteen options: no tiles').toBe(0);
    expect((await each<string>(page, 'select[name="dentist"] option', 'value')).filter((v) => v !== ''), 'thirteen options: a drop-down').toEqual(DENTISTS);
    expect(await each(page, 'input[type=checkbox][name="services"]', 'value'), 'a checkbox per option').toEqual(['Cleaning', 'Whitening', 'Check-up']);

    await page.fill('[name="name"]', 'Maya Patel');
    await page.fill('[name="email"]', `maya.patel.${tag()}@example.com`);
    await tile(page, 'day', 'Wednesday').click();
    await tile(page, 'hour', '10:30').click();
    await page.selectOption('select[name="dentist"]', 'Dr. Ravi Shah');
    await tile(page, 'services', 'Cleaning').click();
    await tile(page, 'services', 'Check-up').click();
    expect(await page.locator('input[name="day"][value="Wednesday"]').isChecked(), 'clicking the tile picks its radio').toBe(true);
    await button(page).click();
    expect(await thanked(page)).toBe(THANKS);

    expect(sent.length, 'one send').toBe(1);
    const answers = sent[0]?.body['answers'] as Record<string, unknown>;
    expect([answers['day'], answers['hour'], answers['dentist'], answers['services']], 'the page sends the option text, and the ticked options as an array').toEqual(['Wednesday', '10:30', 'Dr. Ravi Shah', ['Cleaning', 'Check-up']]);
    const saved = await submissions(form.id);
    expect(saved.map((s) => s.status), 'one finished submission').toEqual(['finished']);
    const got = saved[0]?.answers ?? {};
    expect([got['name'], got['day'], got['hour'], got['dentist'], got['services']], 'each answer lands on the submission as sent').toEqual(['Maya Patel', 'Wednesday', '10:30', 'Dr. Ravi Shah', ['Cleaning', 'Check-up']]);
  }, 120_000);

  it('a required field left empty on a form is marked by the server and nothing is saved', async () => {
    const form = await published('form', 'Bayside Dental callback', [
      { key: 'name', label: 'Your name', type: 'text', required: true },
      { key: 'phone', label: 'Phone', type: 'phone' },
    ]);
    const { page } = await visit(form.url);
    await page.fill('[name="phone"]', '+1 202 555 0143');
    await button(page).click();
    await field(page, 'name').locator('.ps-error').waitFor({ state: 'visible', timeout: 10_000 });
    expect(await page.locator('.ps-done').count(), 'no done panel').toBe(0);
    expect(await submissions(form.id)).toEqual([]);
  }, 120_000);

  it('regression: an option written with two spaces in a drop-down is sent with one, and the form refuses the visitor', async () => {
    const odd = 'Dr.  Maya Patel';
    const form = await published('form', 'Bayside Dental dentist choice', [{ key: 'dentist', label: 'Preferred dentist', type: 'choice', required: true, options: [odd, ...DENTISTS.slice(1)] }]);
    const { page, sent } = await visit(form.url);
    await page.selectOption('select[name="dentist"]', { index: 1 });
    await button(page).click();
    await waitForSends({ page, sent }, 1);
    expect((sent[0]?.body['answers'] as Record<string, unknown>)['dentist'], 'the option as written').toBe(odd);
    expect(await thanked(page)).toBe(THANKS);
  }, 120_000);
});

const feedbackFields = [
  { key: 'heard', label: 'How did you hear about Bayside Dental?', type: 'choice', required: true, options: ['Google', 'A friend', 'Instagram'] },
  { key: 'better', label: 'What could we do better?', type: 'text', required: true },
  { key: 'recommend', label: 'Would you recommend us?', type: 'choice', options: ['Yes', 'No'] },
];

describe('a survey one screen at a time', () => {
  it('asks one question a screen: Next until the last, Back returns, the bar grows, a required question stays with its message, a lone choice moves on; saved as it goes into one response', async () => {
    const survey = await published('survey', 'Bayside Dental visit feedback', feedbackFields);
    const v = await visit(survey.url);
    const { page, sent } = v;
    expect(await page.locator('form[data-paged]').count(), 'the form is paged').toBe(1);
    expect(await page.locator('form .ps-screen').count(), 'one screen per question').toBe(3);
    await waitForScreen(page, 0);
    expect((await button(page).innerText()).trim(), 'Next on the first screen').toBe('Next');
    expect(await page.locator('.ps-back').isVisible(), 'no Back on the first screen').toBe(false);
    const first = await progress(page);
    expect(first, 'the bar starts part-way').toBeGreaterThan(0);

    await button(page).click();
    await page.waitForTimeout(400);
    expect(await shownScreen(page), 'Next with the required question unanswered stays').toBe(0);
    expect((await field(page, 'heard').locator('.ps-error').innerText()).trim(), 'and says so by the question').toBe('This is required.');
    expect(sent.length, 'nothing sent').toBe(0);

    await tile(page, 'heard', 'A friend').click();
    await waitForScreen(page, 1);
    expect(await page.locator('.ps-back').isVisible(), 'Back after the first screen').toBe(true);
    const second = await progress(page);
    expect(second, 'the bar grows').toBeGreaterThan(first);
    await waitForSends(v, 1);

    await page.locator('.ps-back').click();
    await waitForScreen(page, 0);
    expect(await page.locator('input[name="heard"][value="A friend"]').isChecked(), 'Back keeps the answer').toBe(true);
    await button(page).click();
    await waitForScreen(page, 1);
    await waitForSends(v, 2);

    await page.fill('[name="better"]', 'Evening appointments would help.');
    await button(page).click();
    await waitForScreen(page, 2);
    await waitForSends(v, 3);
    expect(await progress(page), 'the bar is full on the last screen').toBeGreaterThan(second);
    expect((await button(page).innerText()).trim(), "the last screen's button is the form's own, Send by default").toBe('Send');
    await tile(page, 'recommend', 'Yes').click();
    await page.waitForTimeout(500);
    expect(await shownScreen(page), 'a pick on the last screen does not send by itself').toBe(2);
    await button(page).click();
    expect(await thanked(page)).toBe(THANKS);
    await waitForSends(v, 4);

    const partials = sent.slice(0, 3);
    expect(partials.map((s) => s.body['partial']), 'each Next sends a partial answer').toEqual([true, true, true]);
    const responseId = partials[0]?.reply.data?.responseId;
    expect(typeof responseId, 'the first partial save answers a response').toBe('string');
    expect(sent.slice(1).map((s) => s.body['responseId']), 'every later send continues that response').toEqual([responseId, responseId, responseId]);
    const saved = await submissions(survey.id);
    expect(saved.map((s) => s.status), 'exactly one submission for the visitor, finished').toEqual(['finished']);
    expect(saved[0]?.answers, 'with every answer').toMatchObject({ heard: 'A friend', better: 'Evening appointments would help.', recommend: 'Yes' });
  }, 180_000);

  it('regression: on a slow connection a visitor answering quickly leaves two responses, one partial', async () => {
    const survey = await published('survey', 'Bayside Dental feedback on the go', feedbackFields);
    const v = await visit(survey.url, { slow: 1_500 });
    await tile(v.page, 'heard', 'Instagram').click();
    await waitForScreen(v.page, 1);
    await v.page.fill('[name="better"]', 'Text reminders.');
    await button(v.page).click();
    await waitForScreen(v.page, 2);
    await tile(v.page, 'recommend', 'No').click();
    await button(v.page).click();
    expect(await thanked(v.page)).toBe(THANKS);
    await v.page.waitForTimeout(2_000);
    const saved = await submissions(survey.id);
    expect(saved.map((s) => s.status), 'exactly one submission, finished').toEqual(['finished']);
  }, 120_000);

  it('regression: a visitor going straight through, a lone choice moving on by itself and Enter, leaves one finished response', async () => {
    const survey = await published('survey', 'Bayside Dental quick feedback', feedbackFields);
    const v = await visit(survey.url);
    await tile(v.page, 'heard', 'Google').click();
    await waitForScreen(v.page, 1);
    await v.page.fill('[name="better"]', 'Nothing, thank you.');
    await v.page.keyboard.press('Enter');
    await waitForScreen(v.page, 2);
    await tile(v.page, 'recommend', 'Yes').click();
    await button(v.page).click();
    expect(await thanked(v.page)).toBe(THANKS);
    await v.page.waitForTimeout(1_000);
    const saved = await submissions(survey.id);
    expect(saved.map((s) => s.status), 'one finished response, no partial left behind').toEqual(['finished']);
  }, 120_000);
});

describe("a survey's slides and their jumps", () => {
  const slides = [
    { id: 'welcome', jumpTo: [{ when: { field: 'newPatient', equals: 'No' }, slide: 'notes' }] },
    { id: 'referral', jumpTo: [] },
    { id: 'notes', jumpTo: [] },
  ];
  const fields = (referralRequired: boolean) => [
    { key: 'newPatient', label: 'Are you new to Bayside Dental?', type: 'choice', required: true, options: ['Yes', 'No'], slide: 0 },
    { key: 'referral', label: 'Who referred you?', type: 'text', required: referralRequired, slide: 1 },
    { key: 'notes', label: 'Anything we should know before your visit?', type: 'text', slide: 2 },
  ];

  it('follows a jump: No skips the referral slide, Back returns to the first, Yes goes through it', async () => {
    const survey = await published('survey', 'Bayside Dental before your visit', fields(false), { slides });
    const v = await visit(survey.url);
    expect(await js<string[]>(v.page, `[...document.querySelectorAll('form .ps-screen')].map((s) => s.getAttribute('data-slide'))`), 'a screen per slide').toEqual(['welcome', 'referral', 'notes']);
    await tile(v.page, 'newPatient', 'No').click();
    await waitForScreen(v.page, 2);
    expect((await button(v.page).innerText()).trim()).toBe('Send');
    await v.page.locator('.ps-back').click();
    await waitForScreen(v.page, 0);
    await tile(v.page, 'newPatient', 'Yes').click();
    await waitForScreen(v.page, 1);
    await v.page.fill('[name="referral"]', 'Dr. Omar Haddad');
    await button(v.page).click();
    await waitForScreen(v.page, 2);
    await v.page.fill('[name="notes"]', 'I prefer mornings.');
    await button(v.page).click();
    expect(await thanked(v.page)).toBe(THANKS);
    expect((await submissions(survey.id)).map((s) => [s.status, s.answers['newPatient'], s.answers['referral']])).toEqual([['finished', 'Yes', 'Dr. Omar Haddad']]);
  }, 120_000);

  it('regression: a required question on a slide the jump skips blocks the send and pulls the visitor back to it', async () => {
    const survey = await published('survey', 'Bayside Dental referral check', fields(true), { slides });
    const v = await visit(survey.url);
    await tile(v.page, 'newPatient', 'No').click();
    await waitForScreen(v.page, 2);
    await v.page.fill('[name="notes"]', 'Nothing in particular.');
    await button(v.page).click();
    await waitForSends(v, 2);
    const last = v.sent.at(-1)?.reply;
    expect(last?.data?.status, `the final send is taken (it answered ${JSON.stringify(last).slice(0, 300)})`).toBe('saved');
    expect(await thanked(v.page)).toBe(THANKS);
  }, 120_000);
});

describe('a quiz', () => {
  const quizFields = [
    { key: 'floss', label: 'How often do you floss?', type: 'choice', required: true, options: ['Daily', 'Sometimes', 'Never'], scoring: { Daily: 1, Sometimes: 0, Never: 0 } },
    { key: 'visits', label: 'How often do you see a dentist?', type: 'choice', required: true, options: ['Every six months', 'Once a year', 'Rarely'], scoring: { 'Every six months': 1, 'Once a year': 0, Rarely: 0 } },
  ];
  const scoring = { mode: 'points', ranges: [{ from: 0, to: 1, result: 'Time to book a check-up.' }, { from: 2, to: 2, result: 'Your smile routine is on track.' }], categories: [], saveTo: null };

  it("asks one question a screen, its last button the quiz's own words, saves part-way as it goes, and shows the result's message when sent", async () => {
    const quiz = await published('quiz', 'Bayside Dental smile check', quizFields, { scoring, submitText: 'See my result' });
    const v = await visit(quiz.url);
    await waitForScreen(v.page, 0);
    expect((await button(v.page).innerText()).trim()).toBe('Next');
    await tile(v.page, 'floss', 'Daily').click();
    await waitForScreen(v.page, 1);
    expect((await button(v.page).innerText()).trim(), "the quiz's submitText on the last screen").toBe('See my result');
    await tile(v.page, 'visits', 'Every six months').click();
    await button(v.page).click();
    expect(await thanked(v.page), "the result's message").toContain('Your smile routine is on track.');
    await waitForSends(v, 2);
    const partials = v.sent.filter((s) => s.body['partial'] === true);
    expect(partials.length, 'the Next from the first question saves the quiz part-way').toBeGreaterThanOrEqual(1);
    expect(partials.map((s) => [s.reply.data?.status, s.reply.data?.result ?? null]), 'each part-way save is kept as partial, with no result').toEqual(partials.map(() => ['partial', null]));
    const responseId = partials[0]?.reply.data?.responseId;
    expect(typeof responseId, 'the part-way save answers a response').toBe('string');
    const finals = v.sent.filter((s) => s.body['partial'] !== true);
    expect(finals.map((s) => [s.body['responseId'], s.reply.data?.status, s.reply.data?.result?.score]), 'one finished send, continuing that response, scored').toEqual([[responseId, 'saved', 2]]);
    expect((await submissions(quiz.id)).map((s) => s.status), 'exactly one submission, finished').toEqual(['finished']);
  }, 120_000);

  it('screenshots of a form and a quiz at a phone and a desktop width, with no sideways scroll on the phone', async () => {
    const form = await published('form', 'New patient registration', newPatientFields, {}, true);
    const quiz = await published('quiz', 'How healthy is your smile?', quizFields, { scoring, submitText: 'See my result' }, true);
    for (const [name, hosted] of [['form', form], ['quiz', quiz]] as const) {
      for (const width of [390, 1280]) {
        const { page } = await visit(hosted.url, { width });
        await page.waitForTimeout(500);
        const wide = await js<number>(page, 'document.documentElement.scrollWidth - document.documentElement.clientWidth');
        if (width === 390) expect(wide, `the ${name} at 390 px scrolls no wider than the screen`).toBeLessThanOrEqual(0);
        await page.screenshot({ path: `${SHOTS}tester-${name}-${width}.png`, fullPage: width > 390 });
        await page.close();
      }
    }
  }, 180_000);
});

describe('fields shown only when an earlier answer holds', () => {
  it('hides a field until its condition holds and shows it when it does', async () => {
    const form = await published('form', 'Bayside Dental insurance', [
      { key: 'insured', label: 'Do you have dental insurance?', type: 'choice', options: ['Yes', 'No'] },
      { key: 'insurer', label: 'Who is your insurer?', type: 'text', showWhen: { field: 'insured', equals: 'Yes' } },
    ]);
    const { page, sent } = await visit(form.url);
    expect(await field(page, 'insurer').isVisible(), 'hidden before any answer').toBe(false);
    await tile(page, 'insured', 'Yes').click();
    await field(page, 'insurer').waitFor({ state: 'visible', timeout: 3_000 });
    await tile(page, 'insured', 'No').click();
    await field(page, 'insurer').waitFor({ state: 'hidden', timeout: 3_000 });
    await tile(page, 'insured', 'Yes').click();
    await page.fill('[name="insurer"]', 'Harbor Mutual');
    await button(page).click();
    expect(await thanked(page)).toBe(THANKS);
    expect((sent[0]?.body['answers'] as Record<string, unknown>)['insurer']).toBe('Harbor Mutual');
  }, 120_000);

  it('a condition whose value holds quotes and markup stays in its attribute and still shows its field when typed exactly', async () => {
    const value = `He said "hi" ' ><script>window.__pwn='showWhen'</script><img src=x onerror="window.__pwn='showWhen'">`;
    const form = await published('form', 'Bayside Dental referral code', [
      { key: 'code', label: 'Referral code', type: 'text' },
      { key: 'thanks', label: 'Who gave you the code?', type: 'text', showWhen: { field: 'code', equals: value } },
    ]);
    const { page } = await visit(form.url);
    expect(await pwned(page), 'nothing ran').toBeUndefined();
    expect(await page.locator('img').count(), 'no image added').toBe(0);
    expect(await page.locator('script').count(), "only the form's own script").toBe(1);
    expect(JSON.parse((await field(page, 'thanks').getAttribute('data-show-when')) ?? 'null') as unknown, 'the condition reads back whole').toEqual({ field: 'code', equals: value });
    expect(await field(page, 'thanks').isVisible()).toBe(false);
    await page.fill('[name="code"]', value);
    await field(page, 'thanks').waitFor({ state: 'visible', timeout: 3_000 });
  }, 120_000);
});

describe('framed and on its own', () => {
  it("on its own the name is an h1; asked for by a frame (Sec-Fetch-Dest: iframe, as a real frame on the business's page asks), the page is framed, shows no name and sends", async () => {
    const form = await published('form', 'Bayside Dental contact', [{ key: 'email', label: 'Email', type: 'email', required: true }]);
    const own = await (await h.fetch(form.url, { method: 'GET', headers: {} })).text();
    expect(own, 'no framed class on its own').not.toMatch(/<html[^>]*ps-framed/);
    expect(own, 'the name as an h1').toMatch(/<h1 class="ps-title">Bayside Dental contact/);
    const asFrame = await (await h.fetch(form.url, { method: 'GET', headers: { 'sec-fetch-dest': 'iframe' } })).text();
    expect(asFrame, 'framed when a frame asks').toMatch(/<html[^>]*class="ps-framed"/);

    const alone = await visit(form.url);
    const heading = alone.page.locator('h1');
    expect(await heading.isVisible(), 'the name shows on its own').toBe(true);
    expect(await heading.innerText()).toContain('Bayside Dental contact');

    const framing = `<!doctype html><title>Bayside Dental</title><h2>Book a visit</h2><iframe id="f" src="${form.url}" style="width:600px;height:500px;border:0"></iframe>`;
    const outer = await visit(`https://${OWN_SITE}/book`, { framing });
    const frame = outer.page.frameLocator('#f');
    await frame.locator('form[data-form]').waitFor({ state: 'visible', timeout: 10_000 });
    expect(((await frame.locator('html').getAttribute('class')) ?? '').split(' ').includes('ps-framed'), `framed in a real frame (the browser's own Sec-Fetch-Dest; the route saw ${JSON.stringify(documents.filter((d) => d.url.startsWith(form.url)))})`).toBe(true);
    expect(await frame.locator('h1').isVisible(), 'no name in the frame').toBe(false);
    await frame.locator('[name="email"]').fill(`grace.kim.${tag()}@example.com`);
    await frame.locator('button[type=submit]').click();
    await frame.locator('.ps-done[role=status]').waitFor({ state: 'visible', timeout: 10_000 });
    expect((await submissions(form.id)).map((s) => s.status), 'sent from the frame').toEqual(['finished']);
  }, 120_000);

  it('regression: a form asked for with ?site=<site key>, as a site page frames it, answers 500', async () => {
    const form = await published('form', 'Bayside Dental framed contact', [{ key: 'email', label: 'Email', type: 'email', required: true }]);
    const address = `${form.url}${form.url.includes('?') ? '&' : '?'}site=baysidedental01`;
    const answer = await h.fetch(address, { method: 'GET', headers: {} });
    const html = await answer.text();
    expect([answer.status, html.slice(0, 120)], 'the framed form').toEqual([200, expect.stringMatching(/^<!doctype html><html[^>]*class="ps-framed"/)]);
    const sited = await visit(address);
    expect(await sited.page.locator('h1').isVisible(), 'no name with ?site=').toBe(false);
    expect(await sited.page.locator('form[data-form]').isVisible(), 'the form shows').toBe(true);
  }, 120_000);
});

describe("what a form's author or a forged request can put on the page or in a submission", () => {
  it('a name, a label and options holding markup show as text and run nothing; the option is sent as written', async () => {
    const name = `Bayside <img src=x onerror="window.__pwn='name'">`;
    const label = `Your name"><script>window.__pwn='label'</script>`;
    const options = [`<img src=x onerror="window.__pwn='option'">`, `"><b>Cleaning</b>`];
    const form = await published('form', name, [
      { key: 'name', label, type: 'text' },
      { key: 'service', label: 'Service', type: 'choice', options },
      { key: 'extras', label: 'Extras <svg onload="window.__pwn=1">', type: 'checkbox', options: [`</label><script>window.__pwn='box'</script>`] },
    ]);
    const { page, sent } = await visit(form.url);
    await page.waitForTimeout(300);
    expect(await pwned(page), 'nothing ran').toBeUndefined();
    expect(await page.locator('img, svg, b').count(), "no element of the author's markup").toBe(0);
    expect(await page.locator('script').count(), "only the form's own script").toBe(1);
    expect(await page.locator('h1').innerText(), 'the name as text').toContain(`Bayside <img src=x onerror="window.__pwn='name'">`);
    expect(await page.title(), 'the title as text').toContain('Bayside <img');
    expect(await page.locator('label[for="f-name"]').innerText(), 'the label as text').toContain(label);
    expect(await each(page, 'input[name="service"]', 'value'), 'the options as written').toEqual(options);
    await tile(page, 'service', 'onerror').click();
    await button(page).click();
    expect(await thanked(page)).toBe(THANKS);
    expect((sent[0]?.body['answers'] as Record<string, unknown>)['service']).toBe(options[0]);
    expect((await submissions(form.id))[0]?.answers['service'], 'and lands as written').toBe(options[0]);
  }, 120_000);

  it("a form's own CSS cannot close its style and add a script", async () => {
    const payloads = [
      `</style><script>window.__pwn='css'</script>`,
      `.ps-card{color:inherit}/* </style><script>window.__pwn='css'</script> */`,
      `.ps-title::after{content:"</style><script>window.__pwn='css'</script>"}`,
      `.ps-title{color:inherit}</STYLE ><script>window.__pwn='css'</script>`,
      `.ps-title::after{content:"\\3c/style\\3e\\3cscript\\3ewindow.__pwn='css'\\3c/script\\3e"}`,
    ];
    let reachedPage = 0;
    for (const css of payloads) {
      const made = ok<{ id: string }>(await rest(h, SAM).call('sites.forms.create', { name: `Bayside Dental styled ${tag()}`, fields: [{ key: 'email', label: 'Email', type: 'email' }] }), 'a form');
      const saved = await rest(h, SAM).call('sites.forms.update', { id: made.id, css, publish: true });
      if (!saved.ok) {
        expect(code(saved), `refused at save: ${css}`).toBe('invalid_input');
        continue;
      }
      const url = ok<{ url: string }>(await rest(h, SAM).call('sites.forms.embed-code', { id: made.id, mode: 'inline' }), 'its address').url;
      const html = await (await h.fetch(url, { method: 'GET', headers: {} })).text();
      expect(html, `no script of the CSS's in the page: ${css}`).not.toContain(`<script>window.__pwn`);
      const { page } = await visit(url);
      await page.waitForTimeout(200);
      expect(await pwned(page), `nothing ran: ${css}`).toBeUndefined();
      expect(await page.locator('script').count(), `only the form's own script: ${css}`).toBe(1);
      await page.close();
      reachedPage++;
    }
    expect(reachedPage, 'at least one CSS reached the page').toBeGreaterThan(0);
  }, 180_000);

  it('a forged send with a choice not among the options is refused, and answers for unknown keys are dropped', async () => {
    const form = await published('form', 'Bayside Dental booking', [
      { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
      { key: 'day', label: 'Preferred day', type: 'choice', options: ['Monday', 'Tuesday'] },
    ]);
    const visitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    const email = `omar.haddad.${tag()}@example.com`;
    const forged = await visitor.call('sites.forms.submit', { formId: form.id, answers: { email, day: 'Sunday' } });
    expect(code(forged), 'an option the field does not have').toBe('invalid_input');
    expect(JSON.stringify(forged), 'named at the field').toContain('answers.day');
    const unknown = await visitor.call('sites.forms.submit', { formId: form.id, answers: { email, day: 'Monday', isAdmin: true, 'contact.ownerId': '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', note: 'Call me' } });
    ok(unknown, 'answers with unknown keys are taken');
    const saved = await submissions(form.id);
    expect(saved.length, 'one submission: the refused one saved nothing').toBe(1);
    expect(Object.keys(saved[0]?.answers ?? {}).sort(), 'only the fields the form has').toEqual(['day', 'email']);
  }, 120_000);

  it('regression: a forged send ticking a checkbox option the field does not have is saved', async () => {
    const form = await published('form', 'Bayside Dental services', [
      { key: 'email', label: 'Email', type: 'email', required: true },
      { key: 'services', label: 'What would you like help with?', type: 'checkbox', options: ['Cleaning', 'Whitening'] },
    ]);
    const visitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    const forged = await visitor.call('sites.forms.submit', { formId: form.id, answers: { email: `lena.fischer.${tag()}@example.com`, services: ['Cleaning', 'Free implants'] } });
    expect(code(forged), 'an option the field does not have').toBe('invalid_input');
  }, 120_000);
});

it('returns the visitor to their saved survey branch and finishes that response after a Back edit', async () => {
  const survey = await published('survey', 'Print workshop registration', [
    { key: 'email', label: 'Email', type: 'email', required: true, mapTo: 'contact.email', slide: 0 },
    { key: 'name', label: 'Name on your badge', type: 'text', required: true, slide: 2 },
    { key: 'attendance', label: 'How will you attend?', type: 'choice', required: true, options: ['In person', 'Remotely'], slide: 0 },
    { key: 'station', label: 'Which print station?', type: 'text', slide: 1 },
    { key: 'comments', label: 'What would you like to learn?', type: 'text', required: true, slide: 3 },
  ], { slides: [{ id: 'registration', jumpTo: [{ when: { field: 'attendance', equals: 'Remotely' }, slide: 'badge' }] },
    { id: 'station', jumpTo: [] }, { id: 'badge', jumpTo: [] }, { id: 'comments', jumpTo: [] }] });
  const first = await visit(survey.url);
  try {
    const email = 'rory.' + tag() + '@studio.example';
    await first.page.locator('[name=email]').fill(email);
    await tile(first.page, 'attendance', 'Remotely').click();
    await button(first.page).click();
    await waitForScreen(first.page, 2);
    await waitForSends(first, 1);
    await first.page.locator('[name=name]').fill('Rory Mason');
    await button(first.page).click();
    await waitForScreen(first.page, 3);
    await waitForSends(first, 2);
    const draft = (await submissions(survey.id))[0]!;
    expect(draft).toMatchObject({ status: 'partial', answers: { email, name: 'Rory Mason', attendance: 'Remotely' } });
    expect(first.sent.slice(0, 2).map(s => s.body['partial'])).toEqual([true, true]);

    const returning = await first.page.context().newPage();
    await first.page.close();
    await h.clock.advance(24 * 60 * 60_000);
    const other = await visit(survey.url);
    try {
      await waitForScreen(other.page, 0);
      expect(await other.page.locator('[name=email]').inputValue()).toBe('');
      expect(await tile(other.page, 'attendance', 'Remotely').locator('input').isChecked()).toBe(false);
    } finally { await other.page.context().close(); }

    await returning.route(url => url.pathname.endsWith('/sites/forms/open'), route => route.fulfill({ status: 503, body: 'Temporarily unavailable' }), { times: 1 });
    await returning.goto(survey.url);
    const retry = returning.getByRole('button', { name: 'Try again' });
    await retry.waitFor();
    expect(first.sent).toHaveLength(2);
    await retry.click();
    await returning.locator('[name=name]').waitFor({ state: 'visible', timeout: 20_000 });
    expect(await returning.locator('[name=name]').inputValue()).toBe('Rory Mason');
    await returning.locator('.ps-back').click();
    await waitForScreen(returning, 0);
    expect(await returning.locator('[name=email]').inputValue()).toBe(email);
    expect(await tile(returning, 'attendance', 'Remotely').locator('input').isChecked()).toBe(true);
    await button(returning).click();
    await waitForScreen(returning, 2);
    await returning.locator('[name=name]').fill('Rory M.');
    await button(returning).click();
    await waitForScreen(returning, 3);
    await returning.locator('[name=comments]').fill('I would like to learn screen printing.');
    await button(returning).click();
    expect(await thanked(returning)).toBe(THANKS);
    const saved = await submissions(survey.id);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ id: draft.id, status: 'finished', answers: { email, name: 'Rory M.', attendance: 'Remotely', comments: 'I would like to learn screen printing.' } });
    expect(saved[0]!.answers['station']).toBeUndefined();
    expect(first.sent.filter(sent => sent.body['partial'] !== true)).toHaveLength(1);
  } finally { await first.page.context().close(); }
}, 180_000);
