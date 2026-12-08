// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as A from '../contracts/account.ts';
import * as B from '../contracts/brands.ts';
import { ADMIN, OWNER, P, USER, account, as, uid } from '../_support/platform.ts';
import { seenBy, withBirchInBay } from '../_support/brands.ts';
import { call, done, entries, forbidden, mentions, refused } from '../_support/steps.ts';
import { ada, addDays, allDay, book, calendar, local, offsetAt, oneUser, release, workHours } from '../_support/calendars.ts';

const KEY = 'module.conversations';
const harbor = (h: Harness) => h.world.brand('Harbor Digital').id;
const word = (h: Harness, expect: Expect, value: string) => done(expect, account(h, OWNER), B.WordingSet, { brandId: harbor(h), words: { [KEY]: value } }, `naming Conversations '${value}'`);

async function conversationsLabel(h: Harness, expect: Expect, who: string, subAccount: string): Promise<string | undefined> {
  return (await seenBy(h, expect, who, subAccount)).items.find((i) => i.key === 'conversations')?.label;
}

const back = (h: Harness, expect: Expect) => done(expect, as(h, USER), P.PreferencesSet, { language: 'en', clock: '12h', dateFormat: 'month-day-year' }, "Sam's preferences back");

export const uses: BindingFile['uses'] = {
  'platform.language.override.ac1': ['brands.menu.get'],
  'platform.language.override.ac4': ['brands.menu.get', 'brands.create', 'brands.list', 'clients.update'],
  'platform.language.override.ac6': ['brands.menu.get', 'activity-log.undo'],
  'platform.language.override.ac5': ['brands.wording.set'],
  'platform.language.user.ac3': ['clients.list', 'calendars.create', 'calendars.schedules.set', 'calendars.bookings.create', 'calendars.bookings.cancel', 'contacts.create'],
};


const ZONES = ['UTC', 'Europe/London', 'Europe/Berlin', 'Europe/Athens', 'Europe/Moscow', 'Asia/Dubai', 'Asia/Karachi', 'Asia/Dhaka', 'Asia/Bangkok', 'Asia/Shanghai', 'Asia/Tokyo', 'Australia/Brisbane', 'Pacific/Noumea', 'Pacific/Auckland', 'America/Halifax', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'Pacific/Honolulu'];

const UNTRANSLATED = { key: 'conversations.pick', english: 'Pick a conversation' };

