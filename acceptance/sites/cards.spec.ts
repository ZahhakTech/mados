// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ADMIN, KIM, PL, USER, call, done, forbiddenEach, mentions, open, refused, rest, userId } from './helpers.ts';

const BASE = ['users.update', 'users.remove'];

export const uses: BindingFile['uses'] = {
  'sites.link.business-card.ac1': BASE,
  'sites.link.business-card.ac2': BASE,
  'sites.link.business-card.ac3': BASE,
  'sites.link.business-card.ac4': BASE,
};

const SAMS_PHONE = '+12025550111';

export default {
  'sites.link.business-card.ac1': async ({ h, expect }) => {
    await done(expect, rest(h, USER), PL.UsersUpdate, { phone: SAMS_PHONE }, "Sam's profile phone");
    const card = await done(expect, rest(h, USER), PL.CardUpdate, { on: true, show: ['name', 'title', 'phone', 'email'] }, 'Sam turning on his card');
    const page = (await open(h, card.url)).body;
    const sam = h.world.user(USER);
    expect.ok(page.includes(sam.name) && page.includes(SAMS_PHONE.slice(-4)) && page.includes(sam.email), 'the card page shows his name, phone and email');
    const scanned = await open(h, card.qrUrl);
    expect.ok(scanned.status === 200 ? scanned.body.includes(sam.name) : scanned.response.headers.get('location') === card.url, 'its QR code opens the card');
    const vcf = await open(h, card.vcfUrl);
    expect.ok(/vcard/i.test(vcf.response.headers.get('content-type') ?? '') && vcf.body.includes('BEGIN:VCARD') && vcf.body.includes(sam.email), 'it offers a contact file (vcf) to save');
  },
  'sites.link.business-card.ac2': async ({ h, expect }) => {
    await done(expect, rest(h, USER), PL.CardUpdate, { on: true, show: ['name', 'phone', 'email'] }, "Sam's card is on");
    forbiddenEach(expect, await call(rest(h, KIM), PL.CardUpdate, { userId: userId(h, USER), phone: '+12025550122' }), "Kim changing the phone on Sam's card");
  },
  'sites.link.business-card.ac3': async ({ h, expect }) => {
    await done(expect, rest(h, USER), PL.CardUpdate, { on: true, show: ['name', 'email'] }, "Sam's card is on");
    const message = refused(expect, await call(rest(h, USER), PL.CardUpdate, { show: ['name', 'title', 'photo'] }), 'invalid_input', 'hiding every way to reach him', 'show');
    mentions(expect, message, ['reach'], 'a card needs at least one way to reach its owner');
  },
  'sites.link.business-card.ac4': async ({ h, expect }) => {
    const make = h.makers['user'];
    if (!make) throw new Error('the harness has no user maker');
    const acme = h.world.subAccount('Acme').id;
    const someone = await make({ tool: 'links.cards.update', field: 'userId', fakes: h.fakes, subAccountId: acme, made: {}, call: () => Promise.reject(new Error('unused')) });
    const card = await done(expect, rest(h, ADMIN), PL.CardUpdate, { userId: someone, on: true, show: ['name', 'email'] }, "an Admin turning on the User's card");
    for (let i = 0; i < 15; i++) await open(h, card.qrUrl);
    await done(expect, h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest'), PL.UsersRemove, { userId: someone }, 'removing the User from Acme');
    const page = await open(h, card.url);
    expect.ok(/no longer available/i.test(page.body), 'the card page says it is no longer available');
    const scanned = await open(h, card.qrUrl);
    expect.ok(scanned.status >= 300 && scanned.status < 400 && scanned.response.headers.get('location') !== card.url, 'its code opens the fallback page');
  },
} satisfies Bindings;
