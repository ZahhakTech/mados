// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as MD from '../contracts/media.ts';
import { PNG } from '../_support/brands.ts';
import { ADMIN, M, asKim, call, done, forbidden, lackingIn, loggedBy, mentions, openPortal, refused, rest } from '../_support/memberships.ts';

const BASE = ['memberships.app.branded.configure', 'memberships.app.branded.build', 'memberships.portal.update', 'memberships.portal.publish'];

export const uses: BindingFile['uses'] = {
  'memberships.app.branded.ac1': [...BASE, 'media.files.upload'],
  'memberships.app.branded.ac2': BASE,
  'memberships.app.branded.ac3': BASE,
};

export const pending: BindingFile['pending'] = {
  'memberships.app.branded.ac4': 'needs the member app on a phone (memberships.app.neutral) selling an Offer as an in-app purchase (memberships.offer.mobile), and the harness drives no mobile app',
  'memberships.app.branded.ac5': "needs a store's refund notice for an in-app purchase made in the branded app (memberships.offer.mobile), which no tool takes yet and the harness has no store fake for",
  'memberships.app.branded.ac6': 'needs the member app on a phone (memberships.app.neutral) with Offers on in-app purchase (memberships.offer.mobile), and the harness drives no mobile app',
};

const ACME_DEVELOPER = 'Acme Studio LLC';

export default {
  'memberships.app.branded.ac1': async ({ h, expect }) => {
    await openPortal(h, expect);
    const d = rest(h, ADMIN);
    const icon = await done(expect, d, MD.MediaUpload, { name: 'acme-app-icon.png', contentType: 'image/png', contentBase64: PNG }, "uploading the app's icon");
    const app = await done(expect, d, M.BrandedAppConfigure, { name: 'Acme Studio', iconFileId: icon.id, storeText: 'Classes, courses and the Studio community from Acme.' }, "setting the app's name, icon and store text");
    expect.equal([app.name, app.iconFileId, app.storeText], ['Acme Studio', icon.id, 'Classes, courses and the Studio community from Acme.'], 'the app keeps them');
    await done(expect, d, M.BrandedAppConfigure, { developerAccount: { platform: 'ios', owner: ACME_DEVELOPER } }, "adding Acme's own App Store developer account");
    const build = await done(expect, d, M.BrandedAppBuild, { platform: 'ios' }, 'starting a build');
    expect.ok(['queued', 'building', 'uploaded'].includes(build.status), `a build of Acme's branded app is under way (${build.status})`);
    expect.equal(build.developerAccount, ACME_DEVELOPER, "under Acme's developer account");
    mentions(expect, build.reviewNotes, ['Acme'], "the review notes name Acme's business");
    await loggedBy(h, expect, build.id, ADMIN, 'the build');
  },
  'memberships.app.branded.ac2': async ({ h, expect }) => {
    await openPortal(h, expect);
    await done(expect, rest(h, ADMIN), M.BrandedAppConfigure, { name: 'Acme Studio', developerAccount: { platform: 'ios', owner: ACME_DEVELOPER } }, "Acme's app with its own App Store account");
    await asKim(h, lackingIn('memberships', 'manage-settings'), async (kim) => forbidden(expect, await call(kim, M.BrandedAppBuild, { platform: 'ios' }), 'Kim starting a build'));
  },
  'memberships.app.branded.ac3': async ({ h, expect }) => {
    await openPortal(h, expect);
    const d = rest(h, ADMIN);
    await done(expect, d, M.BrandedAppConfigure, { name: 'Acme Studio' }, "naming Acme's app, with no developer account of its own");
    const message = refused(expect, await call(d, M.BrandedAppBuild, { platform: 'android' }), 'invalid_input', 'starting a Google Play build', 'platform');
    mentions(expect, message, ['own developer account'], 'saying the business must publish under its own developer account');
    expect.ok(!/harbor/i.test(message), "Harbor's developer account is not offered");
    refused(expect, await call(d, M.BrandedAppConfigure, { developerAccount: { platform: 'ios', owner: 'Harbor Digital' } }), 'invalid_input', "adding the Account's own developer account", 'developerAccount');
  },
} satisfies Bindings;
