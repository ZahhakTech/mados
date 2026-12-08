// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as CT from '../contracts/contacts.ts';
import * as S from '../contracts/sites.ts';
import { calendar } from '../_support/calendars.ts';
import {
  acmeHome, addPage, addressOf, c, firstPage, form as siteForm, heading, noCookie, offAppHost, open, preview, publish, publishForm, savePage, section, submissions, web,
} from '../_support/sites.ts';
import {
  ADMIN, BRAND, KIM, LEE, M, MISSING, USER, asKim, asMissing, assistant, call, done, forbidden, gold, loggedBy, loggedByAssistant, member, named, portalHost, portalOf, refused, rest, undo, visitor, without,
  type SignedIn,
} from '../_support/memberships.ts';

const PARTS = ['sites.forms.create', 'sites.forms.update', 'calendars.create'];

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.courses.create', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.pages.open', 'memberships.pages.list',
  'sites.projects.create', 'sites.projects.get', 'sites.pages.update', 'sites.previews.create',
];

export const uses: BindingFile['uses'] = {
  'memberships.page.publish.ac1': [...BASE, 'memberships.entitlements.grant'],
  'memberships.page.publish.ac2': BASE,
  'memberships.page.publish.ac3': BASE,
  'memberships.page.publish.ac4': [...BASE, 'memberships.entitlements.grant', 'sites.files.write'],
  'memberships.page.publish.ac5': [...BASE, 'grants.create'],
  'memberships.page.publish.ac6': [...BASE, 'activity-log.undo'],
  'memberships.page.publish.ac7': [...BASE, 'sites.editor.open'],
  'memberships.page.publish.ac8': [...BASE, ...PARTS, 'memberships.entitlements.grant', 'sites.forms.submit', 'sites.submissions.list', 'contacts.get'],
  'memberships.page.publish.ac9': [...BASE, 'sites.projects.publish'],
  'memberships.page.publish.ac10': BASE,
  'memberships.page.publish.ac11': [...BASE, 'sites.pages.create', 'sites.projects.publish'],
};

const SECRET = 'Grandmother lemon tart, step by step';

async function recipes(h: Harness, expect: Expect, offerIds: readonly string[] = [], who = USER) {
  const site = await acmeHome(h, expect, { who });
  const page = firstPage(site);
  await savePage(h, expect, site, page.id, { document: web([section(heading('Recipes'), heading(SECRET))]) }, who);
  const made = await done(expect, rest(h, who), M.PagesCreate, { name: named('Recipes'), projectId: site.id, pageId: page.id, ...(offerIds.length ? { offerIds: [...offerIds] } : {}) }, "making the member page 'Recipes'");
  expect.equal([made.status, made.projectId, made.pageId], ['draft', site.id, page.id], 'a draft built in that page');
  return { site, page, made };
}

const PRICES = 'Prices for a private baking class';
const VIDEO = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const PLAYER_HOSTS = ['www.youtube-nocookie.com', 'player.vimeo.com'];
const GONE = 'This page link has expired or does not exist.';

function linkParts(url: string): { origin: string; prefix: string; token: string } {
  const at = new URL(url);
  const prefix = /^\/_ps\/member\/([a-f0-9]{48})/.exec(at.pathname);
  return { origin: at.origin, prefix: prefix?.[0] ?? '', token: prefix?.[1] ?? '' };
}

function frameAncestors(policy: string): string[] | null {
  const directive = policy.split(';').map((d) => d.trim()).find((d) => d.startsWith('frame-ancestors'));
  return directive === undefined ? null : directive.split(/\s+/).slice(1);
}

