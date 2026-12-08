// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { CAST_SENDER, MARKETING_TOOLS, SENDER_TOOLS, marketingReady, sender } from '../_support/email.ts';
import { TEXTED_TOOLS, texted } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, DAY, HOUR, M, MINUTE, SAM, SMS_TOOLS, ada, asLacking, bob, call, done, forbidden, mentions, pageSlug, pass, readyToAsk, refused, requestSlug, rest, undoLast, visitor } from './helpers.ts';
import { PLAIN_CHANNEL, RequestSettingsUpdate, Send, mailsTo, plainRequests, requestSettings, requestSettingsNow, requestsOf, send, settingsRowId, textsTo } from './support-a.ts';

const ASK = [...SMS_TOOLS, 'review-sources.list', 'review-sources.connect'];
const LIST = ['review-requests.list'];

export const uses: BindingFile['uses'] = {
  'reputation.request-timing.ac1': ASK,
  'reputation.request-timing.ac2': [...ASK, ...SENDER_TOOLS, ...MARKETING_TOOLS],
  'reputation.request-timing.ac3': [...ASK, 'review-pages.publish', 'review-pages.get', 'review-pages.click'],
  'reputation.request-timing.ac4': [...ASK, ...LIST],
  'reputation.request-timing.ac5': [],
  'reputation.request-timing.ac6': [],
  'reputation.request-timing.ac7': ['activity-log.undo'],
  'reputation.request-timing.ac8': [...ASK, ...TEXTED_TOOLS, ...LIST],
  'reputation.request-timing.ac9': [],
};

const TEMPLATE_WORDS = 'Thank you for visiting Acme today. Tell us how we did:';

