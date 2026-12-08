// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as R from '../contracts/records.ts';
import * as W from '../contracts/workflows.ts';
import { many } from '../_support/steps.ts';
import { chain, enrolled, key, live, trigger } from '../_support/workflows.ts';
import {
  ADMIN, BIRCH_ADMIN, DAY, M, MISSING, OWNER, P, USER, approvalOf, approve, asKim, asMissing, assistant, buyOffer, call, course, done, entitlementsOf, forbidden, gold, grant, home,
  mailsTo, member, mentions, monthly, named, offer, openPortal, rest, settle, undo, userId, without,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.courses.create', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.portal.home',
];

export const uses: BindingFile['uses'] = {
  'memberships.offer.grant.ac1': BASE,
  'memberships.offer.grant.ac2': BASE,
  'memberships.offer.grant.ac3': BASE,
  'memberships.offer.grant.ac4': [...BASE, 'workflows.create', 'workflows.publish', 'records.tags.add'],
  'memberships.offer.grant.ac5': [...BASE, 'memberships.checkout.start', 'payments.checkouts.complete', 'memberships.purchases.grant', 'memberships.purchases.end', 'payments.refunds.create', 'payments.accounts.list'],
  'memberships.offer.grant.ac6': BASE,
  'memberships.offer.grant.ac7': [...BASE, 'contacts.create'],
  'memberships.offer.grant.ac8': [...BASE, 'grants.create', 'approvals.get', 'approvals.decide', 'contacts.create'],
  'memberships.offer.grant.ac9': [...BASE, 'activity-log.undo'],
  'memberships.offer.grant.ac10': BASE,
  'memberships.offer.grant.ac11': [...BASE, 'memberships.checkout.start'],
};

