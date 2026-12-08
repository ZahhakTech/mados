// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import * as R from '../contracts/records.ts';
import { texted } from '../_support/messaging.ts';
import { waits } from '../_support/platform.ts';
import { chain, run, stepLog, type Step } from '../_support/workflows.ts';
import { live } from '../_support/workflows.ts';
import {
  ADMIN,
  BIRCH_ADMIN,
  DAY,
  M,
  OWNER,
  SAM,
  SEND_LIMIT_TOOLS,
  SMS_TOOLS,
  ada,
  asLacking,
  ask,
  assistantOf,
  bob,
  call,
  connectSite,
  done,
  ident,
  lastEntry,
  mentions,
  now,
  number,
  readyToAsk,
  onlyNewSites,
  pass,
  refused,
  rest,
  smsTo,
  withSendLimit,
} from './helpers.ts';
import { askDialogDraftWarning, askDialogNoPhoneNeverReady, askDialogOneChannelChoice } from './screens.ts';

const BASE = [...SMS_TOOLS];

export const uses: BindingFile['uses'] = {
  'reputation.review-request.send.ac1': [...BASE, 'records.timeline.list'],
  'reputation.review-request.send.ac2': BASE,
  'reputation.review-request.send.ac3': BASE,
  'reputation.review-request.send.ac4': [...BASE, 'conversations.list', 'conversations.messages.list'],
  'reputation.review-request.send.ac5': [...BASE, 'review-sources.connect', 'review-sources.list', 'review-sources.disconnect'],
  'reputation.review-request.send.ac6': [...BASE, 'workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get'],
  'reputation.review-request.send.ac7': BASE,
  'reputation.review-request.send.ac8': [...BASE, ...SEND_LIMIT_TOOLS],
  'reputation.review-request.send.ac9': BASE,
  'reputation.review-request.send.ac10': [],
  'reputation.review-request.send.ac11': [...SMS_TOOLS, 'review-requests.settings.get', 'contacts.create'],
  'reputation.review-request.send.ac12': ['review-sources.list', 'review-requests.settings.get', 'contacts.create', 'review-pages.get', 'review-pages.publish', 'review-sources.connect'],
};

const sentSms = (h: Parameters<typeof smsTo>[0]) => h.fakes.sms.sent.length;

export const pending: BindingFile['pending'] = {};

