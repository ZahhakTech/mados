// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import { TEXTED_TOOLS, texted } from '../_support/messaging.ts';
import { ADMIN, OWNER, call, done, forbidden, loggedBy, mentions, poll, refused, rest, undoLast } from '../_support/steps.ts';
import { K, LEDGER, SAM, UNDO, ZONES, adaNew, blocked, check, ledger, nextTuesday, record } from './support.ts';

const SETTINGS = ['consent-settings.get', 'consent-settings.update'];

const owner = (h: Harness): Driver => rest(h, OWNER, null);
const read = (expect: Expect, d: Driver) => done(expect, d, K.SettingsGet, {}, 'reading the consent settings');

export const uses: BindingFile['uses'] = {
  'consent.defaults.ac1': SETTINGS,
  'consent.defaults.ac2': SETTINGS,
  'consent.defaults.ac3': SETTINGS,
  'consent.defaults.ac4': SETTINGS,
  'consent.defaults.ac5': SETTINGS,
  'consent.defaults.ac6': [...SETTINGS, ...LEDGER, ...TEXTED_TOOLS],
  'consent.defaults.ac7': SETTINGS,
  'consent.defaults.ac8': [...SETTINGS, ...UNDO],
};

export default {
  'consent.defaults.ac1': async ({ h, expect }) => {
    expect.equal((await read(expect, owner(h))).doubleOptIn.email.value, false, 'double opt-in for marketing email is off');
    const updated = await done(expect, owner(h), K.SettingsUpdate, { doubleOptIn: { email: { value: true } } }, 'the Owner turns it on for every Sub-account');
    try {
      for (const sub of ['Acme', 'Birch', 'Cedar']) {
        const seen = (await read(expect, rest(h, `${sub} Admin`, sub))).doubleOptIn.email;
        expect.equal([seen.value, seen.setBy], [true, 'account'], `${sub} shows double opt-in on, marked as set by Harbor`);
      }
      await loggedBy(h, expect, updated.id, OWNER, 'the change');
    } finally {
      await owner(h).call(K.SettingsUpdate.name, { doubleOptIn: { email: { value: false } } });
    }
  },

  'consent.defaults.ac2': async ({ h, expect }) => {
    forbidden(expect, await call(rest(h, SAM), K.SettingsUpdate, { doubleOptIn: { email: { value: true } } }), 'a User turns double opt-in on');
    expect.equal((await read(expect, rest(h, ADMIN))).doubleOptIn.email.value, false, 'nothing changes');
  },

  'consent.defaults.ac3': async ({ h, expect }) => {
    const admin = rest(h, 'Admin of Harbor', null);
    const before = (await read(expect, admin)).evidenceRetentionYears.value;
    const message = refused(expect, await call(admin, K.SettingsUpdate, { evidenceRetentionYears: { value: 2 } }), 'invalid_input', 'keeping evidence 2 years', 'evidenceRetentionYears');
    mentions(expect, message, ['6'], 'evidence is kept at least 6 years after last use or withdrawal');
    expect.equal((await read(expect, admin)).evidenceRetentionYears.value, before, 'nothing changes');
  },

  'consent.defaults.ac4': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const before = await read(expect, admin);
    expect.equal([before.recordingNotice.value, before.floor.recordingNoticeCore], ['', ''], "Acme's recording notice is off, with no fixed words, as by default");
    const own = 'Thanks for calling Acme. We record our calls to look after you.';
    try {
      const written = await done(expect, admin, K.SettingsUpdate, { recordingNotice: { value: own } }, 'Acme writes a recording notice of its own');
      expect.equal(written.recordingNotice.value, own, 'kept as written, with no fixed words added');
      const emptied = await done(expect, admin, K.SettingsUpdate, { recordingNotice: { value: '' } }, 'Acme empties it');
      expect.equal(emptied.recordingNotice.value, '', 'off again once emptied');
      const browser = await h.browser();
      const page = await browser.page({ as: ADMIN, subAccount: 'Acme' });
      await page.goto(browser.path('Acme', 'settings/consent'));
      await page.getByTestId('consent-recordingNotice').waitFor({ timeout: 15_000 });
      const shown = ((await page.locator('body').textContent({ timeout: 5_000 })) ?? '').replace(/\s+/g, ' ');
      expect.ok(/off by default/i.test(shown) && /require telling callers they.re recorded/i.test(shown), `the page's hint for the recording notice: ${shown.slice(0, 300)}`);
    } finally {
      await admin.call(K.SettingsUpdate.name, { recordingNotice: { value: before.recordingNotice.value } });
    }
  },

  'consent.defaults.ac5': async ({ h, expect }) => {
    await done(expect, owner(h), K.SettingsUpdate, { doubleOptIn: { email: { value: true, locked: true } } }, 'Harbor turns double opt-in on and locks it');
    try {
      const outcome = await call(rest(h, ADMIN), K.SettingsUpdate, { doubleOptIn: { email: { value: false } } });
      forbidden(expect, outcome, 'the Admin of Acme turns it off');
      mentions(expect, outcome.ok ? '' : outcome.error.message, ['Harbor'], 'saying Harbor manages it');
      const seen = (await read(expect, rest(h, ADMIN))).doubleOptIn.email;
      expect.equal([seen.value, seen.locked], [true, true], 'it stays on and locked');
    } finally {
      await owner(h).call(K.SettingsUpdate.name, { doubleOptIn: { email: { value: false, locked: false } } });
    }
  },

  'consent.defaults.ac6': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    await done(expect, admin, K.SettingsUpdate, { informationalOptOutsSpanChannels: { value: true } }, 'Acme sets informational opt-outs to cover every Channel');
    try {
      const a = await adaNew(h, expect);
      const ago = new Date(Date.now() - 3_600_000).toISOString();
      for (const channel of ['sms', 'email'] as const) {
        await record(h, expect, { contactId: a.id, channel, purpose: 'informational:appointments', source: 'booking', wording: 'Send me reminders about my appointments.', at: ago }, `Ada asks for reminders by ${channel}`);
      }
      await texted(h, expect, a, 'STOPALL');
      await poll(async () => (await ledger(h, expect, { contactId: a.id })).entries.find((e) => e.kind === 'withdrawal') ?? null, 'her opt-out in the ledger');
      const at = nextTuesday(ZONES.newYork);
      for (const channel of ['sms', 'email'] as const) {
        blocked(expect, await check(h, expect, { contactId: a.id, channel, purpose: 'informational:appointments', at }, `an appointment reminder by ${channel}`), 'withdrawn', `reminders by ${channel} are blocked`);
      }
    } finally {
      await admin.call(K.SettingsUpdate.name, { informationalOptOutsSpanChannels: { value: false } });
    }
  },

  'consent.defaults.ac7': async ({ h, expect }) => {
    const before = (await read(expect, owner(h))).evidenceRetentionYears.value;
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    refused(expect, await call(assistant, K.SettingsUpdate, { evidenceRetentionYears: { value: 1 } }), 'invalid_input', 'the assistant sets evidence to be kept 1 year', 'evidenceRetentionYears');
    expect.equal((await read(expect, owner(h))).evidenceRetentionYears.value, before, 'nothing changes');
  },

  'consent.defaults.ac8': async ({ h, expect }) => {
    const updated = await done(expect, owner(h), K.SettingsUpdate, { doubleOptIn: { email: { value: true } } }, 'the Owner turns double opt-in on');
    await undoLast(h, expect, owner(h), updated.id, 'undoing it');
    expect.equal((await read(expect, owner(h))).doubleOptIn.email.value, false, 'double opt-in is off again');
  },
} satisfies Bindings;
