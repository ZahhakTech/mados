// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { ADMIN, BIRCH_ADMIN, SAM, SMS_TOOLS, ada, asLacking, call, cast, done, ident, number, refused, rest, smsTo, mentions } from './helpers.ts';
import { AskWith, CollectorClone, CollectorList, CollectorMake, CollectorOpen, CollectorSet, CollectorSubmit, MP4, Responses, collectorSlug, person, type Collector } from './support-b.ts';

const PAGE = ['testimonials.collectors.create', 'testimonials.collectors.open', 'testimonials.collectors.submit'];

export const uses: BindingFile['uses'] = {
  'reputation.video-collector.share.ac1': [...PAGE, ...SMS_TOOLS],
  'reputation.video-collector.share.ac2': PAGE,
  'reputation.video-collector.share.ac3': PAGE,
  'reputation.video-collector.share.ac4': [...PAGE, ...SMS_TOOLS, 'testimonials.collectors.update', 'review-requests.list'],
  'reputation.video-collector.share.ac5': ['testimonials.collectors.create'],
  'reputation.video-collector.share.ac6': ['testimonials.collectors.create'],
  'reputation.video-collector.share.ac7': [...PAGE, 'contacts.create', 'contacts.get'],
};

const published = (h: Harness, expect: Expect, name: string, extra: Partial<Parameters<typeof done<typeof CollectorMake>>[3]> = {}): Promise<Collector> =>
  done(expect, rest(h, SAM), CollectorMake, { name, ...extra }, `creating the Video collector '${name}'`);

const sendVideo = (h: Harness, expect: Expect, c: Collector, name: string, email: string, extra: { phone?: string; marketingConsent?: boolean } = {}) =>
  done(expect, person(h).driver, CollectorSubmit, { collector: collectorSlug(c.url), name, email, contentBase64: MP4, durationSeconds: 40, ...extra }, `${name} sending a video through '${c.name}'`);

const collectorCount = async (h: Harness, expect: Expect) => (await done(expect, rest(h, SAM), CollectorList, {}, 'listing the Video collectors')).collectors.length;