export default {
  'reputation.review-request.send.ac1': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    const a = await ada(h, expect);
    const mark = sentSms(h);
    const out = await ask(h, expect, a.id);
    expect.equal(out.status, 'sent', `the request is sent (${out.statusDetail ?? ''})`);
    const texts = smsTo(h, mark, a.phone ?? '');
    expect.equal(texts.length, 1, 'the fake SMS provider holds one SMS to Ada');
    expect.ok(texts[0]?.body.includes(out.request?.link ?? '-'), `with her tracked link (${texts[0]?.body ?? ''})`);
    const timeline = expect.done<{ entries: { type: string; refId: string | null }[] }>(await call(rest(h, SAM), R.TimelineList, { recordId: a.id, types: ['review-request'] }), "reading Ada's timeline");
    expect.ok(timeline.entries.some((e) => e.type === 'review-request' && e.refId === out.request?.id), 'her timeline shows the request');
  },

  'reputation.review-request.send.ac2': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    const a = await ada(h, expect);
    const mark = sentSms(h);
    await asLacking(h, 'reputation', ['send'], async (d) => refused(expect, await call(d, M.RequestSend, { contactId: a.id, channel: 'sms' }), 'forbidden', 'sending a review request'));
    expect.equal(smsTo(h, mark, a.phone ?? '').length, 0, 'nothing is sent');
  },

  'reputation.review-request.send.ac3': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    const a = await ada(h, expect);
    const first = await ask(h, expect, a.id);
    expect.equal(first.status, 'sent', 'the first request goes');
    const day = new Date(now(h)).toISOString().slice(0, 10);
    await pass(h, 10 * DAY);
    const mark = sentSms(h);
    const again = await ask(h, expect, a.id);
    expect.equal(again.status, 'skipped', 'another request is skipped');
    mentions(expect, again.statusDetail ?? '', [day], 'with the reason and the date of the last request');
    expect.equal(smsTo(h, mark, a.phone ?? '').length, 0, 'nothing is sent');
  },

  'reputation.review-request.send.ac4': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    const a = await ada(h, expect);
    await texted(h, expect, { id: a.id, phone: a.phone ?? null }, 'STOP');
    const mark = sentSms(h);
    const out = await ask(h, expect, a.id);
    expect.equal(out.status, 'blocked', 'the request is blocked');
    expect.ok(/opt|stop|consent|unsubscrib/i.test(out.statusDetail ?? ''), `with the opt-out reason (${out.statusDetail ?? ''})`);
    expect.equal(smsTo(h, mark, a.phone ?? '').length, 0, 'nothing reaches Ada');
  },

  'reputation.review-request.send.ac5': async ({ h, expect }) => {
    await number(h, expect);
    await onlyNewSites(h, expect);
    const one = await connectSite(h, expect, { name: 'Half one' });
    const two = await connectSite(h, expect, { name: 'Half two' });
    await done(expect, rest(h, ADMIN), M.SettingsUpdate, { shares: { [one.source.id]: 50, [two.source.id]: 50 } }, 'setting each site to half the requests');
    const owner = rest(h, OWNER);
    const sources: (string | null)[] = [];
    for (let i = 0; i < 10; i++) {
      const c = await done(expect, owner, C.ContactCreate, { firstName: `Guest${i}`, phone: ident(h, `+120255501${String(i).padStart(2, '0')}`) }, `adding Contact ${i}`);
      const out = await ask(h, expect, c.id, rest(h, ADMIN));
      expect.equal(out.status, 'sent', `request ${i} goes (${out.statusDetail ?? ''})`);
      sources.push(out.request?.sourceId ?? null);
    }
    expect.equal([sources.filter((s) => s === one.source.id).length, sources.filter((s) => s === two.source.id).length], [5, 5], '5 links point to each site');
  },

  'reputation.review-request.send.ac6': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    const b = await bob(h, expect);
    const step = { id: 'askreview', kind: 'review-request', channel: 'sms' } as unknown as Step;
    const workflow = await live(h, expect, `Ask for a review ${Date.now()}`, chain([], [step]), { who: ADMIN });
    const mark = sentSms(h);
    const e = await run(h, expect, workflow.id, b.id, { who: ADMIN });
    stepLog(expect, e, 'askreview', "the workflow's history shows the step");
    expect.equal(smsTo(h, mark, b.phone ?? '').length, 1, 'Bob gets one review request');
  },

  'reputation.review-request.send.ac7': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    const a = await ada(h, expect);
    const { driver, grantId } = assistantOf(h);
    const mark = sentSms(h);
    const out = await ask(h, expect, a.id, driver);
    expect.equal(out.status, 'sent', 'the request is sent without approval');
    expect.equal(smsTo(h, mark, a.phone ?? '').length, 1, 'Ada gets it');
    const last = await lastEntry(h, out.request?.id ?? '');
    expect.equal([last.principalKind, last.principalId, last.onBehalfOf], ['connected-assistant', grantId, h.world.user(SAM).id], 'the Activity log names the assistant and the User who gave the Grant');
  },

  'reputation.review-request.send.ac8': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    const b = await bob(h, expect);
    await withSendLimit(h, expect, async () => {
      const { driver } = assistantOf(h);
      const mark = sentSms(h);
      waits(expect, await call(driver, M.RequestSend, { contactId: b.id, channel: 'sms' }), 'the assistant asking Bob for a review under the Send limit');
      expect.equal(smsTo(h, mark, b.phone ?? '').length, 0, 'nothing goes before a person approves');
    });
  },

  'reputation.review-request.send.ac9': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    const a = await ada(h, expect);
    const mark = sentSms(h);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.RequestSend, { contactId: a.id, channel: 'sms' }), 'not_found', "Birch's Admin sending a review request to Ada's id");
    expect.equal(smsTo(h, mark, a.phone ?? '').length, 0, 'nothing is sent');
  },
  'reputation.review-request.send.ac10': askDialogOneChannelChoice,
  'reputation.review-request.send.ac11': askDialogNoPhoneNeverReady,
  'reputation.review-request.send.ac12': askDialogDraftWarning,
} satisfies Bindings;

export const failing: Bindings = {};
