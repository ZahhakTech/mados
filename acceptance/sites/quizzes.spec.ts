// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ada, getContact } from '../_support/steps.ts';
import * as R from '../contracts/records.ts';
import { S, USER, asKim, call, data, done, forbiddenEach, mentions, poll, publishForm, refused, rest, submit, visitor, without } from './helpers.ts';
import { headerAfterPublish } from './form-header.ts';

const BASE = ['sites.forms.update', 'sites.forms.submit', 'contacts.create', 'custom-fields.create', 'custom-fields.list'];

export const uses: BindingFile['uses'] = {
  'sites.quiz.score.ac1': BASE,
  'sites.quiz.score.ac2': BASE,
  'sites.quiz.score.ac3': BASE,
  'sites.quiz.score.ac4': BASE,
  'sites.quiz.score.ac5': BASE,
  'sites.quiz.score.ac6': [...BASE, 'sites.forms.get'],
  'sites.quiz.score.ac7': [...BASE, 'sites.forms.get'],
  'sites.quiz.score.ac8': [...BASE, 'sites.forms.get'],
  'sites.quiz.score.ac9': [...BASE, 'sites.forms.get'],
};

type Result = { result: { score: number | null; category: string | null; message: string; url: string | null } | null };

const QUESTIONS = [1, 2, 3, 4, 5].map((n) => ({ key: `q${n}`, label: `Question ${n}`, type: 'choice' as const, options: ['tight', 'shiny', 'normal'], scoring: { tight: 'dry', shiny: 'oily', normal: 'normal' } }));

async function quizResultField(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) {
  const list = await done(expect, rest(h, 'Acme Admin'), R.CustomFieldList, { kind: 'contact' }, 'listing fields');
  return list.fields.find((f) => f.key === 'quiz-result') ?? done(expect, rest(h, 'Acme Admin'), R.CustomFieldCreate, { kind: 'contact', name: 'Quiz result', type: 'text' }, "adding 'quiz result'");
}

async function skinType(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], saveTo: string | null = null) {
  return publishForm(h, expect, await done(expect, rest(h, USER), S.QuizCreate, {
    name: `Skin type ${Date.now()}`,
    fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }, ...QUESTIONS],
    scoring: { mode: 'category', ranges: [], categories: ['dry', 'oily', 'normal'], saveTo },
  }, "the quiz 'Skin type'"));
}