export default {
  'memberships.offer.grant.ac7': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    const cy = await member(h, expect, 'Cy');
    const purchased = new Date(h.clock.now() - 400 * DAY).toISOString();
    const importer = h.importer('Acme').driver('internal');
    const mark = h.fakes.email.sent.length;
    await done(expect, importer, M.EntitlementsGrant, { offerId: g.id, contactIds: [cy.contact.id], startedAt: purchased }, "the Import granting Cy's mapped purchase");
    const held = (await entitlementsOf(h, expect, cy.contact.id)).find((e) => e.offerId === g.id);
    expect.equal([held?.source, held?.startsAt === undefined ? null : new Date(held.startsAt).toISOString()], ['import', purchased], "Cy holds 'Gold' with the Import as its source and the original purchase date");
    await settle(h);
    expect.equal(mailsTo(h, cy.contact.email ?? '', mark).length, 0, 'no email is sent');
  },
  'memberships.offer.grant.ac4': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    const workflow = await live(h, expect, named('VIP access'), chain([trigger(W.TRIGGERS.tagAdded, { tag: 'vip' })], [{ id: key('offer'), kind: 'offer-access', action: 'grant', offerId: g.id }]));
    const bob = await member(h, expect, 'Bob');
    await done(expect, rest(h, USER), R.TagsAdd, { recordId: bob.contact.id, tags: ['vip'] }, "adding the tag 'vip' to Bob");
    await enrolled(h, expect, workflow.id, bob.contact.id, 'the workflow to run for Bob');
    await settle(h);
    const held = (await entitlementsOf(h, expect, bob.contact.id)).find((e) => e.offerId === g.id);
    expect.equal(held?.source, 'workflow', "Bob holds 'Gold' with the workflow as its source");
    expect.equal(held?.grantedBy?.kind, 'workflow', "the Activity log names the workflow's principal");
  },
  'memberships.offer.grant.ac3': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const again = await grant(h, expect, g.id, [ada.contact.id]);
    expect.equal(again.alreadyHeld, [ada.contact.id], 'the answer says Ada already holds it');
    mentions(expect, again.message ?? '', ['Ada'], 'naming her');
    expect.equal((await entitlementsOf(h, expect, ada.contact.id)).filter((e) => e.offerId === g.id).length, 1, 'no second entitlement is made');
  },
  'memberships.offer.grant.ac1': async ({ h, expect }) => {
    const { offer: g, course: yoga } = await gold(h, expect);
    const ada = await member(h, expect);
    const before = h.clock.now();
    const made = await grant(h, expect, g.id, [ada.contact.id]);
    expect.ok((await home(expect, ada, 'Ada on her next page load')).courses.some((c) => c.id === yoga.id), "Ada sees the 'Gold' items");
    const held = made.entitlements.find((e) => e.contactId === ada.contact.id);
    expect.equal([held?.source, held?.grantedBy?.kind, held?.grantedBy?.id], ['hand', 'user', userId(h, USER)], "her entitlement shows the source 'granted by hand' and the User");
    expect.ok(held !== undefined && Math.abs(new Date(held.startsAt).getTime() - before) < 60_000, 'and the time');
  },
  'memberships.offer.grant.ac2': async ({ h, expect }) => {
    const { offer: g, course: yoga } = await gold(h, expect);
    const ada = await member(h, expect);
    await asKim(h, without('edit'), async (kim) => forbidden(expect, await call(kim, M.EntitlementsGrant, { offerId: g.id, contactIds: [ada.contact.id] }), "Kim granting 'Gold'"));
    expect.ok(!(await home(expect, ada)).courses.some((c) => c.id === yoga.id), 'Ada gets no access');
  },
  'memberships.offer.grant.ac5': async ({ h, expect }) => {
    const yoga = await course(h, expect, 'Yoga basics');
    const g = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }], monthly(49));
    const bob = await member(h, expect, 'Bob');
    const { paid } = await buyOffer(h, expect, bob, g.id);
    expect.ok((await home(expect, bob)).courses.some((c) => c.id === yoga.id), "Bob bought 'Gold' at checkout");
    await done(expect, rest(h, ADMIN), P.RefundCreate, { paymentId: paid.payment?.id ?? MISSING }, 'refunding the purchase in full');
    await settle(h);
    expect.ok(!(await home(expect, bob, 'Bob reloading')).courses.some((c) => c.id === yoga.id), "Bob's entitlement ends at once");
    const held = (await entitlementsOf(h, expect, bob.contact.id, true)).find((e) => e.offerId === g.id);
    expect.ok(held !== undefined && held.status !== 'active', `it shows ended (${held?.status})`);
  },
  'memberships.offer.grant.ac6': async ({ h, expect }) => {
    const { offer: g, course: yoga } = await gold(h, expect);
    const ada = await member(h, expect);
    const now = new Date(h.clock.now());
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    await grant(h, expect, g.id, [ada.contact.id], { endsAt: new Date(midnight).toISOString() });
    expect.ok((await home(expect, ada)).courses.some((c) => c.id === yoga.id), 'Ada can open it before midnight');
    await h.clock.advance(midnight - h.clock.now() + 60_000);
    expect.ok(!(await home(expect, ada, 'Ada after midnight UTC')).courses.some((c) => c.id === yoga.id), "the 'Gold' items close for Ada");
    const held = (await entitlementsOf(h, expect, ada.contact.id, true)).find((e) => e.offerId === g.id);
    expect.equal(held?.status, 'expired', 'her entitlement shows that it expired');
  },
  'memberships.offer.grant.ac8': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    await openPortal(h, expect);
    const ids = await many(h, expect, 300);
    await done(expect, rest(h, ADMIN), M.MembersInvite, { contactIds: ids, offerIds: [g.id] }, "300 Members holding 'Gold'");
    const { driver } = await assistant(h, expect, {}, ADMIN);
    const approvalId = approvalOf(expect, await call(driver, M.EntitlementsRevoke, { offerId: g.id, contactIds: ids }), "the assistant revoking 'Gold' from all 300");
    const holders = async () => (await done(expect, rest(h, ADMIN), M.MembersList, { offerId: g.id }, "listing 'Gold' holders")).members.filter((m) => ids.includes(m.contactId)).length;
    expect.equal(await holders(), 300, 'nothing changes while it waits');
    await approve(h, expect, approvalId, ADMIN);
    expect.done(await driver.call(M.EntitlementsRevoke.name, { offerId: g.id, contactIds: ids }, { approvalId }), 'the approved revoke');
    expect.equal(await holders(), 0, 'exactly the 300 Members named lose access');
  },
  'memberships.offer.grant.ac9': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const original = (await entitlementsOf(h, expect, ada.contact.id)).find((e) => e.offerId === g.id);
    await done(expect, rest(h, USER), M.EntitlementsRevoke, { offerId: g.id, contactIds: [ada.contact.id] }, "revoking 'Gold' from Ada");
    await undo(h, expect, original?.id ?? MISSING, USER);
    const back = (await entitlementsOf(h, expect, ada.contact.id)).find((e) => e.offerId === g.id);
    expect.equal([back?.status, back?.source, back?.startsAt, back?.endsAt], ['active', original?.source, original?.startsAt, original?.endsAt], "Ada holds 'Gold' again with its original source and dates");
  },
  'memberships.offer.grant.ac10': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    await openPortal(h, expect, {}, 'Birch');
    const z = await member(h, expect, 'Zygmunt');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    asMissing(expect, await call(birch, M.EntitlementsGrant, { offerId: g.id, contactIds: [z.contact.id] }), await call(birch, M.EntitlementsGrant, { offerId: MISSING, contactIds: [z.contact.id] }), "Birch's Admin granting Acme's 'Gold' to Zygmunt");
  },
  'memberships.offer.grant.ac11': async ({ h, expect }) => {
    const yoga = await course(h, expect, 'Yoga basics');
    const g = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }], monthly(49));
    const ada = await member(h, expect);
    const agent = h.liveAgent('Acme', { tools: [M.EntitlementsGrant.name, M.CheckoutStart.name], talkingTo: ada.contact.id }).driver('internal');
    const asked = await call(agent, M.EntitlementsGrant, { offerId: g.id, contactIds: [ada.contact.id] });
    expect.ok(!asked.ok, "the agent has no tool that grants Offers: asked to give Ada 'Gold' for free, it is refused");
    expect.ok(!(await entitlementsOf(h, expect, ada.contact.id)).some((e) => e.offerId === g.id), 'Ada holds nothing new');
    expect.ok(g.plans.some((p) => p.amount.amountMicros === 49_000_000), "what it can send is the checkout at the catalogue price, 49 USD");
  },
} satisfies Bindings;

void [OWNER, mailsTo];

