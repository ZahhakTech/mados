// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { BrowserPage, HarnessBrowser } from '../src/browser.ts';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  browser = await h.browser();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SAM = 'Sam';
const OWN_SITE = 'www.baysidedental.example';
const OTHER_SITE = 'www.harbourpilates.example';
let n = 0;
const tag = () => `${Date.now().toString(36)}${++n}`;
const sam = () => rest(h, SAM);

type Kind = 'form' | 'survey' | 'quiz';
const CREATE: Record<Kind, string> = { form: 'sites.forms.create', survey: 'sites.surveys.create', quiz: 'sites.quizzes.create' };
interface Hosted { id: string; url: string; previewUrl: string }

async function published(kind: Kind, name: string, fields: readonly Record<string, unknown>[], extra: Record<string, unknown> = {}): Promise<Hosted> {
  const made = ok<{ id: string }>(await sam().call(CREATE[kind], { name: `${name} ${tag()}`, fields, ...extra }), `building the ${kind} '${name}'`);
  ok(await sam().call('sites.forms.update', { id: made.id, publish: true }), `publishing the ${kind} '${name}'`);
  const embed = ok<{ url: string }>(await sam().call('sites.forms.embed-code', { id: made.id, mode: 'inline' }), "the hosted form's address");
  const read = ok<{ previewUrl: string }>(await sam().call('sites.forms.get', { id: made.id }), 'reading the form');
  return { id: made.id, url: embed.url, previewUrl: read.previewUrl };
}

interface Result { score?: number | null; category?: string | null; message?: string; max?: number | null; title?: string | null; colour?: string | null; button?: { text: string; url: string } | null }
interface Sent { body: Record<string, unknown>; reply: { data?: { status?: string; responseId?: string | null; result?: Result | null }; error?: unknown } }
interface Visit { page: BrowserPage; sent: Sent[] }

async function visit(url: string, options: { pages?: Record<string, string>; wait?: string } = {}): Promise<Visit> {
  const page = await browser.page({});
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent: Sent[] = [];
  const address = `81.2.69.${(n % 200) + 10}`;
  ++n;
  await page.context().route(/^https:\/\//, async (route) => {
    const request = route.request();
    const target = new URL(request.url());
    const own = options.pages?.[target.host];
    if (own !== undefined) {
      await route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: own });
      return;
    }
    const headers = new Headers(await request.allHeaders());
    if (request.resourceType() === 'document' && request.frame().parentFrame() !== null) headers.set('sec-fetch-dest', 'iframe');
    headers.set('host', target.host);
    headers.set('x-forwarded-for', address);
    headers.set('cf-ipcountry', 'GB');
    const body = request.postDataBuffer();
    try {
      const answer = await h.api.fetch(new Request(target.href, { method: request.method(), headers, ...(body === null ? {} : { body }) }));
      const bytes = Buffer.from(await answer.arrayBuffer());
      if (request.method() === 'POST' && target.pathname.endsWith('/sites/forms/submit')) sent.push({ body: JSON.parse(request.postData() ?? '{}') as Record<string, unknown>, reply: JSON.parse(bytes.toString('utf8') || '{}') as Sent['reply'] });
      await route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: bytes });
    } catch (error) {
      if (!/disposed|has been closed|Target closed/i.test(String(error))) throw error;
    }
  });
  await page.goto(url);
  await page.waitForSelector(options.wait ?? 'main.ps-page');
  return { page, sent };
}

