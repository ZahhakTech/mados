// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { ConsentList } from '../contracts/consent.ts';
import { ADMIN, BIRCH_ADMIN, MINUTE, SAM, ada, asLacking, call, cast, done, entries, ident, loggedBy, mentions, pass, refused, rest, undoLast } from './helpers.ts';
import {
  CollectorDelete,
  CollectorList,
  CollectorMake,
  CollectorOpen,
  CollectorRead,
  CollectorSet,
  CollectorSubmit,
  CollectorWithdraw,
  MP4,
  ResponseGet,
  ResponseSet,
  Responses,
  brandHost,
  collectorSlug,
  person,
  responseSecret,
  type Collector,
} from './support-b.ts';
import { videoSetupRowsOpen } from './screens.ts';

const PAGE = ['testimonials.collectors.open', 'testimonials.collectors.get'];

export const uses: BindingFile['uses'] = {
  'reputation.video-collector.ac1': [...PAGE, 'testimonials.collectors.delete', 'brands.theme.get'],
  'reputation.video-collector.ac2': [...PAGE, 'contacts.create', 'testimonials.get'],
  'reputation.video-collector.ac3': [],
  'reputation.video-collector.ac4': [...PAGE, 'contacts.list'],
  'reputation.video-collector.ac5': PAGE,
  'reputation.video-collector.ac6': [...PAGE, 'contacts.create', 'testimonials.get', 'testimonials.update'],
  'reputation.video-collector.ac7': [...PAGE, 'contacts.create', 'testimonials.get', 'consent.list'],
  'reputation.video-collector.ac8': PAGE,
  'reputation.video-collector.ac9': [...PAGE, 'testimonials.collectors.delete', 'activity-log.undo'],
  'reputation.video-collector.ac10': PAGE,
  'reputation.video-collector.ac11': ['reputation.layout.set', 'testimonials.collectors.delete'],
};

const published = (h: Harness, expect: Expect, name: string): Promise<Collector> => done(expect, rest(h, SAM), CollectorMake, { name }, `creating the Video collector '${name}'`);

function send(h: Harness, c: Collector, name: string, email: string, seconds = 60, extra: { phone?: string; marketingConsent?: boolean } = {}) {
  return call(person(h).driver, CollectorSubmit, { collector: collectorSlug(c.url), name, email, contentBase64: MP4, durationSeconds: seconds, ...extra });
}

const collectors = async (h: Harness, expect: Expect) => (await done(expect, rest(h, SAM), CollectorList, {}, 'listing the Video collectors')).collectors;

async function responseOf(h: Harness, expect: Expect, c: Collector, contactId: string) {
  const list = await done(expect, rest(h, SAM), Responses, { collectorId: c.id, contactId }, 'listing its responses');
  const found = list.testimonials[0];
  if (!found) throw new Error(`no response from ${contactId} through '${c.name}'`);
  return done(expect, rest(h, SAM), ResponseGet, { id: found.id }, 'reading the response');
}

export const pending: BindingFile['pending'] = {};

