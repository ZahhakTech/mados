// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ident } from '../_support/steps.ts';
import { S, USER, VIEW_ONLY, asKim, call, data, done, form, forbiddenEach, mentions, publishForm, refused, rest, submit, visitor } from './helpers.ts';

const BASE = ['sites.forms.create', 'sites.forms.submit', 'sites.submissions.get', 'sites.surveys.create'];

export const uses: BindingFile['uses'] = {
  'sites.form.logic.ac1': BASE,
  'sites.form.logic.ac2': BASE,
  'sites.form.logic.ac3': BASE,
  'sites.form.logic.ac4': BASE,
  'sites.form.logic.ac5': BASE,
  'sites.form.logic.ac6': BASE,
};

type Sent = { status: string; submissionId: string | null; calculated: Record<string, unknown> };

const BUSINESS = [
  { key: 'email', label: 'Email', type: 'email' as const, mapTo: 'contact.email', required: true },
  { key: 'business', label: 'Business customer', type: 'choice' as const, options: ['yes', 'no'] },
  { key: 'size', label: 'Company size', type: 'number' as const, required: true, showWhen: { field: 'business', equals: 'yes' }, requiredWhen: { field: 'business', equals: 'yes' } },
];

const slides = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `slide-${i + 1}`, jumpTo: [] as { when: null; slide: string }[] }));

export default {
  'sites.form.logic.ac1': async ({ h, expect }) => {
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', BUSINESS));
    const out = data<Sent>(await submit(visitor(h), quote.id, { email: ident(h, 'cy@example.com'), business: 'no' }), "answering 'no'");
    expect.equal(out.status, 'saved', "'Company size' stays hidden and is not required");
  },
  'sites.form.logic.ac2': async ({ h, expect }) => {
    const quote = await form(h, expect, 'Quote request', BUSINESS.slice(0, 2));
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.FormUpdate, { id: quote.id, fields: BUSINESS }), 'adding a rule'));
  },
  'sites.form.logic.ac3': async ({ h, expect }) => {
    const feedback = await done(expect, rest(h, USER), S.SurveyCreate, { name: `Feedback ${Date.now()}`, fields: [{ key: 'q1', label: 'Q1', type: 'text', slide: 1 }, { key: 'q2', label: 'Q2', type: 'text', slide: 2 }, { key: 'q3', label: 'Q3', type: 'text', slide: 3 }, { key: 'q4', label: 'Q4', type: 'text', slide: 4 }], slides: slides(4) }, "building 'Feedback'");
    const once = slides(4).map((s) => (s.id === 'slide-2' ? { ...s, jumpTo: [{ when: null, slide: 'slide-3' }] } : s));
    await done(expect, rest(h, USER), S.FormUpdate, { id: feedback.id, slides: once }, 'slide 2 jumping to slide 3');
    const loop = once.map((s) => (s.id === 'slide-3' ? { ...s, jumpTo: [{ when: null, slide: 'slide-2' }] } : s));
    const message = refused(expect, await call(rest(h, USER), S.FormUpdate, { id: feedback.id, slides: loop }), 'invalid_input', 'slide 3 jumping back to slide 2', 'slides');
    mentions(expect, message, ['loop', 'slide-2', 'slide-3'], 'the rule is refused as a loop, naming both slides');
  },
  'sites.form.logic.ac4': async ({ h, expect }) => {
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', BUSINESS));
    const out = data<Sent>(await submit(visitor(h), quote.id, { email: ident(h, 'cy@example.com'), business: 'no', size: 250 }), "a crafted submission with 'Company size'");
    const saved = await done(expect, rest(h, USER), S.SubmissionGet, { id: out.submissionId ?? '' }, 'reading the submission');
    expect.ok(!('size' in saved.answers), 'our server drops the value and does not save it');
  },
  'sites.form.logic.ac5': async ({ h, expect }) => {
    const quote = await form(h, expect, 'Quote request', BUSINESS.slice(0, 2));
    const updated = await done(expect, rest(h, USER), S.FormUpdate, { id: quote.id, fields: [...BUSINESS.slice(0, 2), { key: 'size', label: 'Company size', type: 'number', showWhen: { field: 'business', equals: 'maybe' } }] }, 'a rule that can never be met');
    expect.ok(updated.warnings.some((w) => w.field === 'size' && /never/i.test(w.message)), 'the builder warns that the field will never show');
  },
  'sites.form.logic.ac6': async ({ h, expect }) => {
    const order = await publishForm(h, expect, await form(h, expect, 'Order request', [
      { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' },
      { key: 'quantity', label: 'Quantity', type: 'number' },
      { key: 'total', label: 'Total', type: 'calculated', formula: 'quantity * 10' },
    ]));
    const out = data<Sent>(await submit(visitor(h), order.id, { email: ident(h, 'cy@example.com'), quantity: 3, total: 999 }), 'entering 3 and submitting');
    expect.equal(out.calculated['total'], 30, 'Total shows 30');
    const saved = await done(expect, rest(h, USER), S.SubmissionGet, { id: out.submissionId ?? '' }, 'reading the submission');
    expect.equal(saved.answers['total'], 30, 'the saved Total is 30, as worked out again on our server');
  },
} satisfies Bindings;
