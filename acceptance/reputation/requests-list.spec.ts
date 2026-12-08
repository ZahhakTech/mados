// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { CAST_SENDER, MARKETING_TOOLS, SENDER_TOOLS, marketingReady, sender } from '../_support/email.ts';
import { ADMIN, BIRCH_ADMIN, KIM, M, MINUTE, SAM, SMS_TOOLS, ada, asLacking, bob, call, connectSite, done, fakeSite, fifteenMinutes, forbidden, lacking, mentions, now, number, onlyNewSites, pageSlug, readyToAsk, refused, requestSlug, rest, visitor, withRole } from './helpers.ts';
import { Requests, plainRequests, requestSettings, requestsOf, send } from './support-a.ts';

const ASK = [...SMS_TOOLS, 'review-sources.list', 'review-sources.connect', 'review-requests.settings.update'];

export const uses: BindingFile['uses'] = {
  'reputation.requests.list.ac1': [...ASK, ...SENDER_TOOLS, ...MARKETING_TOOLS],
  'reputation.requests.list.ac2': [...ASK, ...SENDER_TOOLS, ...MARKETING_TOOLS],
  'reputation.requests.list.ac3': [...ASK, 'review-sources.disconnect', 'review-pages.publish', 'review-pages.get', 'review-pages.click'],
  'reputation.requests.list.ac4': ASK,
  'reputation.requests.list.ac5': [],
  'reputation.requests.list.ac6': ASK,
  'reputation.requests.list.ac7': ASK,
};

async function bothWays(h: Parameters<typeof readyToAsk>[0], expect: Parameters<typeof readyToAsk>[1]): Promise<void> {
  await readyToAsk(h, expect);
  await sender(h, expect);
  await marketingReady(h, expect);
  await plainRequests(h, expect);
  await requestSettings(h, expect, { email: { sender: CAST_SENDER } });
}

