// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, placeOf, recordTool } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { Item, memberHere, openedFor, type OfferData } from '../access.ts';
import { MEMBERSHIPS, MEMBER_DATA, listObjects } from '../store.ts';
import { MEMBER, Money, Recurring } from './common.ts';
import { isPaid, offerData, planOut, plansOf } from './offers.ts';
import { memberPart } from './portal.ts';

export const Surface = z.enum(['web', 'ios-neutral', 'android-neutral', 'ios-branded', 'android-branded']);

const Entry = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string(),
  items: z.array(Item),
  held: z.boolean(),
  paid: z.boolean(),
  plans: z.array(z.object({ id: z.uuid(), name: z.string(), amount: Money, recurring: Recurring.nullable() })),
  canBuy: z.boolean(),
});

export function catalogueTools(): AnyTool[] {
  const list = recordTool({
    name: 'memberships.catalogue.list',
    title: "Browse the portal's Offers",
    description:
      "A Member's catalogue: the Sub-account's published Offers that are not hidden, with what each opens, which they hold, and, where the surface allows, prices and checkout. In the neutral iOS app paid digital Offers do not appear at all (at most a plain line that some items are on the web); the neutral Android app shows Offers but sells none; a branded app sells only what is on its store. The catalogue part turned off is not found.",
    input: z.object({ surface: Surface.optional() }),
    output: z.object({ offers: z.array(Entry), someOnTheWeb: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{}, { surface: 'ios-neutral' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberPart(db, place, 'catalogue');
      const contactId = await memberHere(context, db, place);
      const surface = input.surface ?? 'web';
      const opened = await openedFor(db, place, contactId, context.now());
      const offers = (await listObjects<Partial<OfferData>>(db, place, 'offer', { status: 'published' })).filter((o) => !offerData(o).hidden || opened.offers.has(o.id));
      const plans = await plansOf(db, place, offers.map((o) => o.id));
      let hiddenPaid = false;
      const out = [];
      for (const offer of offers) {
        const d = offerData(offer);
        const own = plans.filter((p) => p.parent_id === offer.id && p.status !== 'withdrawn');
        const paid = isPaid(own);
        const held = opened.offers.has(offer.id);
        if (surface === 'ios-neutral' && paid) {
          hiddenPaid = true;
          continue;
        }
        if (surface === 'ios-branded' && paid && d.inAppProducts.ios === null) {
          hiddenPaid = true;
          continue;
        }
        const sells = surface === 'web' || (surface === 'ios-branded' && d.inAppProducts.ios !== null) || (surface === 'android-branded' && d.inAppProducts.android !== null);
        out.push({
          id: offer.id,
          name: offer.name,
          description: d.description,
          items: d.items,
          held,
          paid,
          plans: sells ? own.map(planOut).map((p) => ({ id: p.id, name: p.name, amount: p.amount, recurring: p.recurring })) : [],
          canBuy: sells && paid && !held,
        });
      }
      return { offers: out, someOnTheWeb: hiddenPaid };
    },
  });
  return [list];
}