const linksIn = (text: string): string[] => [...text.matchAll(/https?:\/\/[^\s<>"]+/g)].map((m) => m[0].replace(/[.,)]+$/, ''));

export default {
  'reputation.video-collector.share.ac1': async ({ h, expect }) => {
    const c = await published(h, expect, 'Happy customers');
    await number(h, expect);
    const a = await ada(h, expect);
    const mark = h.fakes.sms.sent.length;
    const out = await done(expect, rest(h, SAM), AskWith, { contactId: a.id, channel: 'sms', collectorId: c.id }, 'Sam sending Ada a review request with the collector as its link');
    expect.equal(out.status, 'sent', `the request is sent (${out.statusDetail ?? ''})`);
    const texts = smsTo(h, mark, a.phone ?? '');
    expect.equal(texts.length, 1, 'Ada gets one text');
    const link = linksIn(texts[0]?.body ?? '').find((l) => l.includes('/video/'));
    expect.ok(link !== undefined, `with the collector's link (${texts[0]?.body ?? ''})`);
    expect.equal(link, c.url, "the collector's own link");
    const page = await done(expect, person(h).driver, CollectorOpen, { collector: collectorSlug(link ?? c.url) }, "Ada opening her link");
    expect.equal(page.questions.items, c.questions.items, 'it opens the collector');
    await sendVideo(h, expect, c, 'Ada Lovelace', a.email ?? ident(h, 'ada@example.com'));
    const listed = await done(expect, rest(h, SAM), Responses, { collectorId: c.id }, "listing the collector's responses");
    expect.ok(listed.testimonials.some((t) => t.contactId === a.id && t.collectorId === c.id), 'her video, once sent, lists under that collector');
  },

  'reputation.video-collector.share.ac2': async ({ h, expect }) => {
    const first = await published(h, expect, 'Kitchen stories');
    const second = await published(h, expect, 'Garden stories');
    await sendVideo(h, expect, first, 'Maya Patel', ident(h, 'maya@example.com'), { marketingConsent: true });
    await sendVideo(h, expect, first, 'Tom Reed', ident(h, 'tom@example.com'));
    await sendVideo(h, expect, second, 'Lena Ortiz', ident(h, 'lena@example.com'), { marketingConsent: true });
    const listed = await done(expect, rest(h, SAM), Responses, { collectorId: first.id, marketingConsent: true }, 'listing the first collector\'s responses with marketing consent');
    expect.equal(listed.testimonials.map((t) => [t.author, t.collectorId, t.marketingConsent]), [['Maya P.', first.id, true]], "only that collector's consenting responses show");
  },

  'reputation.video-collector.share.ac3': async ({ h, expect }) => {
    const questions = ['What did we fit for you?', 'How did the day go?', 'Who would you tell about us?'];
    const colours = { background: '#fffaf5', text: '#3e2a1e', secondaryText: '#93370d', accent: '#c4320a', buttonText: '#ffffff' };
    const original = await published(h, expect, 'Spring testimonials', { questions: { items: questions }, look: { colours } });
    await sendVideo(h, expect, original, 'Nina Shah', ident(h, 'nina@example.com'));
    const copy = await done(expect, rest(h, SAM), CollectorClone, { id: original.id }, 'Sam cloning it');
    expect.equal(
      { welcome: copy.welcome, questions: copy.questions, attribution: copy.attribution, thankYou: copy.thankYou, look: copy.look },
      { welcome: original.welcome, questions: original.questions, attribution: original.attribution, thankYou: original.thankYou, look: original.look },
      'the copy has the same pages, questions and colours',
    );
    expect.equal([copy.questions.items, copy.look.colours], [questions, colours], 'its three questions and own colours');
    expect.ok(copy.id !== original.id && collectorSlug(copy.url) !== collectorSlug(original.url), `its own link (${copy.url})`);
    await done(expect, person(h).driver, CollectorOpen, { collector: collectorSlug(copy.url) }, 'its link opening the copy');
    const theirs = await done(expect, rest(h, SAM), Responses, { collectorId: copy.id }, "listing the copy's responses");
    const originals = await done(expect, rest(h, SAM), Responses, { collectorId: original.id }, "listing the original's responses");
    expect.equal([copy.responses, theirs.testimonials.length, originals.testimonials.length], [0, 0, 1], 'and no responses, though the original has one');
  },

  'reputation.video-collector.share.ac4': async ({ h, expect }) => {
    const c = await published(h, expect, 'Roof stories');
    await done(expect, rest(h, SAM), CollectorSet, { id: c.id, status: 'draft' }, 'setting it to draft');
    await number(h, expect);
    const a = await ada(h, expect);
    const mark = h.fakes.sms.sent.length;
    const message = refused(expect, await call(rest(h, SAM), AskWith, { contactId: a.id, channel: 'sms', collectorId: c.id }), 'invalid_input', 'Sam sending Ada a review request with the draft as its link', 'collectorId');
    mentions(expect, message, ['draft'], 'saying the collector is not published');
    expect.equal(smsTo(h, mark, a.phone ?? '').length, 0, 'nothing is sent');
    const asked = expect.done<{ requests: unknown[] }>(await rest(h, SAM).call('review-requests.list', { contactId: a.id }), "listing Ada's requests");
    expect.equal(asked.requests.length, 0, 'and no request is kept');
  },

  'reputation.video-collector.share.ac5': async ({ h, expect }) => {
    const c = await published(h, expect, 'Hallway stories');
    const before = await collectorCount(h, expect);
    await asLacking(h, 'reputation', ['create'], async (d) => refused(expect, await call(d, CollectorClone, { id: c.id }), 'forbidden', 'cloning a collector'));
    expect.equal(await collectorCount(h, expect), before, 'nothing is made');
  },

  'reputation.video-collector.share.ac6': async ({ h, expect }) => {
    const c = await published(h, expect, 'Window stories');
    const before = await collectorCount(h, expect);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), CollectorClone, { id: c.id }), 'not_found', "Birch's Admin cloning Acme's collector by id");
    expect.equal(await collectorCount(h, expect), before, 'and Acme has no copy');
  },

  'reputation.video-collector.share.ac7': async ({ h, expect }) => {
    const c = await published(h, expect, 'Patio stories');
    const bob = await cast(h, expect, 'Bob');
    const before = await done(expect, rest(h, ADMIN), C.ContactGet, { id: bob.id }, 'reading Bob before');
    await sendVideo(h, expect, c, 'Robert Brown', bob.email ?? '', { phone: '+12025550177' });
    const listed = await done(expect, rest(h, SAM), Responses, { collectorId: c.id }, "listing the collector's responses");
    expect.equal(listed.testimonials.map((t) => t.contactId), [bob.id], "the video lands on Bob's Contact");
    const after = await done(expect, rest(h, ADMIN), C.ContactGet, { id: bob.id }, 'reading Bob after');
    const kept = (x: typeof before) => ({ firstName: x.firstName, lastName: x.lastName, email: x.email, phone: x.phone, emails: x.emails.map((e) => e.value), phones: x.phones.map((p) => p.value) });
    expect.equal(before.lastName ?? null, null, 'Bob has no last name before');
    expect.equal(kept(after), { ...kept(before), lastName: 'Brown' }, "the name typed fills only Bob's blank last name, never his first, and his email, phone and anything else stay as they were");
  },
} satisfies Bindings;