export default {
  'reputation.requests.list.ac1': async ({ h, expect }) => {
    await bothWays(h, expect);
    const a = await ada(h, expect);
    const b = await bob(h, expect);
    const byText = await send(h, expect, { contactId: a.id, channel: 'sms' });
    const byEmail = await send(h, expect, { contactId: b.id, channel: 'email' });
    const listed = await requestsOf(h, expect, {}, SAM);
    const ada_ = listed.find((r) => r.id === byText.request?.id);
    const bob_ = listed.find((r) => r.id === byEmail.request?.id);
    expect.equal(ada_?.contact, { name: 'Ada Lovelace', email: a.email, phone: a.phone }, "Ada's request names her, her email and her phone");
    expect.equal(bob_?.contact, { name: 'Bob', email: b.email, phone: b.phone }, "Bob's names his");
    expect.equal([ada_?.channel, bob_?.channel], ['sms', 'email'], 'each says the way it went');
    for (const r of [ada_, bob_]) expect.ok(Math.abs(Date.parse(r?.sentAt ?? '') - now(h)) < 5 * MINUTE, `each says when (${r?.sentAt ?? 'none'})`);
    expect.equal([ada_?.status, bob_?.status], ['sent', 'sent'], 'and that each was sent');
  },

  'reputation.requests.list.ac2': async ({ h, expect }) => {
    await bothWays(h, expect);
    const a = await ada(h, expect);
    const b = await bob(h, expect);
    const adas = await send(h, expect, { contactId: a.id, channel: 'sms' });
    const bobs = await send(h, expect, { contactId: b.id, channel: 'email' });
    const part = (b.email ?? '').split('@')[0] ?? '';
    const found = await requestsOf(h, expect, { query: part }, SAM);
    expect.equal(found.map((r) => r.id), [bobs.request?.id], `the search for "${part}" shows only Bob's`);
    const texts = await requestsOf(h, expect, { channel: 'sms' }, SAM);
    expect.ok(texts.some((r) => r.id === adas.request?.id), "the filter by text shows Ada's");
    expect.ok(texts.every((r) => r.channel === 'sms' && r.contact?.name === 'Ada Lovelace'), `and only Ada's (${JSON.stringify(texts.map((r) => r.contact?.name))})`);
  },

  'reputation.requests.list.ac4': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    await plainRequests(h, expect);
    await send(h, expect, { contactId: (await ada(h, expect)).id, channel: 'sms' });
    await asLacking(h, 'reputation', ['view'], async (d) => forbidden(expect, await call(d, Requests, {}), 'listing requests'));
  },

  'reputation.requests.list.ac5': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, SAM), Requests, { progress: 'archived' }), 'invalid_input', 'filtering by a state that does not exist', 'progress');
    mentions(expect, message, ['waiting', 'clicked', 'reviewed'], 'it names the states the filter takes');
  },

  'reputation.requests.list.ac6': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    await plainRequests(h, expect);
    const a = await ada(h, expect);
    await send(h, expect, { contactId: a.id, channel: 'sms' });
    const acme = new Set((await requestsOf(h, expect)).map((r) => r.id));
    const searched = await requestsOf(h, expect, { query: a.phone ?? '' }, BIRCH_ADMIN, 'Birch');
    const all = await requestsOf(h, expect, {}, BIRCH_ADMIN, 'Birch');
    expect.equal([...searched, ...all].filter((r) => acme.has(r.id) || r.contactId === a.id).length, 0, "none of Acme's requests show to Birch's Admin");
  },

  'reputation.requests.list.ac7': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    await plainRequests(h, expect);
    const a = await ada(h, expect);
    const sent = await send(h, expect, { contactId: a.id, channel: 'sms' });
    expect.ok((await requestsOf(h, expect)).some((r) => r.id === sent.request?.id), 'the request is there, to Acme\'s Admin');
    const seen = await withRole(h, KIM, { ...lacking('reputation', []), onlyAssigned: true }, async () => requestsOf(h, expect, {}, KIM));
    expect.ok(!seen.some((r) => r.id === sent.request?.id || r.contactId === a.id), 'that request does not show to Kim');
  },

  'reputation.requests.list.ac3': async ({ h, expect }) => {
    await number(h, expect);
    await onlyNewSites(h, expect);
    await plainRequests(h, expect);
    const connected = await connectSite(h, expect, { name: 'Acme on Fake Reviews' });
    await done(expect, rest(h, ADMIN), M.PagePublish, {}, 'publishing the review page');
    const a = await ada(h, expect);
    const sent = await send(h, expect, { contactId: a.id, channel: 'sms' });
    const link = sent.request?.link ?? '';
    await done(expect, visitor(h), M.PageGet, { page: pageSlug(link), request: requestSlug(link) }, 'Ada opening her link');
    await done(expect, visitor(h), M.PageClick, { page: pageSlug(link), request: requestSlug(link), sourceId: connected.source.id }, 'Ada picking the site');
    fakeSite(h).leave(connected.ref, { rating: 5, body: 'Lovely people, thank you.', author: 'Ada Lovelace' });
    await fifteenMinutes(h);
    const mine = (await requestsOf(h, expect, { contactId: a.id }, SAM)).find((r) => r.id === sent.request?.id);
    expect.ok(mine?.reviewId !== null && mine?.reviewId !== undefined, `the list shows Ada's request as reviewed (${JSON.stringify(mine ?? null).slice(0, 300)})`);
    const reviewed = await requestsOf(h, expect, { progress: 'reviewed' }, SAM);
    expect.ok(reviewed.some((r) => r.id === sent.request?.id), 'the filter for reviewed shows it');
    const clicked = await requestsOf(h, expect, { progress: 'clicked' }, SAM);
    expect.ok(!clicked.some((r) => r.id === sent.request?.id), 'the filter for clicked no longer counts it as only clicked');
  },
} satisfies Bindings;