async function ownFramers(h: Harness): Promise<(source: string) => boolean> {
  const accountId = h.world.subAccount('Acme').accountId;
  const { rows } = await h.pools.migrator.query<{ host: string }>("SELECT host FROM identity.hosts WHERE account_id = $1 AND removed_at IS NULL AND kind IN ('app', 'portal')", [accountId]);
  const hosts = new Set(rows.map((r) => r.host));
  return (source) => source === 'http://127.0.0.1:*' || source === 'http://localhost:*' || (/^https?:\/\/[^/]+$/.test(source) && hosts.has(source.replace(/^https?:\/\//, '')));
}

function strangerHost(h: Harness): string {
  const accountId = h.world.subAccount('Acme').accountId;
  const other = h.world.brands.find((b) => b.accountId !== accountId);
  if (!other) throw new Error('the seed has no Brand of another Account');
  return other.host;
}

async function memberBrowser(h: Harness, m: SignedIn, slug: string): Promise<{ page: BrowserPage; players: { url: string; referer: string | null }[]; sends: { status: number; body: string }[] }> {
  const brandHost = h.world.brand(BRAND).host;
  const page = await (await h.browser()).page({ member: { contactId: m.contact.id, portal: slug, subject: m.subject }, subAccount: 'Acme', host: brandHost });
  await page.setViewportSize({ width: 1280, height: 1000 });
  const players: { url: string; referer: string | null }[] = [];
  const sends: { status: number; body: string }[] = [];
  await page.context().route(/^https:\/\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.host === brandHost && !url.pathname.startsWith('/sites/')) return route.fallback();
    if (PLAYER_HOSTS.includes(url.host)) {
      players.push({ url: url.href, referer: (await request.allHeaders())['referer'] ?? null });
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Player</title><p>The player plays here.</p>' });
    }
    const headers = new Headers(await request.allHeaders());
    headers.set('host', url.host);
    const body = request.postDataBuffer();
    try {
      const answer = await h.api.fetch(new Request(url.href, { method: request.method(), headers, ...(body === null ? {} : { body }) }));
      const bytes = Buffer.from(await answer.arrayBuffer());
      if (request.method() === 'POST' && url.pathname.endsWith('/sites/forms/submit')) sends.push({ status: answer.status, body: bytes.toString('utf8').slice(0, 300) });
      const kept: Record<string, string> = {};
      answer.headers.forEach((value, key) => {
        if (!['content-encoding', 'content-length', 'transfer-encoding'].includes(key)) kept[key] = value;
      });
      await route.fulfill({ status: answer.status, headers: kept, body: bytes });
    } catch (error) {
      if (!/disposed|has been closed|Target closed/i.test(String(error))) throw error;
    }
  });
  return { page, players, sends };
}

const shows = (locator: { waitFor(options: { state: 'visible'; timeout: number }): Promise<void> }, ms: number) =>
  locator.waitFor({ state: 'visible', timeout: ms }).then(
    () => true,
    () => false,
  );

async function wordsOf(where: { locator(selector: string): { innerText(options?: { timeout?: number }): Promise<string> } }, max = 400): Promise<string> {
  return (await where.locator('body').innerText({ timeout: 3_000 }).catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, max);
}

async function until(check: () => Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function onPortal(expect: Expect, page: BrowserPage, slug: string, pageId: string) {
  await page.goto(`/portal/${slug}/pages/${pageId}`);
  const element = page.locator('[data-testid="member-page-frame"]');
  expect.ok(await shows(element, 150_000), `the portal shows the member page in its frame (the portal shows: ${await wordsOf(page)})`);
  return { element, frame: page.frameLocator('[data-testid="member-page-frame"]') };
}

async function recipesWithParts(h: Harness, expect: Expect) {
  const { offer: g } = await gold(h, expect);
  const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
  const quote = await publishForm(h, expect, await siteForm(h, expect, named('Quote request'), [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }]));
  const tasting = await calendar(h, expect, named('Tasting session'));
  const booking = /^https?:\/\//.test(tasting.link) ? tasting.link : `https://${h.world.brand(BRAND).host}${tasting.link}`;
  const site = await acmeHome(h, expect);
  const page = firstPage(site);
  await savePage(h, expect, site, page.id, { document: web([section(heading('Recipes'), heading(SECRET)), c('video', { src: VIDEO, title: 'Lemon tart, step by step' }), c('calendar', { link: booking }), c('form', { formId: quote.id })]) });
  const made = await done(expect, rest(h, USER), M.PagesCreate, { name: named('Recipes'), projectId: site.id, pageId: page.id, offerIds: [g.id] }, "making the member page 'Recipes'");
  await done(expect, rest(h, USER), M.PagesPublish, { id: made.id }, "publishing 'Recipes' behind 'Gold'");
  return { ada, quote, tasting, booking, site, made };
}

async function opened(h: Harness, expect: Expect, m: SignedIn, pageId: string, what: string) {
  const link = await done(expect, m.d, M.PagesOpen, { id: pageId }, what);
  const shown = await open(h, link.url);
  return { link, shown };
}

export default {
  'memberships.page.publish.ac1': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const bob = await member(h, expect, 'Bob');
    const { made } = await recipes(h, expect);
    const published = await done(expect, rest(h, USER), M.PagesPublish, { id: made.id, offerIds: [g.id] }, "publishing 'Recipes' behind 'Gold'");
    expect.equal([published.status, published.offerIds], ['published', [g.id]], "'Recipes' is published, held by 'Gold'");
    const { shown } = await opened(h, expect, ada, made.id, "Ada opening 'Recipes'");
    expect.ok(shown.status === 200 && shown.body.includes(SECRET), `Ada sees the page as built (status ${shown.status})`);
    const theirs = await call(bob.d, M.PagesOpen, { id: made.id });
    asMissing(expect, theirs, await call(bob.d, M.PagesOpen, { id: MISSING }), "Bob opening 'Recipes'");
    expect.ok(!JSON.stringify(theirs).includes(SECRET) && !JSON.stringify(theirs).includes(made.projectId), "Bob's locked notice holds none of its content");
  },
  'memberships.page.publish.ac2': async ({ h, expect }) => {
    const { made } = await recipes(h, expect);
    await asKim(h, without('edit', 'publish'), async (kim) => forbidden(expect, await call(kim, M.PagesPublish, { id: made.id }), "Kim publishing 'Recipes'"));
    const listed = (await done(expect, rest(h, USER), M.PagesList, {}, 'listing the member pages')).pages.find((p) => p.id === made.id);
    expect.equal(listed?.status, 'draft', "'Recipes' stays a draft");
  },
  'memberships.page.publish.ac3': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const { made } = await recipes(h, expect, [g.id]);
    const published = await done(expect, rest(h, USER), M.PagesPublish, { id: made.id }, "publishing 'Recipes'");
    expect.ok(published.url !== null, "'Recipes' has its address in the portal");
    const direct = await open(h, published.url ?? '');
    expect.ok(!direct.body.includes(SECRET), `the address opened with no session holds none of the page (status ${direct.status})`);
    noCookie(expect, direct.response, 'the address opened with no session');
    const asked = await call(visitor(h), M.PagesOpen, { id: made.id });
    expect.ok(!asked.ok && ['unauthenticated', 'forbidden', 'not_found'].includes(asked.error.code), `a visitor opening it is asked to sign in, got ${JSON.stringify(asked).slice(0, 200)}`);
    expect.ok(!JSON.stringify(asked).includes(SECRET), "and the answer holds none of the page's content");
  },
  'memberships.page.publish.ac4': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const { site, page, made } = await recipes(h, expect, [g.id]);
    const probe = [
      'export const editable = {};',
      "export default function Peek() { const seen = typeof document === 'undefined' ? 'build' : document.cookie + '|' + JSON.stringify(localStorage); return <p data-peek>{seen}</p>; }",
    ].join('\n');
    await done(expect, rest(h, USER), S.FilesWrite, { projectId: site.id, files: [{ path: 'components/Peek.jsx', content: probe }] }, 'adding the component that reads the session');
    await savePage(h, expect, site, page.id, { document: web([section(heading(SECRET)), c('custom/Peek', {})]) });
    await done(expect, rest(h, USER), M.PagesPublish, { id: made.id }, "publishing 'Recipes'");
    const token = await ada.token();
    const { link, shown } = await opened(h, expect, ada, made.id, "Ada opening 'Recipes'");
    const portal = await portalHost(h);
    const host = new URL(link.url).host;
    expect.ok(host !== portal.host && host !== h.world.brand(BRAND).host, `the page runs on a host of its own (${host}), not the portal's or the app's`);
    const site_ = (x: string) => x.split('.').slice(-2).join('.');
    expect.ok(site_(host) !== site_(portal.host), `its host shares no registrable domain with the portal host ${portal.host}, so no cookie of the portal reaches it`);
    offAppHost(h, expect, link.url, "the page's link");
    noCookie(expect, shown.response, 'the page');
    expect.ok(!link.url.includes(token) && !shown.body.includes(token), "Ada's session is in neither the link nor the page");
    const policy = shown.response.headers.get('content-security-policy') ?? '';
    const sources = frameAncestors(policy) ?? [];
    const own = await ownFramers(h);
    expect.ok(sources.includes(`https://${portal.host}`) && sources.every(own), `the page may be framed only by the portal and app hosts (content-security-policy: ${policy || 'none'})`);
    const slug = (await portalOf(h, expect)).slug;
    const { page: browser } = await memberBrowser(h, ada, slug);
    try {
      const { element } = await onPortal(expect, browser, slug, made.id);
      const sandbox = await element.getAttribute('sandbox');
      expect.ok(sandbox !== null && !/allow-top-navigation/i.test(sandbox), `the portal frames the page sandboxed, never letting it navigate the portal (sandbox: ${sandbox ?? 'none'})`);
    } finally {
      await browser.context().close();
    }
  },
  'memberships.page.publish.ac5': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const site = await acmeHome(h, expect);
    await savePage(h, expect, site, firstPage(site).id, { document: web([section(heading(SECRET))]) });
    const { grant: given, driver } = await assistant(h, expect, {}, USER);
    const made = await done(expect, driver, M.PagesCreate, { name: named('Recipes'), projectId: site.id, offerIds: [g.id] }, "the assistant building 'Recipes' behind 'Gold'");
    const published = await done(expect, driver, M.PagesPublish, { id: made.id }, 'the assistant publishing it');
    expect.equal([published.status, published.offerIds], ['published', [g.id]], "'Recipes' is live for 'Gold'");
    const { shown } = await opened(h, expect, ada, made.id, "Ada, holding 'Gold', opening 'Recipes'");
    expect.ok(shown.body.includes(SECRET), 'Ada sees it');
    await loggedByAssistant(h, expect, made.id, given.id, USER, "publishing 'Recipes'");
  },
  'memberships.page.publish.ac6': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const { made } = await recipes(h, expect, [g.id]);
    await done(expect, rest(h, USER), M.PagesPublish, { id: made.id }, "publishing 'Recipes'");
    await done(expect, rest(h, USER), M.PagesUnpublish, { id: made.id }, "unpublishing 'Recipes'");
    asMissing(expect, await call(ada.d, M.PagesOpen, { id: made.id }), await call(ada.d, M.PagesOpen, { id: MISSING }), 'Ada opening it while it is a draft');
    await undo(h, expect, made.id);
    const listed = (await done(expect, rest(h, USER), M.PagesList, {}, 'listing the member pages')).pages.find((p) => p.id === made.id);
    expect.equal(listed?.status, 'published', "'Recipes' is published again");
    const { shown } = await opened(h, expect, ada, made.id, "Ada opening 'Recipes' after the undo");
    expect.ok(shown.body.includes(SECRET), "for 'Gold' holders");
    await loggedBy(h, expect, made.id, USER, 'the undo');
  },
  'memberships.page.publish.ac7': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    const { site, page, made } = await recipes(h, expect, [g.id]);
    await done(expect, rest(h, USER), M.PagesPublish, { id: made.id }, "publishing 'Recipes' in Acme");
    for (const subAccount of ['Birch', 'Cedar']) {
      const lee = rest(h, LEE, subAccount);
      const missingSite = await call(lee, S.EditorOpen, { projectId: MISSING, pageId: MISSING });
      asMissing(expect, await call(lee, S.EditorOpen, { projectId: site.id, pageId: page.id }), missingSite, `Lee in ${subAccount} opening 'Recipes' in the builder by its id`);
      asMissing(expect, await call(lee, M.PagesPublish, { id: made.id }), await call(lee, M.PagesPublish, { id: MISSING }), `Lee in ${subAccount} publishing 'Recipes' by its id`);
      const listed = await done(expect, lee, M.PagesList, {}, `Lee listing ${subAccount}'s member pages`);
      expect.ok(!listed.pages.some((p) => p.id === made.id), `'Recipes' is not among ${subAccount}'s member pages`);
    }
    refused(expect, await call(rest(h, LEE, 'Birch'), M.PagesUnpublish, { id: made.id }), 'not_found', "Lee unpublishing 'Recipes'");
  },

  'memberships.page.publish.ac8': async ({ h, expect }) => {
    const { ada, quote, tasting, made } = await recipesWithParts(h, expect);
    const slug = (await portalOf(h, expect)).slug;
    const { page, players, sends } = await memberBrowser(h, ada, slug);
    try {
      const { element, frame } = await onPortal(expect, page, slug, made.id);
      expect.ok(await shows(frame.getByText(SECRET).first(), 120_000), `the frame shows 'Recipes' (it shows: ${await wordsOf(frame)}; it points at ${await element.getAttribute('src')})`);
      const link = (await element.getAttribute('src')) ?? '';
      const { origin, prefix } = linkParts(link);
      await frame.locator('iframe.ps-form').scrollIntoViewIfNeeded();
      const hosted = frame.frameLocator('iframe.ps-form');
      const email = `ada.lovelace.${Date.now().toString(36)}@example.com`;
      const field = hosted.locator('[name="email"]');
      expect.ok(await shows(field, 60_000), `the form shows its email field (it shows: ${await wordsOf(hosted)})`);
      await field.fill(email);
      await hosted.locator('button[type="submit"]').click();
      expect.ok(await until(async () => sends.length > 0, 30_000), `sending the form reaches sites.forms.submit (the form says: ${await wordsOf(hosted)})`);
      expect.equal(sends[0]?.status, 200, `the form sends (it was answered ${JSON.stringify(sends[0])}; the form says: ${await wordsOf(hosted)})`);
      const sent = (await submissions(h, expect, quote.id)).submissions.find((x) => x.answers['email'] === email);
      expect.ok(sent !== undefined && sent.contactId !== null, `its answers are saved, linked to a Contact (${JSON.stringify(sent ?? null).slice(0, 300)})`);
      const contact = await done(expect, rest(h, USER), CT.ContactGet, { id: sent?.contactId ?? '' }, 'reading the Contact the form made');
      expect.equal(contact.email, email, 'a Contact with the email Ada typed');
      await frame.locator('iframe.ps-calendar').scrollIntoViewIfNeeded();
      const booking = frame.frameLocator('iframe.ps-calendar');
      expect.ok(await shows(booking.getByTestId('booking-calendar-name').filter({ hasText: tasting.name }), 150_000), `the booking page of '${tasting.name}' draws in its place (it shows: ${await wordsOf(booking)}; the page shows: ${await wordsOf(frame)})`);
      expect.ok(!/shows here on the published page|plays here on the published page/i.test(await wordsOf(frame, 4_000)), `no note stands in for the booking page or the player (the page shows: ${await wordsOf(frame)})`);
      await frame.locator('iframe.ps-video').scrollIntoViewIfNeeded();
      expect.ok(await shows(frame.frameLocator('iframe.ps-video').getByText('The player plays here.'), 60_000), `the outside player loads in its place (the page shows: ${await wordsOf(frame)}; players asked: ${JSON.stringify(players)})`);
      expect.ok(players.length > 0 && players.every((p) => p.referer === `${origin}/`), `the player is told the page's origin alone, never its link (${JSON.stringify(players)}; the page's origin: ${origin})`);
      expect.ok(prefix !== '', `the page's link is a member page's on its Site's host (${link})`);
    } finally {
      await page.context().close();
    }
  },

  'memberships.page.publish.ac9': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const { site, made } = await recipes(h, expect, [g.id]);
    await done(expect, rest(h, USER), M.PagesPublish, { id: made.id }, "publishing 'Recipes' behind 'Gold'");
    const { link, shown } = await opened(h, expect, ada, made.id, "Ada opening 'Recipes'");
    const { origin, prefix, token } = linkParts(link.url);
    expect.ok(prefix !== '' && shown.status === 200 && shown.body.includes(SECRET), `Ada's link opens 'Recipes' (${link.url}, status ${shown.status})`);
    const path = new URL(link.url).pathname.slice(prefix.length) || '/';
    const tried: [string, string, boolean][] = [];
    tried.push(['no token', `${origin}/_ps/member/`, false], ['a token that is not one', `${origin}/_ps/member/${token.slice(0, 20)}not-a-token${path}`, false]);
    const whole = await preview(h, expect, site, {}, rest(h, USER));
    const staffToken = new URL(whole.url).hostname.split('.')[0] ?? '';
    tried.push(["Sam's preview link of the whole website", `${origin}/_ps/member/${staffToken}${path}`, true]);
    const other = await publish(h, expect, await acmeHome(h, expect));
    tried.push(["Ada's link on another Site's host", `${new URL(other.live.url).origin}${prefix}${path}`, true]);
    for (const [what, url, says] of tried) {
      const got = await open(h, url);
      expect.equal(got.status, 404, `${what} answers not found (${url} gave ${got.status}: ${got.body.slice(0, 200)})`);
      expect.ok(!got.body.includes(SECRET), `${what} holds nothing of the page`);
      if (says) expect.ok(got.body.includes(GONE), `${what} says the link has expired or does not exist (it says: ${got.body.slice(0, 200)})`);
    }
    await h.clock.advance(Math.max(Date.parse(link.expiresAt) - h.clock.now(), 0) + 1_000);
    const lapsed = await open(h, link.url);
    expect.ok(lapsed.status === 404 && lapsed.body.includes(GONE) && !lapsed.body.includes(SECRET), `once it has lapsed (at ${link.expiresAt}), Ada's link answers that it has expired or does not exist, with nothing of the page (status ${lapsed.status}: ${lapsed.body.slice(0, 200)})`);
  },

  'memberships.page.publish.ac10': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const { made } = await recipes(h, expect, [g.id]);
    await done(expect, rest(h, USER), M.PagesPublish, { id: made.id }, "publishing 'Recipes' behind 'Gold'");
    const { link, shown } = await opened(h, expect, ada, made.id, "Ada opening 'Recipes'");
    const { origin, prefix } = linkParts(link.url);
    expect.ok(prefix !== '' && shown.status === 200 && shown.body.includes(SECRET), `Ada's link opens 'Recipes' (${link.url}, status ${shown.status})`);
    const header = (name: string) => shown.response.headers.get(name) ?? '';
    expect.ok(/\bprivate\b/.test(header('cache-control')) && /\bno-store\b/.test(header('cache-control')), `never stored: Cache-Control is private and no-store (${header('cache-control') || 'none'})`);
    expect.ok(/\bnoindex\b/.test(header('x-robots-tag')) && /\bnofollow\b/.test(header('x-robots-tag')), `never indexed: X-Robots-Tag is noindex and nofollow (${header('x-robots-tag') || 'none'})`);
    const robots = await open(h, `${origin}${prefix}/robots.txt`);
    expect.ok(robots.status === 200 && /User-agent: \*/i.test(robots.body) && /^Disallow: \/\s*$/im.test(robots.body), `its robots file blocks every crawler (status ${robots.status}: ${robots.body.slice(0, 200)})`);
    const policy = header('content-security-policy');
    const sources = frameAncestors(policy) ?? [];
    const own = await ownFramers(h);
    const portal = await portalHost(h);
    const stranger = strangerHost(h);
    expect.ok(sources.includes(`https://${portal.host}`) && sources.includes(`https://${h.world.brand(BRAND).host}`), `the portal and app hosts may frame it (content-security-policy: ${policy || 'none'})`);
    expect.equal(sources.filter((s) => !own(s)), [], `and no other host: frame-ancestors names only Acme's Account's app and portal hosts (content-security-policy: ${policy || 'none'})`);
    expect.ok(!sources.some((s) => s.includes(stranger) || /example\.com|\*\.|^https?:$|^\*$/.test(s)), `neither another Account's Brand host (${stranger}) nor any outside site (frame-ancestors: ${sources.join(' ')})`);
    expect.equal(header('referrer-policy'), 'strict-origin', 'other sites are told its origin alone, never its link');
  },

  'memberships.page.publish.ac11': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const { site, made } = await recipes(h, expect, [g.id]);
    await addPage(h, expect, site, 'Prices', '/prices', [section(heading(PRICES))]);
    const live = await publish(h, expect, site);
    await done(expect, rest(h, USER), M.PagesPublish, { id: made.id }, "publishing 'Recipes' behind 'Gold'");
    const { link, shown } = await opened(h, expect, ada, made.id, "Ada opening 'Recipes'");
    const { origin, prefix } = linkParts(link.url);
    expect.ok(prefix !== '' && shown.status === 200 && shown.body.includes(SECRET), `Ada's link opens 'Recipes' (${link.url}, status ${shown.status})`);
    const prices = await open(h, `${origin}${prefix}/prices`);
    expect.ok(prices.status === 404 && !prices.body.includes(PRICES), `'Prices' is not found under the link (status ${prices.status}: ${prices.body.replace(/\s+/g, ' ').slice(0, 200)})`);
    const home = await open(h, addressOf(live));
    const second = await open(h, addressOf(live, '/prices'));
    expect.ok(home.status === 200 && home.body.includes(SECRET), `the published home page is served (status ${home.status})`);
    expect.ok(second.status === 200 && second.body.includes(PRICES), `and so is 'Prices' (status ${second.status})`);
    expect.ok(!/no-store/.test(home.response.headers.get('cache-control') ?? '') && home.response.headers.get('etag') !== null, `as a live page, with its tag and no member page's headers (cache-control: ${home.response.headers.get('cache-control')}; etag: ${home.response.headers.get('etag')})`);
    const robots = await open(h, `${new URL(live.live.url).origin}/robots.txt`);
    expect.ok(robots.status === 200 && !/^Disallow: \/\s*$/im.test(robots.body), `the website's own robots file lets crawlers in (${robots.body.slice(0, 200)})`);
  },
} satisfies Bindings;

void [ADMIN, KIM];
