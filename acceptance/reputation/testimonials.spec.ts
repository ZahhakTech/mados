// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { RUN_TOOLS, note, trigger } from '../_support/workflows.ts';
import { allEnrollments, listening } from '../workflows/helpers-triggers.ts';
import { ADMIN, BIRCH_ADMIN, HOUR, M, SAM, SMS_TOOLS, ada, asLacking, call, connectSite, done, mentions, number, pass, poll, published, refused, rest, shown, smsTo, visitor } from './helpers.ts';

const MP4 = Buffer.concat([Buffer.from('AAAAGGZ0eXBtcDQyAAAAAG1wNDJpc29t', 'base64'), Buffer.alloc(2_048, 7)]).toString('base64');
const TOOLS = [...SMS_TOOLS, 'testimonials.request', 'testimonials.get', 'testimonials.open', 'testimonials.accept', 'testimonials.upload'];
const MISSING = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

const tokenOf = (url: string): string => decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '');

async function asked(h: Harness, expect: Expect, contactId?: string) {
  await number(h, expect);
  const who = contactId ?? (await ada(h, expect)).id;
  const out = await done(expect, rest(h, SAM), M.TestimonialRequest, { contactId: who }, 'sending Ada a testimonial link');
  return { out, token: tokenOf(out.url), contactId: who };
}

async function recorded(h: Harness, expect: Expect, token: string, id: string, seconds = 60) {
  await done(expect, visitor(h), M.TestimonialAccept, { testimonial: token }, 'Ada accepting the statement');
  await done(expect, visitor(h), M.TestimonialUpload, { testimonial: token, contentBase64: MP4, durationSeconds: seconds }, `Ada sending a ${seconds}-second video`);
  return done(expect, rest(h, SAM), M.TestimonialGet, { id }, 'reading the testimonial');
}

export const uses: BindingFile['uses'] = {
  'reputation.video-testimonial.ac1': TOOLS,
  'reputation.video-testimonial.ac2': TOOLS,
  'reputation.video-testimonial.ac3': TOOLS,
  'reputation.video-testimonial.ac4': TOOLS,
  'reputation.video-testimonial.ac5': [...TOOLS, 'testimonials.update', 'testimonials.withdraw', 'review-sources.connect', 'review-widgets.create', 'review-widgets.update', 'review-widgets.show'],
  'reputation.video-testimonial.ac6': [...TOOLS, 'testimonials.update', 'testimonials.list', 'contacts.erase', 'review-sources.connect', 'review-widgets.create', 'review-widgets.update', 'review-widgets.show'],
  'reputation.video-testimonial.ac7': [...TOOLS, ...RUN_TOOLS],
  'reputation.video-testimonial.ac8': TOOLS,
};