export default {
  'sites.quiz.score.ac2': async ({ h, expect }) => {
    const quiz = await done(expect, rest(h, USER), S.QuizCreate, {
      name: `Skin check ${Date.now()}`,
      fields: [1, 2].map((n) => ({ key: `q${n}`, label: `Q${n}`, type: 'choice' as const, options: ['a', 'b'], scoring: { a: 5, b: 0 } })),
      scoring: { mode: 'points', ranges: [{ from: 0, to: 3, result: 'Low' }, { from: 7, to: 10, result: 'High' }], categories: [], saveTo: null },
    }, "the draft quiz 'Skin check'");
    const message = refused(expect, await call(rest(h, USER), S.FormUpdate, { id: quiz.id, publish: true }), 'invalid_input', 'publishing it', 'publish');
    mentions(expect, message, ['4', '6'], 'naming the gap from 4 to 6');
  },
  'sites.quiz.score.ac3': async ({ h, expect }) => {
    await asKim(h, without('create'), async (kim) => forbiddenEach(expect, await call(kim, S.QuizCreate, { name: `Quiz ${Date.now()}`, fields: QUESTIONS }), 'building a quiz'));
  },
  'sites.quiz.score.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const quiz = await publishForm(h, expect, await done(expect, rest(h, USER), S.QuizCreate, {
      name: `Skin score ${Date.now()}`,
      fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }, ...[1, 2, 3].map((n) => ({ key: `q${n}`, label: `Q${n}`, type: 'choice' as const, options: ['a', 'b'], scoring: { a: 10, b: 1 } }))],
      scoring: { mode: 'points', ranges: [{ from: 0, to: 15, result: 'Low' }, { from: 16, to: 100, result: 'High' }], categories: [], saveTo: null },
    }, 'a points quiz'));
    const out = data<Result>(await submit(visitor(h), quiz.id, { email: a.email, q1: 'b', q2: 'b', q3: 'b' }, { score: 100 }), 'a crafted request with a score of 100');
    expect.equal(out.result?.score, 3, 'the score is worked out again on our server');
    expect.ok(!/high/i.test(out.result?.message ?? ''), 'and the sent score is ignored');
  },
  'sites.quiz.score.ac5': async ({ h, expect }) => {
    const quiz = await skinType(h, expect);
    const out = data<Result>(await submit(visitor(h), quiz.id, { email: 'bob.tie@example.com', q1: 'tight', q2: 'tight', q3: 'shiny', q4: 'shiny', q5: 'normal' }), 'Bob finishing it with a tie');
    expect.equal(out.result?.category, 'dry', 'he sees the result for dry, listed first');
  },
  'sites.quiz.score.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const fieldKey = (await quizResultField(h, expect)).key;
    const quiz = await skinType(h, expect, `contact.${fieldKey}`);
    const out = data<Result>(await submit(visitor(h), quiz.id, { email: a.email, q1: 'tight', q2: 'tight', q3: 'tight', q4: 'shiny', q5: 'normal' }), 'Ada finishing it');
    expect.equal(out.result?.category, 'dry', 'she sees the result page for dry');
    expect.equal((await getContact(expect, rest(h, 'Owner of Harbor'), a.id)).fields?.[fieldKey], 'dry', "her Contact's 'quiz result' field is set to dry");
  },
  'sites.quiz.score.ac6': async ({ h, expect }) => {
    const quiz = await done(expect, rest(h, USER), S.QuizCreate, {
      name: `Plumbing check ${Date.now()}`,
      fields: [1, 2].map((n) => ({ key: `q${n}`, label: `Question ${n}`, type: 'choice' as const, options: ['a', 'b'], scoring: { a: 3, b: 1 } })),
    }, 'a quiz with points on its answers and no results set');
    expect.equal(quiz.scoring ?? null, null, 'given no results set');
    const live = await publishForm(h, expect, quiz);
    expect.equal(live.status, 'published', 'it is published');
    expect.equal((await done(expect, rest(h, USER), S.FormGet, { id: quiz.id }, 'reading the quiz')).status, 'published', 'and reads as published');
    const out = data<Result>(await submit(visitor(h), quiz.id, { q1: 'a', q2: 'b' }), 'a visitor answering a and b');
    expect.equal([out.result?.score, out.result?.category, out.result?.message], [4, null, 'Your score: 4.'], 'the visitor is told their score, 4');
  },
  'sites.quiz.score.ac7': async ({ h, expect }) => {
    const quiz = await done(expect, rest(h, USER), S.QuizCreate, {
      name: `Unscored check ${Date.now()}`,
      fields: [1, 2].map((n) => ({ key: `q${n}`, label: `Question ${n}`, type: 'choice' as const, options: ['a', 'b'] })),
    }, 'a draft quiz none of whose answers carry points');
    const message = refused(expect, await call(rest(h, USER), S.FormUpdate, { id: quiz.id, publish: true }), 'invalid_input', 'publishing it', 'publish');
    expect.ok(/\banswers that score\b/i.test(message), `it says a quiz needs answers that score: ${message}`);
    expect.ok(/\bgive\b[^.]*\bpoints\b/i.test(message), `and to give the answers of a question points: ${message}`);
    expect.equal((await done(expect, rest(h, USER), S.FormGet, { id: quiz.id }, 'reading the quiz')).status, 'draft', 'it stays a draft');
  },
  'sites.quiz.score.ac8': async ({ h, expect }) => {
    const name = `Boiler check ${Date.now()}`;
    const browser = await h.browser();
    const page = await browser.page({ as: USER, subAccount: 'Acme' });
    await page.goto(browser.path('Acme', 'sites'));
    await page.locator('[data-testid="create-project"]').click({ timeout: 30_000 });
    await page.locator('[data-testid="choice-manual"]').click({ timeout: 15_000 });
    await page.locator('[data-testid="create-project-next"]').click({ timeout: 15_000 });
    await page.locator('[data-testid="create-type-quiz"]').click({ timeout: 15_000 });
    await page.locator('[data-testid="create-project-name"]').fill(name);
    await page.locator('[data-testid="create-project-submit"]').click();
    const builder = page.locator('[data-testid="form-builder"]');
    const opened = await builder.waitFor({ state: 'visible', timeout: 30_000 }).then(() => true, () => false);
    expect.ok(opened, 'creating a quiz from the Sites create dialog opens its builder');
    const id = (await builder.getAttribute('data-form-id')) ?? '';
    await page.locator('[data-testid="add-field"]').click();
    await page.locator('[data-testid="add-field-choice"]').click();
    await page.locator('[data-testid="field-options"]').fill('Every year\nNever');
    const first = page.getByLabel('Points for Every year');
    const offered = await first.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false);
    expect.ok(offered, 'the builder offers points for each option of the question');
    await first.fill('3');
    await page.getByLabel('Points for Never').fill('1');
    await page.locator('[data-testid="form-publish"]').click();
    const live = await page.locator('[data-testid="form-open"]').waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false);
    const read = await done(expect, rest(h, USER), S.FormGet, { id }, 'reading the quiz');
    expect.ok(live && read.status === 'published', `pressing Publish puts it live (the page ${live ? 'shows it live' : 'still shows a draft'}; the quiz reads ${read.status})`);
    expect.equal(read.name, name, 'under the name they typed');
    const question = read.fields.find((f) => f.type === 'choice');
    expect.equal([question?.options, question?.scoring], [['Every year', 'Never'], { 'Every year': 3, Never: 1 }], 'with its question, options and points');
    const out = data<Result>(await submit(visitor(h), id, { [question?.key ?? '']: 'Every year' }), 'a visitor answering Every year');
    expect.equal([out.result?.score, out.result?.message], [3, 'Your score: 3.'], "and a visitor's answer is scored by those points");
  },

  'sites.quiz.score.ac9': async ({ h, expect }) => {
    const browser = await h.browser();
    const page = await browser.page({ as: USER, subAccount: 'Acme' });
    await page.goto(browser.path('Acme', 'sites'));
    await page.locator('[data-testid="create-project"]').click({ timeout: 30_000 });
    await page.locator('[data-testid="choice-manual"]').click({ timeout: 15_000 });
    await page.locator('[data-testid="create-project-next"]').click({ timeout: 15_000 });
    await page.locator('[data-testid="create-type-quiz"]').click({ timeout: 15_000 });
    await page.locator('[data-testid="create-project-name"]').fill(`Radiator check ${Date.now()}`);
    await page.locator('[data-testid="create-project-submit"]').click();
    const builder = page.locator('[data-testid="form-builder"]');
    const opened = await builder.waitFor({ state: 'visible', timeout: 30_000 }).then(() => true, () => false);
    expect.ok(opened, "the quiz's builder opens");
    const id = (await builder.getAttribute('data-form-id')) ?? '';
    await page.locator('[data-testid="add-field"]').click();
    await page.locator('[data-testid="add-field-choice"]').click();
    await page.locator('[data-testid="field-options"]').fill('Every year\nNever');
    await page.getByLabel('Points for Every year').fill('3');
    await page.getByLabel('Points for Never').fill('1');
    await page.locator('[data-testid="fields-save"]').click();
    await poll(async () => ((await done(expect, rest(h, USER), S.FormGet, { id }, 'reading the quiz')).fields.length === 1 ? true : null), 'the question being saved', 20_000);
    await headerAfterPublish(h, expect, page, id, 'quiz');
  },
} satisfies Bindings;
