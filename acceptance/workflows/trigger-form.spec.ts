// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { freshPhone } from '../_support/messaging.ts';
import * as S from '../contracts/sites.ts';
import { form, publishForm, submissions, submit, visitor } from '../_support/sites.ts';
import { done, poll, rest } from '../_support/steps.ts';
import { W, enrolled, key, notEnrolled, trigger } from '../_support/workflows.ts';
import { SMS_TOOLS, smsFrom } from './helpers-build.ts';
import { listening, publishRefusedAfter, viewOnlyAddsTrigger } from './helpers-triggers.ts';

const FORM_TOOLS = ['sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'sites.submissions.list'];
const LISTEN_TOOLS = ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get'];

async function contactUs(h: Harness, expect: Expect) {
  const made = await form(h, expect, 'Contact us', [
    { key: 'name', label: 'Name', type: 'text', mapTo: 'contact.firstName' },
    { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
    { key: 'phone', label: 'Phone', type: 'phone', mapTo: 'contact.phone' },
    { key: 'topic', label: 'Topic', type: 'choice', options: ['pricing', 'support'] },
    { key: 'terms', label: 'I accept the terms', type: 'checkbox' },
  ]);
  return publishForm(h, expect, made);
}

let people = 0;

async function answers(h: Harness, expect: Expect, formId: string, name: string, extra: Record<string, unknown>): Promise<{ contactId: string; phone: string; email: string }> {
  const email = `${name.toLowerCase()}.form.${Date.now().toString(36)}${++people}@example.com`;
  const phone = freshPhone();
  expect.done(await submit(visitor(h), formId, { name, email, phone, ...extra }), `${name} submitting 'Contact us'`);
  const found = await poll(async () => (await submissions(h, expect, formId)).submissions.find((s) => JSON.stringify(s).includes(email)) ?? null, `${name}'s submission`);
  const contactId = (found as { contactId?: string | null }).contactId ?? '';
  expect.ok(contactId !== '', `the submission made a Contact for ${name} (${JSON.stringify(found).slice(0, 200)})`);
  return { contactId, phone, email };
}

async function answersAs(h: Harness, expect: Expect, formId: string, name: string, answers: Record<string, unknown>): Promise<string> {
  const email = `${name.toLowerCase()}.answers.${Date.now().toString(36)}${++people}@example.com`;
  expect.done(await submit(visitor(h), formId, { email, ...answers }), `${name} answering`);
  const found = await poll(async () => (await submissions(h, expect, formId)).submissions.find((s) => JSON.stringify(s).includes(email)) ?? null, `${name}'s answers`);
  const contactId = (found as { contactId?: string | null }).contactId ?? '';
  expect.ok(contactId !== '', `the answers made a Contact for ${name} (${JSON.stringify(found).slice(0, 200)})`);
  return contactId;
}

export const uses: BindingFile['uses'] = {
  'workflows.trigger.form.ac1': ['workflows.create', 'workflows.publish', 'workflows.enrollments.list', ...FORM_TOOLS, ...SMS_TOOLS],
  'workflows.trigger.form.ac2': ['workflows.create', 'workflows.get'],
  'workflows.trigger.form.ac3': ['workflows.create', 'workflows.publish', 'workflows.get', ...FORM_TOOLS],
  'workflows.trigger.form.ac6': ['workflows.create', 'workflows.publish', 'workflows.enrollments.list', ...FORM_TOOLS],
  'workflows.trigger.form.ac4': [...LISTEN_TOOLS, ...FORM_TOOLS, 'sites.surveys.create', 'contacts.create'],
  'workflows.trigger.form.ac5': [...LISTEN_TOOLS, ...FORM_TOOLS, 'sites.quizzes.create', 'contacts.create'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.trigger.form.ac1': async ({ h, expect }) => {
    const f = await contactUs(h, expect);
    const before = h.fakes.sms.sent.length;
    const wf = await listening(h, expect, `New enquiry ${key('w')}`, trigger(W.TRIGGERS.formSubmitted, { formId: f.id }), [await smsFrom(h, expect, 'Thanks! We will be in touch about {{trigger.answers.topic}}.')]);
    const ada = await answers(h, expect, f.id, 'Ada', { topic: 'pricing', terms: true });
    await enrolled(h, expect, wf.id, ada.contactId, "Ada enrolled in 'New enquiry'");
    const text = await poll(async () => {
      await h.engine?.settle();
      return h.fakes.sms.sent.slice(before).find((m) => m.to === ada.phone) ?? null;
    }, 'the SMS to Ada');
    expect.ok(/pricing/.test(text.body), `the SMS mentions 'pricing' (${text.body})`);
  },

  'workflows.trigger.form.ac2': async ({ h, expect }) => {
    await viewOnlyAddsTrigger(h, expect, 'New enquiry', trigger(W.TRIGGERS.formSubmitted, {}));
  },

  'workflows.trigger.form.ac3': async ({ h, expect }) => {
    const f = await contactUs(h, expect);
    const onTopic = () => trigger(W.TRIGGERS.formSubmitted, { formId: f.id }, { filter: { field: 'answers.topic', op: 'is', value: 'pricing' } });
    await listening(h, expect, `New enquiry live ${key('w')}`, onTopic());
    const spec = onTopic();
    const text = await publishRefusedAfter(h, expect, `New enquiry ${key('w')}`, spec, async () => {
      const fields = f.fields.filter((x) => x.key !== 'topic');
      await done(expect, rest(h, 'Sam'), S.FormUpdate, { id: f.id, fields }, "removing the question 'topic' from 'Contact us'");
    });
    expect.ok(/topic/i.test(text), `the error names the missing question: ${text}`);
  },
  'workflows.trigger.form.ac6': async ({ h, expect }) => {
    const f = await contactUs(h, expect);
    const wf = await listening(h, expect, `New enquiry ${key('w')}`, trigger(W.TRIGGERS.formSubmitted, { formId: f.id, termsRequired: true }));
    const cy = await answers(h, expect, f.id, 'Cy', { topic: 'support', terms: false });
    await notEnrolled(h, expect, wf.id, cy.contactId, 'Cy submitted without ticking the terms');
  },
  'workflows.trigger.form.ac4': async ({ h, expect }) => {
    const survey = await publishForm(h, expect, await done(expect, rest(h, 'Sam'), S.SurveyCreate, {
      name: `Feedback ${key('s')}`,
      fields: [
        { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', slide: 1 },
        { key: 'mood', label: 'How did we do?', type: 'choice', options: ['happy', 'unhappy'], slide: 2 },
      ],
      slides: [1, 2].map((n) => ({ id: `slide-${n}`, jumpTo: [] })),
    }, "the survey 'Feedback'"));
    const wf = await listening(h, expect, `Recovery ${key('w')}`, trigger(W.TRIGGERS.surveyAnswered, { surveyId: survey.id }, { filter: { field: 'answers.mood', op: 'is', value: 'unhappy' } }));
    const bob = await answersAs(h, expect, survey.id, 'Bob', { mood: 'unhappy' });
    await enrolled(h, expect, wf.id, bob, "Bob enrolled in 'Recovery'");
    const cy = await answersAs(h, expect, survey.id, 'Cy', { mood: 'happy' });
    await notEnrolled(h, expect, wf.id, cy, "Cy, who answered 'happy', is not");
  },
  'workflows.trigger.form.ac5': async ({ h, expect }) => {
    const quiz = await publishForm(h, expect, await done(expect, rest(h, 'Sam'), S.QuizCreate, {
      name: `Basics ${key('q')}`,
      fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }, ...[1, 2, 3, 4].map((n) => ({ key: `q${n}`, label: `Q${n}`, type: 'choice' as const, options: ['right', 'wrong'], scoring: { right: 25, wrong: 0 } }))],
      scoring: { mode: 'points', ranges: [{ from: 0, to: 79, result: 'Not yet' }, { from: 80, to: 100, result: 'Passed' }], categories: [], saveTo: null },
    }, "the quiz 'Basics'"));
    const wf = await listening(h, expect, `Passed ${key('w')}`, trigger(W.TRIGGERS.quizScored, { quizId: quiz.id, minScore: 80 }));
    const ada = await answersAs(h, expect, quiz.id, 'Ada', { q1: 'right', q2: 'right', q3: 'right', q4: 'right' });
    const bob = await answersAs(h, expect, quiz.id, 'Bob', { q1: 'right', q2: 'right', q3: 'wrong', q4: 'wrong' });
    await enrolled(h, expect, wf.id, ada, "Ada enrolled in 'Passed'");
    await notEnrolled(h, expect, wf.id, bob, 'Bob is not enrolled');
  },
} satisfies Bindings;

export const failing: Bindings = {};
