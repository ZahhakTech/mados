// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ADMIN, M, call, course, done, freeOffer, home, member, named, offer, openPortal, refused, rest } from '../_support/memberships.ts';

const BASE = ['memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send', 'memberships.courses.create', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish'];

export const uses: BindingFile['uses'] = {
  'memberships.offer.catalogue.ac1': BASE,
  'memberships.offer.catalogue.ac2': [...BASE, 'memberships.checkout.start'],
  'memberships.offer.catalogue.ac3': [...BASE, 'memberships.portal.home'],
  'memberships.offer.catalogue.ac4': BASE,
};

const usd = (n: number) => ({ amountMicros: n * 1_000_000, currency: 'USD' });
const monthly = (n: number) => ({ plans: [{ amount: usd(n), recurring: { interval: 'month' as const, every: 1 } }] });

export default {
  'memberships.offer.catalogue.ac1': async ({ h, expect }) => {
    const welcome = await freeOffer(h, expect);
    const yoga = await course(h, expect, 'Yoga basics');
    const pilatesCourse = await course(h, expect, 'Pilates');
    const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }], monthly(49));
    const pilates = await offer(h, expect, named('Pilates'), [{ kind: 'course', id: pilatesCourse.id }], monthly(29));
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [welcome.id] });
    const shown = (await done(expect, ada.d, M.CatalogueList, { surface: 'web' }, 'Ada opening the catalogue on the web')).offers;
    const g = shown.find((o) => o.id === gold.id);
    const p = shown.find((o) => o.id === pilates.id);
    expect.ok(g?.plans.some((pl) => pl.amount.amountMicros === 49_000_000) && g.items.some((i) => i.id === yoga.id), "'Gold' shows with its price and what it opens");
    expect.ok(p?.plans.some((pl) => pl.amount.amountMicros === 29_000_000) && p.items.some((i) => i.id === pilatesCourse.id), "'Pilates' shows with its price and what it opens");
    expect.equal(shown.find((o) => o.id === welcome.id)?.held, true, "'Welcome' shows as hers");
    expect.equal([g?.held, p?.held], [false, false], 'the others are not');
  },
  'memberships.offer.catalogue.ac2': async ({ h, expect }) => {
    const c = await course(h, expect, 'One to one');
    const silver = await offer(h, expect, named('Silver'), [{ kind: 'course', id: c.id }], {}, { publish: false });
    const coaching = await offer(h, expect, named('Coaching'), [{ kind: 'course', id: c.id }], { ...monthly(99), hidden: true });
    const ada = await member(h, expect);
    const shown = (await done(expect, ada.d, M.CatalogueList, {}, 'Ada opening the catalogue')).offers.map((o) => o.id);
    expect.ok(!shown.includes(silver.id) && !shown.includes(coaching.id), 'neither the draft nor the hidden Offer shows');
    const own = await done(expect, ada.d, M.CheckoutStart, { offerId: coaching.id }, "Ada opening 'Coaching' from its own link");
    expect.equal(own.offerId, coaching.id, "'Coaching' opens from its own link");
  },
  'memberships.offer.catalogue.ac3': async ({ h, expect }) => {
    const ada = await member(h, expect);
    await done(expect, rest(h, ADMIN), M.PortalUpdate, { parts: { catalogue: false } }, 'Acme turning the catalogue part off');
    refused(expect, await call(ada.d, M.CatalogueList, {}), 'not_found', "Ada opening the catalogue's address");
    expect.ok(!(await home(expect, ada)).parts.includes('catalogue'), 'her home shows no catalogue tab');
  },
  'memberships.offer.catalogue.ac4': async ({ h, expect }) => {
    const gold = await freeOffer(h, expect, 'Gold');
    await openPortal(h, expect, {}, 'Birch');
    const birchOffer = await freeOffer(h, expect, 'Birch classes', 'Birch');
    const z = await member(h, expect, 'Zygmunt');
    const shown = (await done(expect, z.d, M.CatalogueList, {}, "Zygmunt opening Birch's catalogue")).offers.map((o) => o.id);
    expect.ok(!shown.includes(gold.id), "no Offer of Acme's is listed");
    expect.ok(shown.includes(birchOffer.id), "Birch's own Offer is");
  },
} satisfies Bindings;
