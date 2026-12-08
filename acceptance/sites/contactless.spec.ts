// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { ada } from '../_support/steps.ts';
import { W, chain, live, note, notEnrolled, trigger } from '../_support/workflows.ts';
import { S, USER, VIEW_ONLY, asKim, call, data, done, entries, forbiddenEach, mentions, publishForm, refused, rest, submissions, submit, visitor } from './helpers.ts';

const BASE = ['sites.surveys.create', 'sites.forms.update', 'sites.forms.submit', 'sites.submissions.list', 'contacts.create', 'contacts.list'];

export const uses: BindingFile['uses'] = {
  'sites.form.contactless.ac1': BASE,
  'sites.form.contactless.ac2': BASE,
  'sites.form.contactless.ac3': BASE,
  'sites.form.contactless.ac4': [...BASE, 'workflows.create', 'workflows.update', 'workflows.publish', 'workflows.enrollments.list'],
};

async function staffFeedback(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], contactless = true) {
  return publishForm(h, expect, await done(expect, rest(h, USER), S.SurveyCreate, { name: `Staff feedback ${Date.now()}`, contactless, fields: [{ key: 'comments', label: 'Comments', type: 'text' }] }, "the survey 'Staff feedback'"));
}

export default {
  'sites.form.contactless.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const survey = await staffFeedback(h, expect);
    const before = (await entries(h, a.id)).length;
    const out = data<{ submissionId: string | null; contactId: string | null }>(await submit(visitor(h), survey.id, { comments: `Please call me: ${a.email}` }), 'submitting with an email in a free-text answer');
    expect.equal(out.contactId, null, 'no Contact is matched');
    expect.equal((await submissions(h, expect, survey.id)).counts.finished, 1, 'the submission is saved and counted');
    expect.equal((await entries(h, a.id)).length, before, "Ada's Contact is not changed");
    const holding = await done(expect, rest(h, 'Owner of Harbor'), C.ContactList, { filter: { field: 'email', op: 'is', value: a.email ?? '' }, limit: 5 }, 'Contacts with that email');
    expect.equal(holding.contacts.length, 1, 'and no Contact is created');
  },
  'sites.form.contactless.ac2': async ({ h, expect }) => {
    const survey = await staffFeedback(h, expect);
    const message = refused(expect, await call(rest(h, USER), S.FormUpdate, { id: survey.id, contactless: true, fields: [...survey.fields, { key: 'ok', label: 'Offers', type: 'consent', consent: { channel: 'email', purpose: 'marketing', wording: 'Yes, Acme may email me.' } }] }), 'invalid_input', 'adding a consent field');
    mentions(expect, message, ['contactless', 'consent'], 'a contactless form cannot collect consent');
  },
  'sites.form.contactless.ac3': async ({ h, expect }) => {
    const survey = await staffFeedback(h, expect, false);
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.FormUpdate, { id: survey.id, contactless: true }), 'making it contactless'));
  },
  'sites.form.contactless.ac4': async ({ h, expect }) => {
    const survey = await staffFeedback(h, expect);
    const workflow = await live(h, expect, `Any form ${Date.now()}`, chain([trigger(W.TRIGGERS.formSubmitted, {})], [note('Form in')]));
    const a = await ada(h, expect);
    await submit(visitor(h), survey.id, { comments: `From ${a.email}` });
    await notEnrolled(h, expect, workflow.id, a.id, 'no workflow starts for a Contact');
  },
} satisfies Bindings;