export default {
  'reputation.video-collector.ac1': async ({ h, expect }) => {
    for (const c of await collectors(h, expect)) await done(expect, rest(h, SAM), CollectorDelete, { id: c.id }, `putting '${c.name}' in the trash`);
    expect.equal((await collectors(h, expect)).length, 0, 'Acme has no Video collector');
    const made = await published(h, expect, 'Happy customers');
    const changed = await done(expect, rest(h, SAM), CollectorSet, { id: made.id, look: { colours: { accent: '#0e7c66' } } }, 'changing its accent colour');
    const now = await done(expect, rest(h, SAM), CollectorRead, { id: made.id }, 'reading it');
    expect.equal(now.status, 'published', 'it is published');
    expect.ok(new URL(now.url).host === (await brandHost(h, expect)) && new URL(now.url).pathname.startsWith('/video/'), `with its link on the Brand's host (${now.url})`);
    expect.equal(now.look.colours.accent.toLowerCase(), '#0e7c66', 'the new colour');
    expect.equal(changed.look.colours.accent.toLowerCase(), '#0e7c66', 'as the change answered');
    const ready = [now.welcome['title'], now.attribution['headline'], now.thankYou['headline']].every((t) => typeof t === 'string' && t.trim() !== '') && now.questions.items.length >= 1 && now.questions.items.length <= 3;
    expect.ok(ready, `and the ready pages: a welcome, questions, an attribution page and a thank-you page (${JSON.stringify({ welcome: now.welcome['title'], questions: now.questions.items, attribution: now.attribution['headline'], thanks: now.thankYou['headline'] })})`);
    const page = await done(expect, person(h).driver, CollectorOpen, { collector: collectorSlug(now.url) }, 'a visitor opening its link');
    expect.equal(page.look.colours.accent.toLowerCase(), '#0e7c66', 'its link opens it in the new colour');
    await loggedBy(h, expect, made.id, SAM, 'the change');
    expect.ok((await entries(h, made.id)).length >= 2, 'the Activity log holds its creation and the change');
  },

  'reputation.video-collector.ac2': async ({ h, expect }) => {
    const c = await published(h, expect, 'Kitchen stories');
    const contact = await ada(h, expect);
    const email = ident(h, 'ada@example.com');
    const page = await done(expect, person(h).driver, CollectorOpen, { collector: collectorSlug(c.url) }, 'Ada opening the link');
    const sent = await done(expect, person(h).driver, CollectorSubmit, { collector: collectorSlug(c.url), name: 'Ada Lovelace', email, contentBase64: MP4, durationSeconds: 60 }, 'sending a 60-second video as Ada Lovelace');
    const t = await responseOf(h, expect, c, contact.id);
    expect.equal([t.status, t.contactId, t.collectorId, t.video?.durationSeconds], ['waiting-review', contact.id, c.id, 60], "the video waits for review on Ada's Contact, naming the collector");
    expect.equal(t.statement, page.statement, 'with the statement it accepted');
    expect.ok(t.acceptedAt !== null && t.statement.length > 0, `and when (${t.acceptedAt ?? 'never'})`);
    const secret = responseSecret(sent.withdrawUrl);
    expect.ok(sent.withdrawUrl.startsWith(c.url), `the visitor gets a link to withdraw it (${sent.withdrawUrl.replace(secret, '<secret>')})`);
    const own = await done(expect, person(h).driver, CollectorOpen, { collector: collectorSlug(c.url), response: secret }, 'opening that link');
    expect.equal(own.response?.status, 'received', 'which opens their own video');
  },

  'reputation.video-collector.ac3': async ({ h, expect }) => {
    const before = (await collectors(h, expect)).length;
    await asLacking(h, 'reputation', ['create'], async (d) => refused(expect, await call(d, CollectorMake, { name: 'Not allowed' }), 'forbidden', 'creating a Video collector'));
    expect.equal((await collectors(h, expect)).length, before, 'nothing is made');
  },

  'reputation.video-collector.ac4': async ({ h, expect }) => {
    const c = await published(h, expect, 'Garden stories');
    const email = ident(h, 'maya@example.com');
    const message = refused(expect, await send(h, c, 'Maya Patel', email, 240), 'invalid_input', 'sending a 4-minute video', 'durationSeconds');
    mentions(expect, message, ['3 minutes'], 'naming the 3-minute limit');
    expect.equal((await done(expect, rest(h, SAM), Responses, { collectorId: c.id }, 'listing its responses')).testimonials.length, 0, 'nothing is kept');
    const found = await done(expect, rest(h, ADMIN), C.ContactList, { filter: { field: 'email', op: 'is', value: email } }, `finding Contacts with ${email}`);
    expect.equal(found.contacts.length, 0, 'and no Contact is added');
  },

  'reputation.video-collector.ac5': async ({ h, expect }) => {
    const c = await published(h, expect, 'Bathroom stories');
    const message = refused(expect, await call(rest(h, SAM), CollectorSet, { id: c.id, questions: { hideRecord: true, hideUpload: true } }), 'invalid_input', 'hiding both the record and the upload button', 'questions');
    mentions(expect, message, ['stays shown'], 'saying one button stays shown');
    const after = await done(expect, rest(h, SAM), CollectorRead, { id: c.id }, 'reading it');
    expect.equal([after.questions, after.updatedAt], [c.questions, c.updatedAt], 'the collector is unchanged');
  },

  'reputation.video-collector.ac6': async ({ h, expect }) => {
    const c = await published(h, expect, 'Roof stories');
    const bob = await cast(h, expect, 'Bob');
    const sent = await done(expect, person(h).driver, CollectorSubmit, { collector: collectorSlug(c.url), name: 'Bob', email: bob.email ?? '', contentBase64: MP4, durationSeconds: 45 }, 'Bob sending a video');
    const t = await responseOf(h, expect, c, bob.id);
    await done(expect, rest(h, SAM), ResponseSet, { id: t.id, status: 'approved' }, 'approving it');
    await done(expect, person(h).driver, CollectorWithdraw, { collector: collectorSlug(c.url), response: responseSecret(sent.withdrawUrl) }, 'Bob withdrawing through his link');
    const after = await done(expect, rest(h, SAM), ResponseGet, { id: t.id }, 'reading the video');
    expect.equal([after.status, after.withdrawnBy], ['withdrawn', 'contact'], 'the video is withdrawn by the Contact and no longer approved');
    expect.ok(after.withdrawnAt !== null, 'with when');
  },

  'reputation.video-collector.ac7': async ({ h, expect }) => {
    const c = await published(h, expect, 'Patio stories');
    const cy = await cast(h, expect, 'Cy');
    await done(expect, person(h).driver, CollectorSubmit, { collector: collectorSlug(c.url), name: 'Cy', email: cy.email ?? '', marketingConsent: true, contentBase64: MP4, durationSeconds: 30 }, 'Cy sending a video with the box ticked');
    const ledger = await done(expect, rest(h, ADMIN), ConsentList, { contactId: cy.id }, "reading Cy's consent");
    const consent = ledger.entries.find((e) => e.kind === 'consent' && e.channel === 'email' && e.purpose === 'marketing');
    expect.ok(consent !== undefined, `Cy's consent to marketing email is recorded (${JSON.stringify(ledger.entries.map((e) => [e.kind, e.channel, e.purpose]))})`);
    expect.equal(consent?.wording, c.consentWording, "with the box's words");
    expect.equal((await responseOf(h, expect, c, cy.id)).marketingConsent, true, 'and the response shows marketing consent');
  },

  'reputation.video-collector.ac8': async ({ h, expect }) => {
    const c = await published(h, expect, 'Hallway stories');
    await done(expect, person(h).driver, CollectorOpen, { collector: collectorSlug(c.url) }, 'its link opening while published');
    await done(expect, rest(h, SAM), CollectorSet, { id: c.id, status: 'draft' }, 'Acme setting it back to draft');
    refused(expect, await call(person(h).driver, CollectorOpen, { collector: collectorSlug(c.url) }), 'not_found', 'a visitor opening its link');
  },

  'reputation.video-collector.ac9': async ({ h, expect }) => {
    const c = await published(h, expect, 'Window stories');
    await done(expect, rest(h, SAM), CollectorDelete, { id: c.id }, 'deleting it');
    refused(expect, await call(person(h).driver, CollectorOpen, { collector: collectorSlug(c.url) }), 'not_found', 'its link while deleted');
    await pass(h, MINUTE);
    await undoLast(h, expect, rest(h, SAM), c.id, 'undoing the delete');
    expect.ok((await collectors(h, expect)).some((x) => x.id === c.id), 'it is back');
    await done(expect, person(h).driver, CollectorOpen, { collector: collectorSlug(c.url) }, 'its link opening it again');
  },

  'reputation.video-collector.ac10': async ({ h, expect }) => {
    const c = await published(h, expect, 'Driveway stories');
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), CollectorSet, { id: c.id, name: 'Birch was here' }), 'not_found', "Birch's Admin changing Acme's collector by id");
    const after = await done(expect, rest(h, SAM), CollectorRead, { id: c.id }, 'reading it');
    expect.equal([after.name, after.status], ['Driveway stories', 'published'], 'it is unchanged');
  },
  'reputation.video-collector.ac11': videoSetupRowsOpen,
} satisfies Bindings;

export const failing: Bindings = {};
