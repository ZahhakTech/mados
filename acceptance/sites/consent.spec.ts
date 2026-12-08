// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as CS from '../contracts/consent.ts';
import { ada, bob, cast } from '../_support/steps.ts';
import {
  NEW_YORK, PARIS, S, USER, VIEW_ONLY, addressOf, asKim, call, data, done, form, forbiddenEach, getProject, mentions, placeForm, publish, publishForm, refused, rest,
  siteWith, submit, visitor, visitorFrom, type Form, type Live, type Project,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.projects.publish', 'sites.code.update', 'sites.visitor.banner', 'sites.visitor.consent'];
const FORMS = ['sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'sites.projects.create', 'sites.pages.update', 'sites.projects.publish', 'consent.list', 'sending-businesses.list', 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'sites.tracking.consent.ac1': BASE,
  'sites.tracking.consent.ac2': BASE,
  'sites.tracking.consent.ac3': BASE,
  'sites.tracking.consent.ac4': BASE,
  'sites.tracking.consent.ac5': BASE,
  'sites.tracking.consent.ac6': BASE,
  'sites.form.consent.ac1': FORMS,
  'sites.form.consent.ac2': FORMS,
  'sites.form.consent.ac3': FORMS,
  'sites.form.consent.ac4': FORMS,
  'sites.form.consent.ac5': [...FORMS, 'consent.withdraw', 'consent.check'],
  'sites.form.consent.ac6': [...FORMS, 'sites.surveys.create', 'sending-businesses.update'],
  'sites.form.consent.ac7': [...FORMS, 'consent-settings.update', 'conversations.send'],
};

type Banner = { show: boolean; scripts: { name: string; purpose: string | null; loads: string }[]; optOutLink: boolean; choice: Record<string, boolean> | null };

const PIXEL = { name: 'Ads pixel', placement: 'head' as const, code: "window.adsPixel = 'loaded';", purpose: 'marketing' as const, tracking: true };
const CHAT = { name: 'Chat', placement: 'body' as const, code: "window.chatLoaded = true;", purpose: 'necessary' as const, tracking: false };
const ANALYTICS = { name: 'Analytics', placement: 'head' as const, code: "window.analyticsLoaded = true;", purpose: 'analytics' as const, tracking: true };

async function siteWithScripts(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], scripts: (typeof PIXEL | typeof CHAT | typeof ANALYTICS)[], regions?: Record<string, 'ask' | 'notice' | 'off'>): Promise<Project & { live: Live }> {
  const site = await siteWith(h, expect, 'Acme home', ['/', '/about']);
  await done(expect, rest(h, USER), S.CodeUpdate, { projectId: site.id, scripts }, 'adding the scripts');
  if (regions) await done(expect, rest(h, USER), S.ConsentBannerUpdate, { projectId: site.id, regions }, 'setting the banner');
  return publish(h, expect, await getProject(h, expect, site.id));
}

const loads = (b: Banner, name: string) => b.scripts.find((s) => s.name === name)?.loads;

async function sender(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) {
  const list = await done(expect, rest(h, 'Acme Admin'), CS.SendingBusinessList, {}, "reading Acme's Sending business");
  const own = list.sendingBusinesses[0];
  if (!own) throw new Error('Acme has no Sending business');
  return own;
}

const wordingFor = (business: string) => `Yes, ${business} may text me offers. Reply STOP to opt out.`;

async function consentForm(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], channel: 'sms' | 'email' = 'sms'): Promise<{ quote: Form; page: string; wording: string }> {
  const business = await sender(h, expect);
  const wording = channel === 'sms' ? wordingFor(business.name) : `Yes, ${business.name} may email me offers.`;
  const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', [
    { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
    { key: 'phone', label: 'Phone', type: 'phone', mapTo: 'contact.phone' },
    { key: 'marketing', label: 'Offers', type: 'consent', consent: { channel, purpose: 'marketing', wording } },
  ]));
  const site = await placeForm(h, expect, await siteWith(h, expect, 'Acme home', ['/']), quote.id);
  return { quote, page: addressOf(await publish(h, expect, site)), wording };
}

