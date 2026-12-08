// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { In } from '../contracts/shared.ts';
import * as C from '../contracts/contacts.ts';
import { ident } from '../_support/steps.ts';
import { S, USER, VIEW_ONLY, asKim, call, data, done, forbiddenEach, rest, visitor } from './helpers.ts';

const BASE = ['sites.tracking.capture', 'sites.submissions.get', 'contacts.list'];

export const uses: BindingFile['uses'] = {
  'sites.form.external-tracking.ac1': BASE,
  'sites.form.external-tracking.ac2': BASE,
  'sites.form.external-tracking.ac3': BASE,
  'sites.form.external-tracking.ac4': BASE,
  'sites.form.external-tracking.ac5': BASE,
};

type Capture = { captured: boolean; contactId: string | null; submissionId: string | null };

async function installed(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) {
  const host = `${(h.currentStep ?? 'x').replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.outside-shop.example`;
  const install = await done(expect, rest(h, USER), S.TrackingInstall, { hosts: [host] }, 'listing the outside site');
  return { siteKey: install.siteKey, page: `https://${host}/contact` };
}

const capture = (h: Parameters<typeof rest>[0], input: In<typeof S.TrackingCapture>) => call(visitor(h), S.TrackingCapture, input);

export default {
  'sites.form.external-tracking.ac1': async ({ h, expect }) => {
    const { siteKey, page } = await installed(h, expect);
    await capture(h, { siteKey, pageUrl: page, formKey: 'contact-form', fields: { 'your-email': ident(h, 'first@example.com'), 'your-name': 'First' } });
    const waiting = await done(expect, rest(h, USER), S.TrackingFormsMap, {}, 'opening the mapping screen');
    expect.ok(waiting.forms.some((f) => f.formKey === 'contact-form' && f.fields.includes('your-email')), 'the captured form waits for mapping');
    await done(expect, rest(h, USER), S.TrackingFormsMap, { formKey: 'contact-form', mapping: { 'your-email': 'email', 'your-name': 'name' } }, 'mapping the fields');
    const email = ident(h, 'ada@example.com');
    const out = data<Capture>(await capture(h, { siteKey, pageUrl: page, formKey: 'contact-form', fields: { 'your-email': email, 'your-name': 'Ada Lovelace' } }), 'a visitor submitting that form');
    const found = await done(expect, rest(h, 'Owner of Harbor'), C.ContactList, { filter: { field: 'email', op: 'is', value: email }, limit: 5 }, 'finding the Contact');
    const saved = await done(expect, rest(h, USER), S.SubmissionGet, { id: out.submissionId ?? '' }, 'reading the submission');
    expect.equal(out.contactId ?? null, null, "the visitor's answer names no Contact");
    expect.ok(found.contacts.some((c) => c.id === saved.contactId && c.firstName === 'Ada'), 'a Contact is matched or created with those values');
    expect.equal(saved.pageUrl, page, 'the submission shows the outside page as its source');
  },
  'sites.form.external-tracking.ac2': async ({ h, expect }) => {
    const { siteKey, page } = await installed(h, expect);
    await capture(h, { siteKey, pageUrl: page, formKey: 'contact-form', fields: { 'your-email': ident(h, 'x@example.com') } });
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.TrackingFormsMap, { formKey: 'contact-form', mapping: { 'your-email': 'email' } }), 'mapping its fields'));
  },
  'sites.form.external-tracking.ac3': async ({ h, expect }) => {
    const { siteKey } = await installed(h, expect);
    expect.refused(await capture(h, { siteKey, pageUrl: 'https://copycat.example/contact', formKey: 'contact-form', fields: { 'your-email': ident(h, 'y@example.com') } }), 'forbidden', 'a capture on a domain Acme did not list');
  },
  'sites.form.external-tracking.ac4': async ({ h, expect }) => {
    const { siteKey, page } = await installed(h, expect);
    await capture(h, { siteKey, pageUrl: page, formKey: 'checkout', fields: { email: ident(h, 'z@example.com') } });
    await done(expect, rest(h, USER), S.TrackingFormsMap, { formKey: 'checkout', mapping: { email: 'email' } }, 'mapping the form');
    const out = data<Capture>(await capture(h, { siteKey, pageUrl: page, formKey: 'checkout', fields: { email: ident(h, 'bob@example.com'), password: 'hunter2-secret', 'card-number': '4242424242424242' } }), 'a visitor submitting it');
    const saved = await done(expect, rest(h, USER), S.SubmissionGet, { id: out.submissionId ?? '' }, 'reading the submission');
    const text = JSON.stringify(saved);
    expect.ok(!text.includes('hunter2-secret') && !text.includes('4242424242424242') && !('password' in saved.answers) && !('card-number' in saved.answers), 'neither value is captured');
  },
  'sites.form.external-tracking.ac5': async ({ h, expect }) => {
    const { siteKey, page } = await installed(h, expect);
    const out = data<Capture>(await capture(h, { siteKey, pageUrl: page, formKey: 'framed-form', frameHost: 'forms.thirdparty.example', fields: { email: ident(h, 'w@example.com') } }), 'a visitor submitting the framed form');
    expect.equal(out.captured, false, 'the form is not captured');
    const item = (await done(expect, rest(h, USER), S.TrackingFormsMap, {}, 'opening the mapping screen')).forms.find((f) => f.formKey === 'framed-form');
    expect.ok(item !== undefined && !item.capturable && (item.reason ?? '').length > 0, 'the mapping screen says why');
  },
} satisfies Bindings;
