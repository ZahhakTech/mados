// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { bob, ident } from '../_support/steps.ts';
import {
  DAY, S, USER, asKim, assistant, call, data, done, forbiddenEach, loggedByAssistant, publishForm, refused, rest, submissions, submit, visitor, without,
} from './helpers.ts';

const BASE = ['sites.forms.update', 'sites.forms.open', 'sites.submissions.list', 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'sites.survey.create.ac1': BASE,
  'sites.survey.create.ac2': BASE,
  'sites.survey.create.ac3': BASE,
  'sites.survey.create.ac4': BASE,
  'sites.survey.create.ac5': BASE,
  'sites.survey.create.ac6': [...BASE, 'grants.create'],
};

type Sent = { status: string; submissionId: string | null; responseId: string | null; contactId: string | null; deviceToken: string };

const FIELDS = [
  { key: 'email', label: 'Email', type: 'email' as const, mapTo: 'contact.email', slide: 1 },
  ...[2, 3, 4, 5].map((n) => ({ key: `q${n}`, label: `Question ${n}`, type: 'text' as const, slide: n })),
];

async function feedback(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], extra: Record<string, unknown> = {}) {
  return publishForm(h, expect, await done(expect, rest(h, USER), S.SurveyCreate, { name: `Feedback ${Date.now()}`, fields: FIELDS, slides: [1, 2, 3, 4, 5].map((n) => ({ id: `slide-${n}`, jumpTo: [] })), ...extra }, "the survey 'Feedback'"));
}

export default {
  'sites.survey.create.ac1': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const survey = await feedback(h, expect);
    const out = data<Sent>(await submit(visitor(h), survey.id, { email: b.email, q2: 'Yes', q3: 'Fast', q4: 'Friendly', q5: 'Nothing' }), 'Bob answering all 5');
    const saved = await done(expect, rest(h, USER), S.SubmissionGet, { id: out.submissionId ?? '' }, 'reading the response');
    expect.equal([out.status, saved.contactId], ['saved', b.id], 'one finished response is linked to Bob');
    const list = await submissions(h, expect, survey.id);
    expect.equal([list.counts.finished, list.counts.partial], [1, 0], 'it counts as finished');
  },
  'sites.survey.create.ac2': async ({ h, expect }) => {
    const survey = await feedback(h, expect);
    const email = ident(h, 'cy@example.com');
    const first = data<Sent>(await submit(visitor(h), survey.id, { email }, { partial: true, deviceToken: 'cy-laptop' }), 'Cy giving her email on slide 1');
    data<Sent>(await submit(visitor(h), survey.id, { email, q2: 'Maybe', q3: 'Slow' }, { partial: true, deviceToken: 'cy-laptop', ...(first.responseId ? { responseId: first.responseId } : {}) }), 'Cy reaching slide 3');
    const list = await submissions(h, expect, survey.id);
    const partial = list.submissions.find((s) => s.status === 'partial');
    const cy = await done(expect, rest(h, 'Owner of Harbor'), C.ContactList, { filter: { field: 'email', op: 'is', value: email }, limit: 5 }, "finding Cy's Contact");
    expect.ok(partial !== undefined && partial.contactId !== null && partial.contactId === cy.contacts[0]?.id, 'the partial response is linked to Cy');
    expect.equal(Object.keys(partial?.answers ?? {}).sort(), ['email', 'q2', 'q3'], 'with slides 1 to 3');
    expect.equal(list.counts.partial, 1, 'and counted as partial');
  },
  'sites.survey.create.ac3': async ({ h, expect }) => {
    const survey = await feedback(h, expect);
    const email = ident(h, 'cy@example.com');
    const first = data<Sent>(await submit(visitor(h), survey.id, { email, q2: 'Maybe', q3: 'Slow' }, { partial: true, deviceToken: 'cy-laptop' }), 'Cy leaving at slide 3');
    await h.clock.advance(DAY);
    const back = data<{ resume: { slide: number; answers: Record<string, unknown> } | null }>(await call(visitor(h), S.FormOpen, { id: survey.id, deviceToken: first.deviceToken }), 'Cy opening it again on the same device');
    expect.equal(back.resume?.slide, 3, 'it resumes at slide 3');
    expect.equal(back.resume?.answers['q3'], 'Slow', 'with her answers kept');
  },
  'sites.survey.create.ac4': async ({ h, expect }) => {
    const survey = await feedback(h, expect, { closesAt: new Date(h.clock.now() - DAY).toISOString(), closedMessage: 'This survey has closed. Thank you!' });
    const shown = data<{ open: boolean; closedMessage: string | null }>(await call(visitor(h), S.FormOpen, { id: survey.id }), 'opening it');
    expect.equal([shown.open, shown.closedMessage], [false, 'This survey has closed. Thank you!'], 'the closed message shows');
    refused(expect, await submit(visitor(h), survey.id, { email: ident(h, 'late@example.com') }), 'forbidden', 'trying to save an answer');
  },
  'sites.survey.create.ac5': async ({ h, expect }) => {
    await asKim(h, without('create'), async (kim) => forbiddenEach(expect, await call(kim, S.SurveyCreate, { name: `Feedback ${Date.now()}`, fields: FIELDS }), 'building a survey'));
  },
  'sites.survey.create.ac6': async ({ h, expect }) => {
    const { grant, driver } = await assistant(h, expect);
    const survey = await done(expect, driver, S.SurveyCreate, { name: `Feedback ${Date.now()}`, fields: FIELDS }, "the assistant building 'Feedback'");
    expect.equal([survey.kind, survey.status, survey.fields.length], ['survey', 'draft', 5], 'a draft survey exists');
    await loggedByAssistant(h, expect, survey.id, grant.id, USER, 'the survey');
  },
} satisfies Bindings;
