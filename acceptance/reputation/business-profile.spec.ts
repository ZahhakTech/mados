// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, BIRCH_ADMIN, M, PROFILE, asLacking, assistantOf, call, connectSite, done, entries, fakeSite, mentions, refused, rest, undoLast } from './helpers.ts';

const TOOLS = ['review-sources.connect', 'business-profile.get'];
const MONDAY = [{ opens: '09:00', closes: '17:00' }];

async function profile(h: Harness, expect: Expect) {
  const { source, ref } = await connectSite(h, expect, { site: PROFILE });
  const now = await done(expect, rest(h, ADMIN), M.BusinessProfileGet, { sourceId: source.id }, 'reading the business profile');
  return { source, ref, now };
}

export const uses: BindingFile['uses'] = {
  'reputation.profile.edit.ac1': TOOLS,
  'reputation.profile.edit.ac2': TOOLS,
  'reputation.profile.edit.ac3': TOOLS,
  'reputation.profile.edit.ac4': [...TOOLS, 'activity-log.undo'],
  'reputation.profile.edit.ac5': TOOLS,
  'reputation.profile.edit.ac6': TOOLS,
};

export default {
  'reputation.profile.edit.ac1': async ({ h, expect }) => {
    const { source, ref, now } = await profile(h, expect);
    expect.equal(now.details.hours.monday ?? null, null, 'Acme\'s profile has no Monday hours');
    const after = await done(expect, rest(h, ADMIN), M.BusinessProfileUpdate, { sourceId: source.id, hours: { monday: MONDAY } }, 'setting Monday to 09:00 to 17:00');
    expect.equal(fakeSite(h, PROFILE).business(ref).hours.monday, MONDAY, 'the fake provider receives the hours');
    expect.ok(after.completeness > now.completeness, `the completeness score rises (${now.completeness} to ${after.completeness})`);
    const log = await entries(h, source.id);
    const line = log.at(-1)?.lines?.find((l) => l.recordId === source.id);
    expect.ok(line !== undefined && !JSON.stringify(line.before ?? {}).includes('09:00') && JSON.stringify(line.after ?? {}).includes('09:00'), `the Activity log holds before and after (${JSON.stringify(line)})`);
  },

  'reputation.profile.edit.ac2': async ({ h, expect }) => {
    const { source, ref } = await profile(h, expect);
    const before = fakeSite(h, PROFILE).business(ref);
    await asLacking(h, 'reputation', ['manage-settings'], async (d) => refused(expect, await call(d, M.BusinessProfileUpdate, { sourceId: source.id, hours: { monday: MONDAY } }), 'forbidden', 'changing its hours'));
    expect.equal(fakeSite(h, PROFILE).business(ref), before, 'nothing is sent');
  },

  'reputation.profile.edit.ac3': async ({ h, expect }) => {
    const { source, ref, now } = await profile(h, expect);
    fakeSite(h, PROFILE).refuseCategory('Casino', 'This category is not allowed for this business.');
    const message = refused(expect, await call(rest(h, ADMIN), M.BusinessProfileUpdate, { sourceId: source.id, categories: [...now.details.categories, 'Casino'] }), 'invalid_input', 'adding that category');
    mentions(expect, message, ['not allowed for this business'], "the error gives the provider's reason");
    const after = await done(expect, rest(h, ADMIN), M.BusinessProfileGet, { sourceId: source.id }, 'reading the profile again');
    expect.equal(after.details.categories, now.details.categories, 'nothing changes here');
    expect.equal(fakeSite(h, PROFILE).business(ref).categories, now.details.categories, 'nor at the provider');
  },

  'reputation.profile.edit.ac4': async ({ h, expect }) => {
    const { source, ref } = await profile(h, expect);
    await done(expect, rest(h, ADMIN), M.BusinessProfileUpdate, { sourceId: source.id, hours: { monday: MONDAY } }, 'setting Monday to 09:00 to 17:00');
    await done(expect, rest(h, ADMIN), M.BusinessProfileUpdate, { sourceId: source.id, hours: { monday: [{ opens: '10:00', closes: '16:00' }] } }, "changing Monday's hours to 10:00 to 16:00");
    await undoLast(h, expect, rest(h, ADMIN), source.id, 'undoing the change');
    expect.equal(fakeSite(h, PROFILE).business(ref).hours.monday, MONDAY, 'the previous hours are sent back to the provider');
    const shown = await done(expect, rest(h, ADMIN), M.BusinessProfileGet, { sourceId: source.id }, 'reading the profile');
    expect.equal(shown.details.hours.monday, MONDAY, 'and shown here');
  },

  'reputation.profile.edit.ac5': async ({ h, expect }) => {
    const { source, ref } = await profile(h, expect);
    const before = fakeSite(h, PROFILE).business(ref);
    const outcome = await call(assistantOf(h, ADMIN).driver, M.BusinessProfileUpdate, { sourceId: source.id, hours: { monday: MONDAY } });
    expect.refused(outcome, 'closed_to_surface', "the assistant changing the profile's hours");
    mentions(expect, outcome.ok ? '' : outcome.error.message, ['outside'], 'the response says the provider closes this to outside agents');
    expect.equal(fakeSite(h, PROFILE).business(ref), before, 'nothing is sent');
  },

  'reputation.profile.edit.ac6': async ({ h, expect }) => {
    const { source, ref } = await profile(h, expect);
    const before = fakeSite(h, PROFILE).business(ref);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.BusinessProfileUpdate, { sourceId: source.id, hours: { monday: MONDAY } }), 'not_found', "Birch's Admin changing its hours by id");
    expect.equal(fakeSite(h, PROFILE).business(ref), before, 'nothing is sent');
  },
} satisfies Bindings;