export default {
  'reputation.video-testimonial.ac1': async ({ h, expect }) => {
    const { out, token } = await asked(h, expect);
    expect.equal(out.status, 'sent', `the link is sent (${out.statusDetail ?? ''})`);
    const page = await done(expect, visitor(h), M.TestimonialOpen, { testimonial: token }, 'Ada opening her link');
    expect.equal([page.status, page.accepted], ['open', false], 'she sees the statement before recording');
    const t = await recorded(h, expect, token, out.testimonial.id, 60);
    expect.equal([t.status, t.contactId, t.video?.durationSeconds], ['waiting-review', out.testimonial.contactId, 60], 'the 60-second video waits for review, linked to Ada');
    expect.equal(t.statement, page.statement, 'with the statement she accepted');
    expect.ok(t.acceptedAt !== null && Date.parse(t.acceptedAt) <= Date.parse(t.video?.receivedAt ?? t.acceptedAt), `and the time she accepted it (${t.acceptedAt ?? 'none'})`);
  },

  'reputation.video-testimonial.ac2': async ({ h, expect }) => {
    await number(h, expect);
    const a = await ada(h, expect);
    const mark = h.fakes.sms.sent.length;
    await asLacking(h, 'reputation', ['send'], async (d) => refused(expect, await call(d, M.TestimonialRequest, { contactId: a.id }), 'forbidden', 'sending Ada a testimonial link'));
    expect.equal(smsTo(h, mark, a.phone ?? '').length, 0, 'nothing is sent');
    const listed = await done(expect, rest(h, SAM), M.TestimonialList, { contactId: a.id }, "listing Ada's testimonials");
    expect.equal(listed.testimonials.length, 0, 'and no testimonial is asked for');
  },

  'reputation.video-testimonial.ac3': async ({ h, expect }) => {
    const { out, token } = await asked(h, expect);
    await done(expect, visitor(h), M.TestimonialOpen, { testimonial: token }, 'Ada opening her link');
    const message = refused(expect, await call(visitor(h), M.TestimonialUpload, { testimonial: token, contentBase64: MP4, durationSeconds: 30 }), 'invalid_input', 'sending a video without accepting the statement', 'testimonial');
    mentions(expect, message, ['statement'], 'saying the statement comes first');
    const t = await done(expect, rest(h, SAM), M.TestimonialGet, { id: out.testimonial.id }, 'reading the testimonial');
    expect.equal([t.status, t.video, t.acceptedAt], ['requested', null, null], 'nothing is uploaded');
  },

  'reputation.video-testimonial.ac4': async ({ h, expect }) => {
    const { out, token } = await asked(h, expect);
    await done(expect, visitor(h), M.TestimonialAccept, { testimonial: token }, 'Ada accepting the statement');
    const message = refused(expect, await call(visitor(h), M.TestimonialUpload, { testimonial: token, contentBase64: MP4, durationSeconds: 240 }), 'invalid_input', 'sending a 4-minute video', 'durationSeconds');
    mentions(expect, message, ['3 minutes'], 'naming the 3-minute limit');
    const t = await done(expect, rest(h, SAM), M.TestimonialGet, { id: out.testimonial.id }, 'reading the testimonial');
    expect.equal([t.status, t.video], ['requested', null], 'nothing is kept');
  },

  'reputation.video-testimonial.ac5': async ({ h, expect }) => {
    const { source } = await connectSite(h, expect);
    const widget = await published(h, expect, [source.id]);
    const { out, token } = await asked(h, expect);
    await recorded(h, expect, token, out.testimonial.id);
    await done(expect, rest(h, SAM), M.TestimonialUpdate, { id: out.testimonial.id, status: 'approved' }, 'approving the video');
    expect.ok((await shown(h, expect, widget.url)).videos.some((v) => v.id === out.testimonial.id), 'the widget shows her video');
    await done(expect, visitor(h), M.TestimonialWithdraw, { testimonial: token }, 'Ada withdrawing her permission');
    await pass(h, HOUR);
    const after = await shown(h, expect, widget.url);
    expect.ok(!after.videos.some((v) => v.id === out.testimonial.id), 'within an hour the video has left the widget');
    const t = await done(expect, rest(h, SAM), M.TestimonialGet, { id: out.testimonial.id }, 'reading the testimonial');
    expect.equal([t.status, t.withdrawnBy, t.withdrawnAt !== null], ['withdrawn', 'contact', true], 'the withdrawal is kept');
    expect.ok(t.statement.length > 0 && t.acceptedAt !== null, 'with the statement she accepted and when');
  },

  'reputation.video-testimonial.ac6': async ({ h, expect }) => {
    const { source } = await connectSite(h, expect);
    const widget = await published(h, expect, [source.id]);
    const { out, token, contactId } = await asked(h, expect);
    const t = await recorded(h, expect, token, out.testimonial.id);
    await done(expect, rest(h, SAM), M.TestimonialUpdate, { id: t.id, status: 'approved' }, 'approving the video');
    const file = (await done(expect, rest(h, SAM), M.TestimonialGet, { id: t.id }, 'reading it')).video?.link?.url ?? '';
    expect.equal((await h.fetch(file, { method: 'GET', headers: {} })).status, 200, 'its file plays before');
    await done(expect, rest(h, ADMIN), C.ContactErase, { id: contactId }, 'the Admin erasing Ada');
    const gone = await poll(async () => {
      const listed = await done(expect, rest(h, SAM), M.TestimonialList, {}, 'listing the testimonials');
      return listed.testimonials.some((x) => x.id === t.id) ? null : true;
    }, 'the video leaving the list', 30_000).catch(() => false);
    expect.ok(gone, 'the video is gone from the list');
    refused(expect, await call(rest(h, SAM), M.TestimonialGet, { id: t.id }), 'not_found', 'opening it by id');
    expect.ok(!(await shown(h, expect, widget.url)).videos.some((v) => v.id === t.id), 'from the widget');
    expect.ok((await h.fetch(file, { method: 'GET', headers: {} })).status !== 200, 'and from storage: its file no longer plays');
  },

  'reputation.video-testimonial.ac7': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'New video testimonial', trigger('video-testimonial.received'), [note('Thank them for the video')]);
    const { out, token, contactId } = await asked(h, expect);
    await recorded(h, expect, token, out.testimonial.id);
    await h.engine?.settle();
    const started = await poll(async () => {
      const all = (await allEnrollments(h, expect, wf.id)).filter((e) => e.record?.id === contactId);
      return all.length > 0 ? all : null;
    }, 'the workflow starting for Ada', 30_000).catch(() => []);
    await pass(h, 60_000);
    const again = (await allEnrollments(h, expect, wf.id)).filter((e) => e.record?.id === contactId);
    expect.equal([started.length, again.length], [1, 1], 'the workflow starts once for Ada');
  },

  'reputation.video-testimonial.ac8': async ({ h, expect }) => {
    const { out } = await asked(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await call(birch, M.TestimonialGet, { id: out.testimonial.id });
    refused(expect, theirs, 'not_found', "Birch's Admin opening Acme's testimonial by id");
    expect.equal(theirs, await call(birch, M.TestimonialGet, { id: MISSING }), 'exactly as for an id that never existed');
  },
} satisfies Bindings;
