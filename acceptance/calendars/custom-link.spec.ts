// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { restDriver, type Driver } from '../../tests/src/drivers.ts';
import { NO_SETTINGS, calendar, forbidden, oneUser, rest, withRole, workHours, allDay } from '../_support/calendars.ts';
import { withBirchInBay } from '../_support/brands.ts';
import { ident } from '../_support/steps.ts';

const ADMIN = 'Acme Admin';
const TOOLS = ['calendars.create', 'calendars.schedules.set', 'calendars.update', 'calendars.get', 'calendars.pages.resolve'] as const;

export const uses: BindingFile['uses'] = {
  'calendars.booking-page.custom-link.ac1': [...TOOLS],
  'calendars.booking-page.custom-link.ac2': [...TOOLS],
  'calendars.booking-page.custom-link.ac3': [...TOOLS],
  'calendars.booking-page.custom-link.ac4': [...TOOLS, 'brands.create', 'clients.update'],
  'calendars.booking-page.custom-link.ac5': [...TOOLS],
  'calendars.booking-page.custom-link.ac6': [...TOOLS, 'activity-log.undo'],
  'calendars.booking-page.custom-link.ac7': [...TOOLS],
  'calendars.booking-page.custom-link.ac8': [...TOOLS, 'calendars.list'],
};

type H = Parameters<typeof workHours>[0];
type E = Parameters<typeof workHours>[1];

async function introCall(h: H, expect: E, subAccount = 'Acme') {
  await workHours(h, expect, 'Sam', allDay('Europe/London'));
  const as = subAccount === 'Acme' ? {} : { who: `${subAccount} Admin`, subAccount };
  return calendar(h, expect, 'Intro call', { timeZone: 'Europe/London', ...(subAccount === 'Acme' ? { assignment: oneUser(h, 'Sam') } : {}) }, as);
}

const nameOf = (h: H, word: string) => ident(h, word).replace(/[^a-z0-9-]/g, '-').slice(0, 60);

const visitorOn = (h: H, host: string): Driver => restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host, subAccountId: null, token: () => Promise.resolve(null) });
const harborHost = (h: H) => h.world.brand('Harbor Digital').host;
const name = (h: H, cal: { id: string }, slug: string | null, who = ADMIN, subAccount = 'Acme') => rest(h, who, subAccount).call('calendars.update', { id: cal.id, customSlug: slug });