export default {
  'platform.language.user.ac2': async ({ h, expect }) => {
    try {
      const browser = await h.browser();
      const page = await browser.page({ as: USER, subAccount: 'Acme' });
      await page.goto(browser.path('Acme', 'settings/preferences'));
      await page.getByTestId('pref-locale').click();
      await page.getByRole('option', { name: 'العربية' }).click();
      await page.goto(browser.path('Acme', 'conversations'));
      await page.getByText(UNTRANSLATED.english).first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => undefined);
      expect.equal(await page.locator('html').getAttribute('lang'), 'ar', "Sam's screens are in 'ar'");
      const text = await page.locator('body').innerText();
      expect.ok(text.includes(UNTRANSLATED.english), `the string shows in the Brand's default language: ${text.slice(0, 300)}`);
      expect.ok(!text.includes(UNTRANSLATED.key) && !/\bconversations\.[a-z]/i.test(text), 'never as a key');
    } finally {
      await back(h, expect);
    }
  },

  'platform.language.override.ac5': async ({ h, expect }) => {
    const html = '<b>Inbox</b>';
    await word(h, expect, html);
    try {
      const browser = await h.browser();
      const page = await browser.page({ as: USER, subAccount: 'Acme' });
      await page.goto(browser.path('Acme', 'contacts'));
      const nav = page.getByRole('navigation').first();
      await nav.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => undefined);
      const shown = await page.getByText(html, { exact: true }).count();
      expect.ok(shown > 0, `the menu shows '${html}' as plain text: ${(await nav.innerText().catch(() => '')).slice(0, 300)}`);
      expect.equal(await page.locator('nav b, aside b').filter({ hasText: 'Inbox' }).count(), 0, 'and never as bold markup');
    } finally {
      await word(h, expect, 'Conversations');
    }
  },

  'platform.language.user.ac1': async ({ h, expect }) => {
    try {
      const set = await done(expect, as(h, USER), P.PreferencesSet, { language: 'ar' }, "Sam picking 'ar'");
      expect.equal({ language: set.language, direction: set.direction }, { language: 'ar', direction: 'rtl' }, "the app is in 'ar' with a right-to-left layout");
    } finally {
      await back(h, expect);
    }
  },

  'platform.language.user.ac4': async ({ h, expect }) => {
    forbidden(expect, await call(as(h, 'Kim'), P.PreferencesSet, { userId: uid(h, USER), language: 'ar' }), "Kim changing Sam's language");
  },

  'platform.language.user.ac5': async ({ h, expect }) => {
    const text = refused(expect, await call(as(h, USER), P.PreferencesSet, { language: 'xx' }), 'invalid_input', "the language 'xx' through REST", 'language');
    mentions(expect, text, ['en'], 'the error lists the supported languages');
  },

  'platform.language.user.ac6': async ({ h, expect }) => {
    try {
      const set = await done(expect, as(h, USER), P.PreferencesSet, { clock: '24h', dateFormat: 'day-month-year' }, 'Sam picking 24-hour time and day-month-year dates');
      expect.equal({ clock: set.clock, dateFormat: set.dateFormat }, { clock: '24h', dateFormat: 'day-month-year' }, 'every time and date he sees uses those formats');
    } finally {
      await back(h, expect);
    }
  },

  'platform.language.override.ac1': async ({ h, expect }) => {
    try {
      await word(h, expect, 'Inbox');
      expect.equal(await conversationsLabel(h, expect, USER, 'Acme'), 'Inbox', "Acme's Users see 'Inbox' in the menu");
    } finally {
      await word(h, expect, 'Conversations');
    }
  },

  'platform.language.override.ac2': async ({ h, expect }) => {
    forbidden(expect, await call(as(h, ADMIN), B.WordingSet, { brandId: harbor(h), words: { [KEY]: 'Inbox' } }), "Acme's Admin changing the Brand's wording");
  },

  'platform.language.override.ac3': async ({ h, expect }) => {
    const text = refused(expect, await call(account(h, OWNER), B.WordingSet, { brandId: harbor(h), words: { 'module.no-such-thing': 'Nope' } }), 'invalid_input', 'a wording key that does not exist', 'words');
    mentions(expect, text, ['module.no-such-thing'], 'the error names the key');
  },

  'platform.language.override.ac4': async ({ h, expect }) => {
    await withBirchInBay(h, expect, async () => {
      try {
        await word(h, expect, 'Inbox');
        expect.equal(await conversationsLabel(h, expect, 'Birch Admin', 'Birch'), 'Conversations', 'Birch still says Conversations');
      } finally {
        await word(h, expect, 'Conversations');
      }
    });
  },

  'platform.language.override.ac6': async ({ h, expect }) => {
    await word(h, expect, 'Inbox');
    const last = (await entries(h, harbor(h))).at(-1);
    expect.ok(last, 'the change is logged');
    await done(expect, account(h, OWNER), P.ActivityUndo, { entryId: last!.id }, 'undoing it');
    expect.equal(await conversationsLabel(h, expect, USER, 'Acme'), 'Conversations', "Acme's Users see Conversations again");
  },

  'platform.language.user.ac3': async ({ h, expect }) => {
    const acme = (await done(expect, account(h, OWNER), A.ClientsList, { q: 'Acme' }, "reading Acme's time zone")).clients.find((c) => c.name === 'Acme');
    const acmeZone = acme?.timeZone ?? 'UTC';
    const date = addDays(local(new Date(h.clock.now()).toISOString(), acmeZone).date, 2);
    await workHours(h, expect, USER, allDay(acmeZone));
    const cal = await calendar(h, expect, 'Intro call', { timeZone: acmeZone, assignment: oneUser(h, USER) });
    const booking = await book(h, expect, { calendarId: cal.id, contactId: (await ada(h, expect)).id, local: { date, time: '10:00' }, timeZone: acmeZone }, `booking Ada at 10:00 Acme time (${acmeZone})`);
    const at = Date.parse(booking.start);
    const samZone = ZONES.find((z) => offsetAt(z, at) - offsetAt(acmeZone, at) === 360);
    if (!samZone) throw new Error(`no zone in the list is 6 hours ahead of ${acmeZone} on ${date}`);
    const before = await done(expect, as(h, USER), P.PreferencesSet, {}, "Sam's preferences");
    const set = await done(expect, as(h, USER), P.PreferencesSet, { timeZone: samZone }, `Sam's time zone, ${samZone}, 6 hours ahead of Acme's`);
    expect.equal(set.timeZone, samZone, "Sam's time zone is saved");
    try {
      const browser = await h.browser();
      const page = await browser.page({ as: USER, subAccount: 'Acme' });
      await page.goto(browser.path('Acme', 'calendars'));
      const event = page.getByTestId('booking-event').first();
      let found = false;
      for (let week = 0; week < 3 && !found; week++) {
        found = await event.waitFor({ state: 'attached', timeout: 8_000 }).then(() => true, () => false);
        if (!found) await page.getByRole('button', { name: 'Next' }).click();
      }
      expect.ok(found, `the Calendars screen shows the booking on ${date}`);
      await event.click();
      const shown = await page.getByTestId('booking-time').innerText({ timeout: 10_000 });
      expect.ok(/\b16:00\b|\b4:00\s?PM\b/i.test(shown), `it shows at 16:00 in Sam's zone, got '${shown}'`);
      const named = new Intl.DateTimeFormat('en-US', { timeZone: samZone, timeZoneName: 'short' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? samZone;
      expect.ok(shown.includes(named) || shown.includes(samZone), `with his time zone named (${named} or ${samZone}), got '${shown}'`);
    } finally {
      await done(expect, as(h, USER), P.PreferencesSet, { timeZone: before.timeZone }, "Sam's time zone back");
      await release(h);
    }
  },
} satisfies Bindings;