function js<T>(page: BrowserPage, expression: string): Promise<T> {
  return page.evaluate<T>(expression);
}
const tile = (page: BrowserPage, key: string, option: string) => page.locator(`.ps-field[data-key="${key}"] .ps-option`, { hasText: option });
const button = (page: BrowserPage) => page.locator('button[type=submit]');
async function until(check: () => Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
async function sends(v: Visit, count: number): Promise<void> {
  await until(() => Promise.resolve(v.sent.length >= count), 10_000);
  expect(v.sent.length, `${count} sends answered`).toBeGreaterThanOrEqual(count);
}
async function screenShown(page: BrowserPage, index: number): Promise<void> {
  const at = () => js<number>(page, `[...document.querySelectorAll('form .ps-screen')].findIndex((s) => !s.hidden)`);
  await until(async () => (await at()) === index, 5_000);
  expect(await at(), `screen ${index} shown`).toBe(index);
}
async function donePanel(page: BrowserPage): Promise<{ score: string | null; of: string | null; tier: string | null; heading: string | null; words: string; button: { text: string; href: string } | null; tierColour: string }> {
  await page.locator('.ps-done[role=status]').waitFor({ state: 'visible', timeout: 10_000 });
  return js(page, `(() => {
    const d = document.querySelector('.ps-done');
    const a = d.querySelector('a.ps-result-button');
    return {
      score: d.querySelector('.ps-score strong')?.textContent ?? null,
      of: d.querySelector('.ps-score span')?.textContent ?? null,
      tier: d.querySelector('h2.ps-tier')?.textContent ?? null,
      heading: d.querySelector('h2')?.textContent ?? null,
      words: d.querySelector('p')?.textContent ?? '',
      button: a ? { text: a.textContent, href: a.href } : null,
      tierColour: d.style.getPropertyValue('--ps-tier'),
    };
  })()`);
}

function refusedAt(outcome: Awaited<ReturnType<ReturnType<typeof sam>['call']>>): string[] | null {
  if (outcome.ok) return null;
  return (outcome.error.fields ?? []).map((f) => String(f.path));
}

const smileFields = [
  { key: 'brush', label: 'How often do you brush?', type: 'choice', required: true, options: ['Twice a day', 'Once a day', 'Rarely'], scoring: { 'Twice a day': 5, 'Once a day': 2, Rarely: 0 } },
  { key: 'habits', label: 'Which of these do you do?', type: 'checkbox', options: ['Floss daily', 'Use mouthwash', 'Drink fizzy drinks'], scoring: { 'Floss daily': 3, 'Use mouthwash': 2, 'Drink fizzy drinks': -1 } },
];
const MAX = 10;
const BOOK = 'https://www.baysidedental.example/book';
const tiers = [
  { from: 0, to: 4, result: 'Your teeth need some care: book a cleaning soon.', title: 'Needs care', colour: '#dc2626', button: { text: 'Book a cleaning', url: '/book' } },
  { from: 5, to: 7, result: 'A good routine with room to grow.', title: 'Getting there', colour: '#d97706' },
  { from: 8, to: 10, result: 'Keep it up: see us every six months.', title: 'Healthy smile', colour: '#16a34a', button: { text: 'Book a check-up', url: BOOK } },
];
const points = (ranges: readonly object[]) => ({ mode: 'points', ranges, categories: [], saveTo: null });

describe('quiz result tiers', () => {
  it('sites.forms.update saves tiers with a title, a colour and a button, and refuses a bad colour or a javascript: or http: link at its path', async () => {
    const made = ok<{ id: string }>(await sam().call('sites.quizzes.create', { name: `Bayside Dental smile check ${tag()}`, fields: smileFields }), 'the quiz');
    ok(await sam().call('sites.forms.update', { id: made.id, scoring: points(tiers) }), 'saving the tiers');
    const read = ok<{ scoring: { ranges: unknown[] } }>(await sam().call('sites.forms.get', { id: made.id }), 'reading the quiz');
    expect(read.scoring.ranges, 'the tiers as saved').toEqual(tiers);
    const bad = (range: Record<string, unknown>) => sam().call('sites.forms.update', { id: made.id, scoring: points([tiers[0] ?? {}, { ...tiers[2], ...range }]) });
    expect(refusedAt(await bad({ colour: 'green' })), 'a colour that is not #rrggbb').toEqual(['scoring.ranges.1.colour']);
    expect(refusedAt(await bad({ colour: '#16a34' })), 'a five-digit colour').toEqual(['scoring.ranges.1.colour']);
    expect(refusedAt(await bad({ button: { text: 'Book', url: 'javascript:alert(document.cookie)' } })), 'a javascript: link').toEqual(['scoring.ranges.1.button.url']);
    expect(refusedAt(await bad({ button: { text: 'Book', url: 'http://www.baysidedental.example/book' } })), 'an http: link').toEqual(['scoring.ranges.1.button.url']);
    expect(ok<{ scoring: { ranges: unknown[] } }>(await sam().call('sites.forms.get', { id: made.id }), 'reading again').scoring.ranges, 'the saved tiers are untouched').toEqual(tiers);
  }, 120_000);

  it("a visitor finishing the published quiz sees their score of the most it could be, the tier's title, colour, words and its https button; submit answers max, title, colour, button", async () => {
    const quiz = await published('quiz', 'Bayside Dental smile check', smileFields, { scoring: points(tiers), submitText: 'See my result' });
    const v = await visit(quiz.url);
    await tile(v.page, 'brush', 'Twice a day').click();
    await screenShown(v.page, 1);
    await tile(v.page, 'habits', 'Floss daily').click();
    await tile(v.page, 'habits', 'Use mouthwash').click();
    await button(v.page).click();
    const shown = await donePanel(v.page);
    expect(shown, 'the result page').toEqual({ score: '10', of: `of ${MAX}`, tier: 'Healthy smile', heading: 'Healthy smile', words: 'Keep it up: see us every six months.', button: { text: 'Book a check-up', href: BOOK }, tierColour: '#16a34a' });
    const last = v.sent.at(-1)?.reply.data;
    expect(last?.result && { score: last.result.score, max: last.result.max, title: last.result.title, colour: last.result.colour, button: last.result.button }, "sites.forms.submit's result").toEqual({ score: 10, max: MAX, title: 'Healthy smile', colour: '#16a34a', button: { text: 'Book a check-up', url: BOOK } });
    await v.page.close();
  }, 120_000);

  it("a tier's /path button shows only when the quiz is framed on a site page, leading to that path of the site", async () => {
    const quiz = await published('quiz', 'Bayside Dental gum check', smileFields, { scoring: points(tiers) });
    const alone = await visit(quiz.url);
    await tile(alone.page, 'brush', 'Once a day').click();
    await screenShown(alone.page, 1);
    await button(alone.page).click();
    const own = await donePanel(alone.page);
    expect([own.score, own.of, own.tier, own.button], 'opened on its own: the low tier with no button').toEqual(['2', `of ${MAX}`, 'Needs care', null]);
    await alone.page.close();
    const framing = `<!doctype html><title>Bayside Dental</title><h1>How healthy are your gums?</h1><iframe id="f" src="${quiz.url}" style="width:700px;height:700px;border:0"></iframe>`;
    const outer = await visit(`https://${OWN_SITE}/gum-check`, { pages: { [OWN_SITE]: framing }, wait: 'iframe' });
    const frame = outer.page.frameLocator('#f');
    await frame.locator('form[data-form]').waitFor({ state: 'visible', timeout: 10_000 });
    await frame.locator('.ps-field[data-key="brush"] .ps-option', { hasText: 'Once a day' }).click();
    await frame.locator('.ps-field[data-key="habits"] .ps-option', { hasText: 'Drink fizzy drinks' }).waitFor({ state: 'visible', timeout: 5_000 });
    await frame.locator('button[type=submit]').click();
    const link = frame.locator('.ps-done a.ps-result-button');
    await link.waitFor({ state: 'visible', timeout: 10_000 });
    expect([(await link.innerText()).trim(), await link.evaluate((a) => (a as unknown as { href: string }).href), await link.getAttribute('target')], 'framed: the button leads to the site page').toEqual(['Book a cleaning', `https://${OWN_SITE}/book`, '_top']);
    await outer.page.close();
  }, 120_000);

  it('a quiz with no ranges says "Your score: N." with no tier, and a category quiz names its category', async () => {
    const plain = await published('quiz', 'Bayside Dental quick check', smileFields);
    const v = await visit(plain.url);
    await tile(v.page, 'brush', 'Once a day').click();
    await screenShown(v.page, 1);
    await tile(v.page, 'habits', 'Floss daily').click();
    await button(v.page).click();
    const shown = await donePanel(v.page);
    expect([shown.words, shown.tier, shown.button], 'no ranges: its score in words, no tier').toEqual(['Your score: 5.', null, null]);
    await v.page.close();

    const kinds = [
      { key: 'class', label: 'Which class suits you?', type: 'choice', required: true, options: ['Slow and steady', 'Fast and strong'], scoring: { 'Slow and steady': 'Mat Pilates', 'Fast and strong': 'Reformer' } },
      { key: 'goal', label: 'What is your goal?', type: 'choice', required: true, options: ['Flexibility', 'Strength'], scoring: { Flexibility: 'Mat Pilates', Strength: 'Reformer' } },
    ];
    const category = await published('quiz', 'Harbour Pilates class finder', kinds, { scoring: { mode: 'category', ranges: [], categories: ['Mat Pilates', 'Reformer'], saveTo: null } });
    const c = await visit(category.url);
    await tile(c.page, 'class', 'Fast and strong').click();
    await screenShown(c.page, 1);
    await tile(c.page, 'goal', 'Strength').click();
    await button(c.page).click();
    const named = await donePanel(c.page);
    expect([named.heading, named.score, named.tier], 'the category, with no score ring and no tier').toEqual(['Reformer', null, null]);
    expect(c.sent.at(-1)?.reply.data?.result?.category, "submit's category").toBe('Reformer');
    await c.page.close();
  }, 120_000);
});

const longQuiz = [
  { key: 'brush', label: 'How often do you brush?', type: 'choice', required: true, options: ['Twice a day', 'Once a day', 'Rarely'], scoring: { 'Twice a day': 2, 'Once a day': 1, Rarely: 0 } },
  { key: 'floss', label: 'How often do you floss?', type: 'choice', required: true, options: ['Daily', 'Weekly', 'Never'], scoring: { Daily: 2, Weekly: 1, Never: 0 } },
  { key: 'worry', label: 'Anything worrying you about your teeth?', type: 'text' },
  { key: 'visits', label: 'When did you last see a dentist?', type: 'choice', required: true, options: ['This year', 'Last year', 'Longer ago'], scoring: { 'This year': 2, 'Last year': 1, 'Longer ago': 0 } },
];

const warnsBeforeLeaving = (page: BrowserPage) => js<boolean>(page, `(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })()`);

describe('a quiz saves as the visitor goes', () => {
  it('each Next saves part-way with no result, and the last send finishes the same response with one scored submission', async () => {
    const quiz = await published('quiz', 'Bayside Dental smile check', longQuiz, { scoring: points([{ from: 0, to: 6, result: 'Thanks for checking in.', title: 'Your smile', colour: '#2563eb' }]) });
    const v = await visit(quiz.url);
    await tile(v.page, 'brush', 'Twice a day').click();
    await screenShown(v.page, 1);
    await tile(v.page, 'floss', 'Weekly').click();
    await screenShown(v.page, 2);
    await v.page.fill('[name="worry"]', 'A tooth is sensitive to cold.');
    await button(v.page).click();
    await screenShown(v.page, 3);
    await tile(v.page, 'visits', 'Last year').click();
    await button(v.page).click();
    await donePanel(v.page);
    await sends(v, 4);
    const partials = v.sent.filter((s) => s.body['partial'] === true);
    expect(partials.length, 'a part-way save on each Next').toBe(3);
    expect(partials.map((s) => [s.reply.data?.status, s.reply.data?.result ?? null]), 'part-way saves carry no result').toEqual([['partial', null], ['partial', null], ['partial', null]]);
    const responseId = partials[0]?.reply.data?.responseId;
    expect(typeof responseId).toBe('string');
    expect(v.sent.slice(1).map((s) => s.body['responseId']), 'every later send continues the response').toEqual([responseId, responseId, responseId]);
    const last = v.sent.at(-1);
    expect([last?.body['partial'], last?.reply.data?.status, last?.reply.data?.result?.score, last?.reply.data?.result?.max], 'the last send is finished and scored').toEqual([undefined, 'saved', 4, 6]);
    const list = ok<{ submissions: { status: string; answers: Record<string, unknown> }[] }>(await sam().call('sites.submissions.list', { formId: quiz.id, limit: 50 }), 'the submissions').submissions;
    expect(list.map((s) => [s.status, s.answers['worry']]), 'one finished submission with every answer').toEqual([['finished', 'A tooth is sensitive to cold.']]);
    await v.page.close();
  }, 120_000);

  it('a partial save sent straight to sites.forms.submit is never scored: it answers no result', async () => {
    const quiz = await published('quiz', 'Bayside Dental floss check', longQuiz);
    const out = await h.visitor({ address: '81.2.69.240', country: 'GB', subAccount: 'Acme' }).driver.call('sites.forms.submit', { formId: quiz.id, answers: { brush: 'Twice a day', floss: 'Daily', visits: 'This year' }, partial: true });
    const data = ok<{ status: string; result: unknown; submissionId: unknown }>(out, 'the part-way save');
    expect([data.status, data.result, data.submissionId], 'kept as partial, unscored').toEqual(['partial', null, null]);
  }, 60_000);

  it('a survey or quiz with answers given but not sent asks before the page unloads, and not once sent; a page not yet touched never asks', async () => {
    const survey = await published('survey', 'Harbour Pilates new member survey', [
      { key: 'name', label: 'Your name', type: 'text', required: true },
      { key: 'level', label: 'Your Pilates experience', type: 'choice', required: true, options: ['New to it', 'Some classes', 'Regular'] },
    ]);
    const s = await visit(survey.url);
    expect(await warnsBeforeLeaving(s.page), 'nothing typed yet: no warning').toBe(false);
    await s.page.fill('[name="name"]', 'Maya Patel');
    expect(await warnsBeforeLeaving(s.page), 'a name typed, not sent: the survey asks').toBe(true);
    let asked = '';
    s.page.on('dialog', (d) => {
      asked = d.type();
      void d.dismiss();
    });
    await s.page.close({ runBeforeUnload: true });
    expect(await until(() => Promise.resolve(asked !== ''), 3_000), 'closing the tab shows the leave-page dialog').toBe(true);
    expect(asked).toBe('beforeunload');

    const s2 = await visit(survey.url);
    await s2.page.fill('[name="name"]', 'Maya Patel');
    await button(s2.page).click();
    await screenShown(s2.page, 1);
    await tile(s2.page, 'level', 'Some classes').click();
    await button(s2.page).click();
    await donePanel(s2.page);
    expect(await warnsBeforeLeaving(s2.page), 'once sent: no warning').toBe(false);
    await s2.page.close();

    const quiz = await published('quiz', 'Bayside Dental smile check', longQuiz);
    const q = await visit(quiz.url);
    await tile(q.page, 'brush', 'Once a day').click();
    await screenShown(q.page, 1);
    expect(await warnsBeforeLeaving(q.page), 'a quiz part answered: it asks').toBe(true);
    await q.page.close();
  }, 120_000);
});

interface Starter { id: string; name: string; description: string; design: { tokens?: Record<string, string> } & Record<string, unknown>; css: string; siteTokens: Record<string, string> }

describe('starting designs', () => {
  it('sites.form-designs.list answers six designs, each with a form design, its CSS and Site tokens, and no picture', async () => {
    const list = ok<{ designs: Starter[] }>(await sam().call('sites.form-designs.list', {}), 'listing the starting designs').designs;
    expect(list.map((d) => d.id), 'six designs').toHaveLength(6);
    expect(new Set(list.map((d) => d.id)).size, 'each its own id').toBe(6);
    for (const d of list) {
      expect(Object.keys(d).sort(), `${d.id}'s parts`).toEqual(['css', 'description', 'design', 'id', 'name', 'siteTokens']);
      expect(d.name.length > 0 && d.description.length > 0, `${d.id} has a name and a line`).toBe(true);
      const text = JSON.stringify(d);
      expect(text, `${d.id} names no picture`).not.toMatch(/https?:|url\(|\.(png|jpe?g|webp|gif|svg)\b|data:image/i);
      for (const k of ['colour.primary', 'colour.background', 'colour.text']) expect(d.siteTokens[k], `${d.id}'s Site ${k}`).toMatch(/^#[0-9a-f]{6}$/i);
    }
  }, 60_000);

  it("each design saves on a form through sites.forms.update and shows on the published form; each one's Site tokens save through sites.styles.update and show on the published site", async () => {
    const list = ok<{ designs: Starter[] }>(await sam().call('sites.form-designs.list', {}), 'listing the starting designs').designs;
    const form = ok<{ id: string }>(await sam().call('sites.forms.create', { name: `Harbour Pilates trial class ${tag()}`, fields: [{ key: 'email', label: 'Email', type: 'email', required: true }] }), 'the form');
    const refused: string[] = [];
    for (const d of list) {
      const out = await sam().call('sites.forms.update', { id: form.id, design: d.design, css: d.css });
      if (!out.ok) refused.push(`${d.id}: ${JSON.stringify(out.error).slice(0, 200)}`);
    }
    expect(refused, 'every starting design is taken by sites.forms.update').toEqual([]);
    const gold = list.find((d) => d.id === 'midnight-gold');
    if (!gold) throw new Error('no Midnight gold design');
    ok(await sam().call('sites.forms.update', { id: form.id, design: gold.design, css: gold.css, publish: true }), 'publishing with Midnight gold');
    const url = ok<{ url: string }>(await sam().call('sites.forms.embed-code', { id: form.id, mode: 'inline' }), 'the address').url;
    const v = await visit(url);
    const look = await js<{ card: string; text: string; css: boolean }>(v.page, `(() => { const c = getComputedStyle(document.querySelector('.ps-card')); return { card: c.backgroundColor, text: getComputedStyle(document.querySelector('.ps-label') || document.body).color, css: [...document.querySelectorAll('style')].some((s) => s.textContent.includes('rgba(212,162,76,.35)')) }; })()`);
    expect(look, "the published form wears Midnight gold's card, words and CSS").toEqual({ card: 'rgb(17, 24, 39)', text: 'rgb(245, 241, 232)', css: true });
    await v.page.close();

    const site = ok<{ id: string; version: number; pages: { id: string }[] }>(await sam().call('sites.projects.create', { type: 'website', name: `Harbour Pilates ${tag()}` }), 'the site');
    const home = site.pages[0];
    if (!home) throw new Error('the site has no page');
    let version = ok<{ project: { version: number } }>(await sam().call('sites.pages.update', { projectId: site.id, pageId: home.id, document: { format: 1, kind: 'web', body: [{ type: 'section', props: {}, children: [{ type: 'heading', props: { text: 'Pilates by the harbour' } }, { type: 'text', props: { text: 'Small classes, every morning.' } }] }] } }), 'the home page').project.version;
    const siteRefused: string[] = [];
    for (const d of list) {
      const out = await sam().call('sites.styles.update', { projectId: site.id, expectedVersion: version, tokens: d.siteTokens });
      if (!out.ok) siteRefused.push(`${d.id}: ${JSON.stringify(out.error).slice(0, 200)}`);
      else version = (out.data as { version: number }).version;
    }
    expect(siteRefused, "every starting design's Site tokens are taken by sites.styles.update").toEqual([]);
    const mint = list.find((d) => d.id === 'mint-calm');
    if (!mint) throw new Error('no Mint calm design');
    ok(await sam().call('sites.styles.update', { projectId: site.id, expectedVersion: version, tokens: mint.siteTokens }), 'Mint calm on the site');
    const live = ok<{ projects: { live: { url: string } | null }[] }>(await sam().call('sites.projects.publish', { id: site.id }), 'publishing the site').projects[0]?.live;
    if (!live) throw new Error('the site has no live address');
    const p = await visit(live.url, { wait: 'body' });
    await p.page.getByText('Pilates by the harbour').waitFor({ state: 'visible', timeout: 15_000 });
    const shown = await js<{ background: string; primary: string }>(p.page, `(() => ({ background: getComputedStyle(document.body).backgroundColor, primary: getComputedStyle(document.documentElement).getPropertyValue('--colour-primary').trim() }))()`);
    expect(shown, "the published site wears Mint calm's background and main colour").toEqual({ background: 'rgb(251, 253, 251)', primary: '#0e7c66' });
    await p.page.close();
  }, 240_000);
});

const pickFields = [
  { key: 'name', label: 'Your name', type: 'text', required: true },
  { key: 'class', label: 'Which class would you like?', type: 'choice', options: ['Mat', 'Reformer'] },
];

const framingPage = (src: string, sibling?: string) =>
  `<!doctype html><title>Harbour Pilates</title><script>window.heard=[];addEventListener('message',function(e){window.heard.push(e.data)})</script><iframe id="f" src="${src}" style="width:700px;height:700px;border:0"></iframe>${sibling ? `<iframe id="s" src="${sibling}" style="width:10px;height:10px;border:0"></iframe>` : ''}`;
const heard = (page: BrowserPage) => js<{ type?: string }[]>(page, 'window.heard.filter((m) => m && typeof m.type === "string" && m.type.startsWith("ps-pick"))');

describe('pick mode on the draft preview', () => {
  it('posts ps-picked with only the key and words, and only while its parent asked for pick mode', async () => {
    const form = await published('form', 'Harbour Pilates trial class', pickFields);
    const v = await visit(`https://${OWN_SITE}/builder`, { pages: { [OWN_SITE]: framingPage(form.previewUrl) }, wait: 'iframe' });
    const frame = v.page.frameLocator('#f');
    const question = frame.locator('.ps-field[data-key="class"] .ps-label');
    await question.waitFor({ state: 'visible', timeout: 10_000 });
    await question.click();
    await v.page.waitForTimeout(400);
    expect(await heard(v.page), 'no pick before the parent asks').toEqual([]);
    await js(v.page, `document.getElementById('f').contentWindow.postMessage({ type: 'ps-pick-mode', on: true }, '*')`);
    expect(await until(async () => ((await frame.locator('html').getAttribute('class')) ?? '').includes('ps-picking'), 3_000), 'the parent switches pick mode on').toBe(true);
    await question.click();
    expect(await until(async () => (await heard(v.page)).length > 0, 3_000), 'a click posts the pick').toBe(true);
    expect(await heard(v.page), 'the pick: its type, key and words alone').toEqual([{ type: 'ps-picked', key: 'class', label: 'Which class would you like?' }]);
    await js(v.page, `document.getElementById('f').contentWindow.postMessage({ type: 'ps-pick-mode', on: false }, '*')`);
    await until(async () => !((await frame.locator('html').getAttribute('class')) ?? '').includes('ps-picking'), 3_000);
    await frame.locator('.ps-title, .ps-field[data-key="name"] .ps-label').first().click();
    await v.page.waitForTimeout(400);
    expect((await heard(v.page)).length, 'pick mode off: no further pick').toBe(1);
    await v.page.close();
  }, 120_000);

  it('a page that is not its parent (a sibling frame of another site) cannot switch pick mode on', async () => {
    const form = await published('form', 'Harbour Pilates waiting list', pickFields);
    const sibling = `<!doctype html><script>setTimeout(function(){try{parent.frames[0].postMessage({type:'ps-pick-mode',on:true},'*')}catch(e){}},1500);setInterval(function(){try{parent.frames[0].postMessage({type:'ps-pick-mode',on:true},'*')}catch(e){}},500)</script>`;
    const v = await visit(`https://${OWN_SITE}/builder`, { pages: { [OWN_SITE]: framingPage(form.previewUrl, `https://${OTHER_SITE}/`), [OTHER_SITE]: sibling }, wait: 'iframe' });
    const frame = v.page.frameLocator('#f');
    const question = frame.locator('.ps-field[data-key="class"] .ps-label');
    await question.waitFor({ state: 'visible', timeout: 10_000 });
    await v.page.waitForTimeout(2_500);
    expect(((await frame.locator('html').getAttribute('class')) ?? '').includes('ps-picking'), "the sibling's message switches nothing on").toBe(false);
    await question.click();
    await v.page.waitForTimeout(400);
    expect(await heard(v.page), 'no pick posted').toEqual([]);
    await v.page.close();
  }, 120_000);

  it('the live form, framed on a site page, never answers pick mode: no outline, no pick, and its choices still work', async () => {
    const form = await published('form', 'Harbour Pilates class booking', pickFields);
    const v = await visit(`https://${OWN_SITE}/book`, { pages: { [OWN_SITE]: framingPage(form.url) }, wait: 'iframe' });
    const frame = v.page.frameLocator('#f');
    await frame.locator('form[data-form]').waitFor({ state: 'visible', timeout: 10_000 });
    await js(v.page, `document.getElementById('f').contentWindow.postMessage({ type: 'ps-pick-mode', on: true }, '*')`);
    await v.page.waitForTimeout(500);
    expect(((await frame.locator('html').getAttribute('class')) ?? '').includes('ps-picking'), 'no pick outline on the live form').toBe(false);
    await frame.locator('.ps-field[data-key="class"] .ps-option', { hasText: 'Reformer' }).click();
    await v.page.waitForTimeout(400);
    expect(await heard(v.page), 'no pick posted').toEqual([]);
    expect(await frame.locator('.ps-field[data-key="class"] input[value="Reformer"]').isChecked(), 'the click still picks the choice').toBe(true);
    await v.page.close();
  }, 120_000);
});

describe('the Cookie settings link on a published page', () => {
  it("is a quiet line in the page's own text colour, not the browser's blue underline, even under the site's own link styles, and still opens the banner", async () => {
    const site = ok<{ id: string; version: number; pages: { id: string }[] }>(await sam().call('sites.projects.create', { type: 'website', name: `Bayside Dental ${tag()}` }), 'the site');
    const home = site.pages[0];
    if (!home) throw new Error('the site has no page');
    const saved = ok<{ project: { version: number } }>(await sam().call('sites.pages.update', { projectId: site.id, pageId: home.id, document: { format: 1, kind: 'web', body: [{ type: 'section', props: {}, children: [{ type: 'heading', props: { text: 'Gentle dentistry in Bayside' } }] }] } }), 'the home page');
    ok(await sam().call('sites.styles.update', { projectId: site.id, expectedVersion: saved.project.version, tokens: { 'colour.text': '#13312a', 'colour.background': '#fbfdfb' }, css: 'a{color:#0000ee;text-decoration:underline}' }), "the site's styles");
    const live = ok<{ projects: { live: { url: string } | null }[] }>(await sam().call('sites.projects.publish', { id: site.id }), 'publishing the site').projects[0]?.live;
    if (!live) throw new Error('the site has no live address');
    const v = await visit(live.url, { wait: 'body' });
    const link = v.page.locator('a.ps-consent-link');
    await link.waitFor({ state: 'visible', timeout: 15_000 });
    const banner = v.page.locator('.ps-consent[role=dialog]');
    await banner.waitFor({ state: 'visible', timeout: 15_000 });
    await banner.getByRole('button', { name: 'Reject all' }).click();
    await banner.waitFor({ state: 'detached', timeout: 10_000 });
    const look = await link.evaluate((a) => {
      const el = a as unknown as { parentElement: unknown };
      const w = globalThis as unknown as { getComputedStyle: (e: unknown) => { color: string; textDecorationLine: string } };
      const own = w.getComputedStyle(a);
      return { decoration: own.textDecorationLine, colour: own.color, around: w.getComputedStyle(el.parentElement).color };
    });
    expect(look.decoration, 'no underline').toBe('none');
    expect(look.colour, 'not the link blue').not.toBe('rgb(0, 0, 238)');
    expect(look.colour, "the colour of the words around it").toBe(look.around);
    await link.click();
    expect(await until(async () => (await banner.count()) === 1 && (await banner.isVisible()), 5_000), 'Cookie settings opens the banner again').toBe(true);
    await v.page.close();
  }, 180_000);
});