export default {
  'calendars.booking-page.custom-link.ac1': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    const slug = nameOf(h, 'intro-call');
    expect.done(await name(h, cal, slug), 'giving Intro call its custom link');
    const opened = expect.done<{ link: string; slug: string }>(await visitorOn(h, harborHost(h)).call('calendars.pages.resolve', { slug }), 'a visitor opens it');
    expect.equal(opened, { link: cal.link, slug }, "it opens Intro call's page");
    const got = expect.done<{ customSlug: string | null; customLink: string | null }>(await rest(h, ADMIN).call('calendars.get', { id: cal.id }), 'reading the Calendar');
    expect.equal(got.customSlug, slug, 'the Calendar names its link');
    expect.ok(got.customLink === `https://${harborHost(h)}/book/${slug}`, `the whole link is on the Brand's host: ${String(got.customLink)}`);
  },

  'calendars.booking-page.custom-link.ac2': async ({ h, expect }) => {
    const slug = nameOf(h, 'check-up');
    expect.done(await name(h, await introCall(h, expect), slug), "Acme names its link");
    const birch = await introCall(h, expect, 'Birch');
    const own = expect.done<{ customSlug: string | null }>(await rest(h, 'Birch Admin', 'Birch').call('calendars.get', { id: birch.id }), "reading Birch's Calendar").customSlug;
    const out = await name(h, birch, slug, 'Birch Admin', 'Birch');
    expect.ok(!out.ok && (out.error.fields ?? []).some((f) => f.path === 'customSlug') && out.error.message.includes(`${slug}-2`), `Birch is refused on customSlug with a free name to try: ${JSON.stringify(out)}`);
    const got = expect.done<{ customSlug: string | null }>(await rest(h, 'Birch Admin', 'Birch').call('calendars.get', { id: birch.id }), "reading Birch's Calendar");
    expect.equal(got.customSlug, own, 'it keeps the link its name gave it');
  },

  'calendars.booking-page.custom-link.ac3': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    const before = nameOf(h, 'site-visit');
    const after = nameOf(h, 'first-visit');
    expect.done(await name(h, cal, before), 'naming its link');
    expect.done(await name(h, cal, after), 'renaming it');
    const opened = expect.done<{ link: string; slug: string }>(await visitorOn(h, harborHost(h)).call('calendars.pages.resolve', { slug: before }), 'a visitor opens the old link');
    expect.equal(opened, { link: cal.link, slug: after }, 'it opens the page under its new name');
  },

  'calendars.booking-page.custom-link.ac4': async ({ h, expect }) => {
    const slug = nameOf(h, 'new-patient');
    expect.done(await name(h, await introCall(h, expect), slug), 'Acme names its link');
    await withBirchInBay(h, expect, async (bay) => {
      const there = await visitorOn(h, bay.appHost).call('calendars.pages.resolve', { slug });
      const unknown = await visitorOn(h, bay.appHost).call('calendars.pages.resolve', { slug: nameOf(h, 'no-such-link') });
      expect.ok(!there.ok && there.error.code === 'not_found', `the name opens nothing on Bay's host: ${JSON.stringify(there)}`);
      expect.equal(there.ok ? null : there.error.message, unknown.ok ? 'opens' : unknown.error.message, 'the same answer as a name nobody has');
    });
  },

  'calendars.booking-page.custom-link.ac5': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    const slug = nameOf(h, 'follow-up');
    const own = expect.done<{ customSlug: string | null }>(await rest(h, ADMIN).call('calendars.get', { id: cal.id }), 'reading the Calendar').customSlug;
    await withRole(h, 'Sam', NO_SETTINGS, async () => {
      forbidden(expect, await name(h, cal, slug, 'Sam'), 'naming the link without manage settings in Calendars');
    });
    const got = expect.done<{ customSlug: string | null }>(await rest(h, ADMIN).call('calendars.get', { id: cal.id }), 'reading the Calendar');
    expect.equal(got.customSlug, own, 'it keeps the link its name gave it');
  },

  'calendars.booking-page.custom-link.ac6': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    const first = nameOf(h, 'consult');
    expect.done(await name(h, cal, first), 'naming its link');
    expect.done(await name(h, cal, nameOf(h, 'consultation')), 'renaming it');
    const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id FROM activity_log WHERE action = 'calendars.update' ORDER BY at DESC, id DESC LIMIT 1");
    expect.done(await rest(h, ADMIN).call('activity-log.undo', { entryId: rows[0]?.id ?? '' }), 'undoing the rename');
    const got = expect.done<{ customSlug: string | null }>(await rest(h, ADMIN).call('calendars.get', { id: cal.id }), 'reading the Calendar');
    expect.equal(got.customSlug, first, 'the earlier name is its link again');
    const opened = expect.done<{ slug: string }>(await visitorOn(h, harborHost(h)).call('calendars.pages.resolve', { slug: first }), 'a visitor opens it');
    expect.equal(opened.slug, first, 'under that name');
  },

  'calendars.booking-page.custom-link.ac7': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    for (const slug of ['manage', 'details', 'c-abcdefgh12345678']) {
      const out = await name(h, cal, slug);
      expect.ok(!out.ok && (out.error.fields ?? []).some((f) => f.path === 'customSlug'), `${slug} is refused on customSlug: ${JSON.stringify(out)}`);
    }
  },

  'calendars.booking-page.custom-link.ac8': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    const slug = nameOf(h, 'intro-call-share');
    const browser = await h.browser();
    const host = harborHost(h);
    const page = await browser.page({ as: ADMIN, subAccount: 'Acme', host });
    try {
      await page.goto(new URL(browser.path('Acme', `calendars/settings/${cal.id}`), `https://${host}`).href);
      await page.getByTestId('cal-custom-link-input').fill(slug);
      await page.getByTestId('calendar-editor-save').click();
      await page.getByTestId('cal-permanent-link').waitFor();
      await page.waitForFunction((want) => (globalThis as unknown as { document: { querySelector(s: string): { value?: string } | null } }).document.querySelector('[data-testid="cal-link"]')?.value === want, `https://${host}/book/${slug}`, { timeout: 30_000 });
      await page.getByRole('button', { name: 'Back to calendar settings' }).click();
      const permanent = new URL(cal.link, `https://${host}`).href;
      const row = page.locator(`[data-testid="calendar-row"][data-link="${cal.link}"]`);
      await row.getByTestId('calendar-share').click();
      const share = page.getByTestId('calendar-share-dialog');
      expect.equal(await share.getByTestId('share-custom-link-url').inputValue(), `https://${host}/book/${slug}`, 'Share shows the newly saved custom link');
      expect.equal(await share.getByTestId('share-link-url').inputValue(), permanent, 'Share also shows the permanent link');
    } finally {
      await page.context().close();
    }
  },
} satisfies Bindings;