const ledger = async (h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], contactId: string) => done(expect, rest(h, 'Acme Admin'), CS.ConsentList, { contactId, limit: 200 }, 'reading the consent ledger');

export default {
  'sites.tracking.consent.ac1': async ({ h, expect }) => {
    const site = await siteWithScripts(h, expect, [PIXEL, CHAT]);
    const paris = visitorFrom(h, PARIS);
    const first = data<Banner>(await call(paris.driver, S.VisitorBanner, { url: addressOf(site) }), 'the visitor from Paris opening the site');
    expect.equal(first.show, true, 'the banner shows');
    expect.equal(loads(first, 'Chat'), 'now', 'the chat loads at once');
    expect.equal(loads(first, 'Ads pixel'), 'after-consent', 'the pixel waits');
    const choice = await done(expect, paris.driver, S.VisitorConsent, { url: addressOf(site), choices: { necessary: true, preferences: false, analytics: false, marketing: true } }, 'accepting marketing');
    const after = data<Banner>(await call(paris.driver, S.VisitorBanner, { url: addressOf(site), visitorToken: choice.visitorToken }), 'the next page');
    expect.equal(loads(after, 'Ads pixel'), 'now', 'the pixel loads only after the visitor accepts marketing');
  },
  'sites.tracking.consent.ac2': async ({ h, expect }) => {
    const site = await siteWithScripts(h, expect, [PIXEL, CHAT]);
    const paris = visitorFrom(h, PARIS);
    const choice = await done(expect, paris.driver, S.VisitorConsent, { url: addressOf(site), choices: { necessary: true, preferences: false, analytics: false, marketing: false } }, 'declining marketing');
    for (const path of ['/', '/about']) {
      const banner = data<Banner>(await call(paris.driver, S.VisitorBanner, { url: addressOf(site, path), visitorToken: choice.visitorToken }), `browsing ${path}`);
      expect.ok(loads(banner, 'Ads pixel') !== 'now', `the pixel never loads on ${path}`);
      expect.equal(loads(banner, 'Chat'), 'now', 'the site works');
      expect.equal(banner.optOutLink, true, 'the footer link is there');
      expect.equal(banner.choice?.['marketing'], false, 'the footer link shows the banner again with their earlier choice');
    }
  },
  'sites.tracking.consent.ac3': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/']);
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.ConsentBannerUpdate, { projectId: site.id, wording: 'We use cookies.' }), "changing the banner's wording"));
  },
  'sites.tracking.consent.ac4': async ({ h, expect }) => {
    const site = await publish(h, expect, await siteWith(h, expect, 'Acme home', ['/']));
    await done(expect, rest(h, USER), S.CodeUpdate, { projectId: site.id, scripts: [{ name: 'Tracker', placement: 'head', code: 'window.t = 1;', tracking: true }] }, 'adding a tracking script with no purpose');
    const message = refused(expect, await call(rest(h, USER), S.ProjectPublish, { id: site.id }), 'invalid_input', 'publishing it', 'id');
    mentions(expect, message, ['purpose'], 'every tracking script needs a purpose before it can be published');
  },
  'sites.tracking.consent.ac5': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/']);
    await done(expect, rest(h, USER), S.ConsentBannerUpdate, { projectId: site.id, regions: { eu: 'ask' } }, 'the banner on for EU visitors');
    const message = refused(expect, await call(rest(h, USER), S.ConsentBannerUpdate, { projectId: site.id, regions: { eu: 'off' } }), 'invalid_input', 'turning it off for EU visitors', 'regions.eu');
    mentions(expect, message, ['consent'], 'the legal floor keeps the banner on');
  },
  'sites.tracking.consent.ac6': async ({ h, expect }) => {
    const site = await siteWithScripts(h, expect, [ANALYTICS, CHAT], { eu: 'ask', uk: 'ask', us: 'notice', other: 'notice' });
    const banner = data<Banner>(await call(visitorFrom(h, NEW_YORK).driver, S.VisitorBanner, { url: addressOf(site) }), 'a visitor from the US opening the site');
    expect.equal(banner.show, false, 'no banner asks');
    expect.equal(loads(banner, 'Analytics'), 'now', 'analytics load without asking');
    expect.equal(banner.optOutLink, true, 'the footer still offers a link to opt out');
  },

  'sites.form.consent.ac1': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const { quote, page, wording } = await consentForm(h, expect);
    const business = await sender(h, expect);
    expect.done(await submit(visitor(h), quote.id, { email: b.email, phone: b.phone, marketing: true }, { pageUrl: page }), 'Bob ticking the box and submitting');
    const entry = (await ledger(h, expect, b.id)).entries.find((e) => e.kind === 'consent' && e.channel === 'sms' && e.purpose === 'marketing');
    expect.ok(entry !== undefined, "the ledger holds Bob's marketing SMS consent");
    expect.equal([entry?.sendingBusinessId, entry?.wording, entry?.evidence.pageUrl], [business.id, wording, page], "for Acme's Sending business, with the exact wording shown and the page");
    expect.ok(JSON.stringify(entry?.destination ?? '').includes(b.phone ?? '?') && typeof entry?.at.at === 'string', 'with the time and his phone');
  },
  'sites.form.consent.ac2': async ({ h, expect }) => {
    const { quote, page } = await consentForm(h, expect);
    const cyEmail = `cy.${Date.now()}@example.com`;
    const sent = data<{ submissionId: string | null }>(await submit(visitor(h), quote.id, { email: cyEmail, marketing: false }, { pageUrl: page }), 'Cy submitting without ticking');
    const contactId = (await done(expect, rest(h, USER), S.SubmissionGet, { id: sent.submissionId ?? '' }, 'reading the submission')).contactId;
    expect.ok(contactId !== null, "Cy's Contact is saved");
    expect.equal((await ledger(h, expect, contactId ?? '')).entries.filter((e) => e.kind === 'consent').length, 0, 'no consent is recorded');
  },
  'sites.form.consent.ac3': async ({ h, expect }) => {
    const business = await sender(h, expect);
    const quote = await form(h, expect, 'Quote request', [{ key: 'marketing', label: 'Offers', type: 'consent', consent: { channel: 'sms', purpose: 'marketing', wording: wordingFor(business.name) } }]);
    refused(expect, await call(rest(h, USER), S.FormUpdate, { id: quote.id, fields: [{ key: 'marketing', label: 'Offers', type: 'consent', consent: { channel: 'sms', purpose: 'marketing', wording: wordingFor(business.name), checkedByDefault: true } }] }), 'invalid_input', 'a box that starts ticked', 'fields.0.consent.checkedByDefault');
    refused(expect, await call(rest(h, USER), S.FormUpdate, { id: quote.id, fields: [{ key: 'marketing', label: 'Offers', type: 'consent', consent: { channel: 'sms', purpose: 'marketing', wording: 'Yes, you may text me offers.' } }] }), 'invalid_input', "wording without the Sending business's name", 'fields.0.consent.wording');
  },
  'sites.form.consent.ac4': async ({ h, expect }) => {
    const business = await sender(h, expect);
    const quote = await form(h, expect, 'Quote request', [{ key: 'marketing', label: 'Offers', type: 'consent', consent: { channel: 'sms', purpose: 'marketing', wording: wordingFor(business.name) } }]);
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.FormUpdate, { id: quote.id, fields: [{ key: 'marketing', label: 'Offers', type: 'consent', consent: { channel: 'sms', purpose: 'marketing', wording: `${wordingFor(business.name)} Thanks!` } }] }), 'changing the consent wording'));
  },
  'sites.form.consent.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, rest(h, 'Acme Admin'), CS.ConsentWithdraw, { contactId: a.id, kind: 'carrier-block', channel: 'sms', method: 'keyword', words: 'STOP', at: new Date(h.clock.now() - 30 * 86_400_000).toISOString() }, 'Ada texting STOP last month');
    const { quote, page } = await consentForm(h, expect);
    expect.done(await submit(visitor(h), quote.id, { email: a.email, phone: a.phone, marketing: true }, { pageUrl: page }), 'Ada ticking the box');
    const list = await ledger(h, expect, a.id);
    const fresh = list.entries.filter((e) => e.kind === 'consent' && e.channel === 'sms').at(-1);
    expect.ok(fresh !== undefined, 'the new consent is recorded');
    const decision = await done(expect, rest(h, 'Acme Admin'), CS.ConsentCheck, { contactId: a.id, channel: 'sms', purpose: 'marketing' }, 'checking SMS marketing to Ada');
    expect.equal(decision.allowed, false, 'the carrier block still holds');
    mentions(expect, `${fresh?.note ?? ''} ${decision.fix ?? ''}`, ['START'], 'the ledger notes that she must text START');
  },
  'sites.form.consent.ac6': async ({ h, expect }) => {
    const business = await sender(h, expect);
    const old = wordingFor(business.name);
    const field = { key: 'marketing', label: 'Offers', type: 'consent' as const, consent: { channel: 'sms' as const, purpose: 'marketing', wording: old } };
    const a = await form(h, expect, 'Quote request', [field]);
    const b = await form(h, expect, 'Call back', [field]);
    const c = await done(expect, rest(h, USER), S.SurveyCreate, { name: `Feedback ${Date.now()}`, fields: [field] }, 'a survey');
    await done(expect, rest(h, 'Acme Admin'), CS.SendingBusinessUpdate, { name: `${business.name} Group` }, "Acme changing its Sending business's name");
    try {
      const check = await done(expect, rest(h, USER), S.ConsentCheck, {}, 'running the consent check');
      for (const one of [a, b, c]) {
        const item = check.items.find((i) => i.id === one.id);
        expect.ok(item !== undefined && item.fix.length > 0, `'${one.name}' is listed with a fix`);
      }
      await done(expect, rest(h, USER), S.ConsentCheck, { fix: a.id }, 'applying one fix');
      expect.ok(!(await done(expect, rest(h, USER), S.ConsentCheck, {}, 'running it again')).items.some((i) => i.id === a.id), 'the fix updates its wording');
    } finally {
      await done(expect, rest(h, 'Acme Admin'), CS.SendingBusinessUpdate, { name: business.name }, 'putting the name back');
    }
  },
  'sites.form.consent.ac7': async ({ h, expect }) => {
    const b = await cast(h, expect, 'Bob');
    await done(expect, rest(h, 'Acme Admin'), CS.SettingsUpdate, { doubleOptIn: { email: { value: true } } }, 'turning on double opt-in for email');
    try {
      const { quote, page } = await consentForm(h, expect, 'email');
      const mark = h.fakes.email.sent.length;
      expect.done(await submit(visitor(h), quote.id, { email: b.email, marketing: true }, { pageUrl: page }), 'Bob ticking the email box');
      const waiting = (await ledger(h, expect, b.id)).entries.filter((e) => e.kind === 'consent' && e.channel === 'email').at(-1);
      expect.equal(waiting?.awaitingConfirmation, true, 'his consent waits for his confirmation');
      await h.engine?.settle();
      const mail = h.fakes.email.sent.slice(mark).find((m) => m.to.includes(b.email ?? '?'));
      const link = /https?:\/\/[^\s"'<>]+/.exec(`${mail?.html ?? ''} ${mail?.text ?? ''}`)?.[0];
      if (!link) throw new Error('no confirmation link reached Bob');
      await h.fetch(link, { method: 'GET', headers: {} });
      const counted = (await ledger(h, expect, b.id)).entries.filter((e) => e.kind === 'consent' && e.channel === 'email').at(-1);
      expect.equal(counted?.awaitingConfirmation, false, 'his email consent is recorded once he clicks the confirmation link');
    } finally {
      await done(expect, rest(h, 'Acme Admin'), CS.SettingsUpdate, { doubleOptIn: { email: { value: false } } }, 'turning double opt-in off again');
    }
  },
} satisfies Bindings;