export default {
  'reputation.request-timing.ac1': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    await plainRequests(h, expect);
    try {
      await requestSettings(h, expect, {
        sms: { enabled: true, delay: { value: 2, unit: 'hours' }, templates: [{ name: 'Older words', body: 'Please review us: {{link}}' }, { name: 'After a visit', body: `${TEMPLATE_WORDS} {{link}}`, live: true }] },
      });
      const a = await ada(h, expect);
      const mark = h.fakes.sms.sent.length;
      const out = await send(h, expect, { contactId: a.id, channel: 'sms' });
      expect.equal(out.status, 'sent', `the request is made (${out.statusDetail ?? ''})`);
      await pass(h, 2 * HOUR - 5 * MINUTE);
      expect.equal(textsTo(h, mark, a.phone).length, 0, 'nothing reaches Ada for 2 hours');
      await pass(h, 10 * MINUTE);
      const texts = textsTo(h, mark, a.phone);
      expect.equal(texts.length, 1, 'then one text reaches her');
      expect.ok(texts[0]?.body.includes(TEMPLATE_WORDS) === true, `with the live template's words (${texts[0]?.body ?? ''})`);
      expect.ok(texts[0]?.body.includes(out.request?.link ?? '-') === true, 'and her link');
    } finally {
      await plainRequests(h, expect);
    }
  },

  'reputation.request-timing.ac2': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    await sender(h, expect);
    await marketingReady(h, expect);
    await plainRequests(h, expect);
    try {
      await requestSettings(h, expect, { email: { enabled: true, repeat: { every: 1, unit: 'days' }, maxRetries: 2, sender: CAST_SENDER } });
      const b = await bob(h, expect);
      const mark = h.fakes.email.sent.length;
      const out = await send(h, expect, { contactId: b.id, channel: 'email' });
      expect.equal(out.status, 'sent', `the request is sent (${out.statusDetail ?? ''})`);
      const count = () => mailsTo(h, mark, b.email).length;
      expect.equal(count(), 1, 'Bob gets the first email');
      await pass(h, DAY - HOUR);
      expect.equal(count(), 1, 'no repeat before a day has passed');
      await pass(h, 2 * HOUR);
      expect.equal(count(), 2, 'the first repeat a day later');
      await pass(h, DAY - 2 * HOUR);
      expect.equal(count(), 2, 'no second repeat before another day has passed');
      await pass(h, 2 * HOUR);
      expect.equal(count(), 3, 'the second repeat a day after the first');
      await pass(h, 4 * DAY);
      expect.equal(count(), 3, 'and then nothing: exactly 2 repeats');
    } finally {
      await plainRequests(h, expect);
    }
  },

  'reputation.request-timing.ac3': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    await done(expect, rest(h, ADMIN), M.PagePublish, {}, 'publishing the review page');
    await plainRequests(h, expect);
    try {
      await requestSettings(h, expect, { sms: { enabled: true, repeat: { every: 1, unit: 'days' }, maxRetries: 3 } });
      const a = await ada(h, expect);
      const mark = h.fakes.sms.sent.length;
      const out = await send(h, expect, { contactId: a.id, channel: 'sms' });
      const link = out.request?.link ?? '';
      expect.equal(textsTo(h, mark, a.phone).length, 1, 'the request reaches Ada');
      await pass(h, DAY + 10 * MINUTE);
      expect.equal(textsTo(h, mark, a.phone).length, 2, 'the first repeat reaches her a day later');
      const page = await done(expect, visitor(h), M.PageGet, { page: pageSlug(link), request: requestSlug(link) }, 'Ada opening her link');
      const site = page.sites[0];
      expect.ok(site !== undefined, 'the page offers a site');
      await done(expect, visitor(h), M.PageClick, { page: pageSlug(link), request: requestSlug(link), sourceId: site?.sourceId ?? '' }, 'Ada clicking through to the site');
      const clicked = h.fakes.sms.sent.length;
      await pass(h, 4 * DAY);
      expect.equal(textsTo(h, clicked, a.phone).length, 0, 'no further repeat reaches her');
    } finally {
      await plainRequests(h, expect);
    }
  },

  'reputation.request-timing.ac4': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    await plainRequests(h, expect);
    try {
      await requestSettings(h, expect, { whatsapp: { enabled: false } });
      const a = await ada(h, expect);
      const mark = h.fakes.sms.sent.length;
      const message = refused(expect, await call(rest(h, SAM), Send, { contactId: a.id, channel: 'whatsapp' }), 'invalid_input', 'Sam asking Ada for a review by WhatsApp');
      mentions(expect, message, ['WhatsApp', 'off', 'settings'], 'it says WhatsApp requests are off and where to switch them on');
      expect.equal((await requestsOf(h, expect, { contactId: a.id })).length, 0, 'no request is made');
      expect.equal(textsTo(h, mark, a.phone).length, 0, 'and nothing is sent');
    } finally {
      await plainRequests(h, expect);
    }
  },

  'reputation.request-timing.ac6': async ({ h, expect }) => {
    await plainRequests(h, expect);
    const before = await requestSettingsNow(h, expect);
    await asLacking(h, 'reputation', ['manage-settings'], async (d) => forbidden(expect, await call(d, RequestSettingsUpdate, { sms: { delay: { value: 3, unit: 'hours' } } }), 'changing the text wait'));
    expect.equal((await requestSettingsNow(h, expect)).sms, before.sms, 'nothing is saved');
  },

  'reputation.request-timing.ac7': async ({ h, expect }) => {
    await plainRequests(h, expect);
    await requestSettings(h, expect, { email: { repeat: { every: 3, unit: 'days' }, maxRetries: 2 } });
    const before = (await requestSettingsNow(h, expect)).email;
    try {
      await requestSettings(h, expect, { email: { repeat: { every: 1, unit: 'days' }, maxRetries: 5 } });
      await pass(h, MINUTE);
      await undoLast(h, expect, rest(h, ADMIN), await settingsRowId(h), 'undoing the change to the email repeat');
      expect.equal((await requestSettingsNow(h, expect)).email, before, 'the email settings are as before');
    } finally {
      await plainRequests(h, expect);
    }
  },

  'reputation.request-timing.ac9': async ({ h, expect }) => {
    await plainRequests(h, expect);
    await plainRequests(h, expect, 'Birch');
    try {
      await requestSettings(h, expect, { sms: { delay: { value: 2, unit: 'hours' } } });
      const acme = await requestSettingsNow(h, expect);
      const read = await requestSettingsNow(h, expect, BIRCH_ADMIN, 'Birch');
      expect.equal(read.sms.delay, PLAIN_CHANNEL.delay, "Birch shows its own text wait, not Acme's 2 hours");
      const changed = await requestSettings(h, expect, { sms: { delay: { value: 30, unit: 'minutes' } } }, BIRCH_ADMIN, 'Birch');
      expect.equal(changed.sms.delay, { value: 30, unit: 'minutes' }, "Birch's change is Birch's");
      expect.equal(await requestSettingsNow(h, expect), acme, "Acme's settings are unchanged");
    } finally {
      await plainRequests(h, expect, 'Birch');
      await plainRequests(h, expect);
    }
  },

  'reputation.request-timing.ac5': async ({ h, expect }) => {
    await plainRequests(h, expect);
    const before = await requestSettingsNow(h, expect);
    const outcome = await call(rest(h, ADMIN), RequestSettingsUpdate, {
      sms: {
        templates: [
          { name: 'Thanks', body: 'Thanks for coming in! {{link}}', live: true },
          { name: 'Quick ask', body: 'Have a minute for a review? {{link}}', live: true },
        ],
      },
    });
    const message = refused(expect, outcome, 'invalid_input', 'marking two text templates live');
    mentions(expect, message, ['one', 'live'], 'it says one template is live at a time');
    expect.equal((await requestSettingsNow(h, expect)).sms, before.sms, 'the settings are unchanged');
  },

  'reputation.request-timing.ac8': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    await plainRequests(h, expect);
    try {
      await requestSettings(h, expect, { sms: { enabled: true, delay: { value: 2, unit: 'hours' } } });
      const a = await ada(h, expect);
      const mark = h.fakes.sms.sent.length;
      const out = await send(h, expect, { contactId: a.id, channel: 'sms' });
      const link = out.request?.link ?? '-';
      await pass(h, 30 * MINUTE);
      await texted(h, expect, { id: a.id, phone: a.phone ?? null }, 'STOP');
      await pass(h, 2 * HOUR);
      expect.equal(textsTo(h, mark, a.phone).filter((m) => m.body.includes(link)).length, 0, 'nothing is sent to her');
      const mine = (await requestsOf(h, expect, { contactId: a.id })).find((r) => r.id === out.request?.id);
      expect.equal(mine?.status, 'blocked', `the request shows it was not sent (${JSON.stringify(mine ?? null).slice(0, 300)})`);
      expect.ok(/opt|stop|consent|unsubscri|withdr/i.test(mine?.statusDetail ?? ''), `and why (${mine?.statusDetail ?? 'no reason'})`);
    } finally {
      await plainRequests(h, expect);
    }
  },
} satisfies Bindings;
