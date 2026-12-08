// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, dbOf, invalid, kept, placeOf, recordTool, rows, standardValues, type Place } from '@mados/record-core';
import { ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { entitlementsOf } from '../access.ts';
import { contactName, emailHolder, isMember, keepInvitedEmail, liveMember, logMember, memberOut, memberRow, putMember, type MemberRow } from '../members.ts';
import { MEMBERSHIPS, MEMBER_DATA, getObject } from '../store.ts';
import { Id, Instant, actor, heldContacts, requireContacts, unique, visibleContacts } from './common.ts';
import { requestLink } from './auth.ts';
import { MEMBER_INVITED, MEMBER_REMOVED, endOffer, grantOffer } from './entitlements.ts';

export const MemberOut = z.object({
  contactId: Id,
  name: z.string().nullable(),
  status: z.enum(['invited', 'active', 'removed', 'deleted']),
  invitedAt: Instant.nullable(),
  joinedAt: Instant.nullable(),
  removedAt: Instant.nullable(),
});

async function out(context: ToolContext, place: Place, row: MemberRow) {
  return memberOut(row, await contactName(context, place, row.contact_id));
}

export function memberTools(): AnyTool[] {
  const invite = recordTool({
    name: 'memberships.members.invite',
    title: 'Invite Contacts to the Client Portal',
    description:
      "Makes Contacts Members of the Sub-account's Client Portal with one invite each: an email (or text) with a single-use sign-in link that works for 7 days, sent once the call is saved. Offers chosen with it (offerIds, each published) are granted at once, so a group, course or page needs no second invite; an invite never opens anything by itself. A Contact needs an email or a phone to sign in. A Contact already a Member is kept as they are (alreadyMembers), with a hint to resend their link; so is a Contact holding the email another Member signs in with, since the portal's sign-in knows a person by their email (that Member is named in alreadyMembers). Inviting more than 20 at once is a bulk send, which an internal agent needs a person's approval for. Undo takes the Members away and stops their links; an email already sent is not recalled.",
    input: z.object({ contactIds: z.array(Id).min(1).max(1000), offerIds: z.array(Id).max(20).optional() }),
    output: z.object({ members: z.array(MemberOut), alreadyMembers: z.array(Id), message: z.string().nullable() }),
    tables: ['membership_members', 'membership_entitlements'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    sensitive: { kind: 'bulk-send', appliesTo: (input) => unique(input.contactIds).length > 20 },
    copy: MEMBER_DATA,
    examples: [{ contactIds: [EXAMPLE_ID] }, { contactIds: [EXAMPLE_ID], offerIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const at = context.now();
      const offers = [];
      for (const id of unique(input.offerIds ?? [])) {
        const offer = await getObject(db, place, 'offer', id, { lock: true });
        if (offer.status !== 'published') throw invalid('offerIds', `"${offer.name}" is a draft: a draft Offer cannot be granted until it is published.`);
        offers.push(offer);
      }
      const contacts = await heldContacts(context, db, place, input.contactIds);
      const reach = await standardValues(db, place, 'contact', contacts, ['email', 'phone']);
      const made: MemberRow[] = [];
      const already: MemberRow[] = [];
      const twins: { contactId: string; holder: string }[] = [];
      for (const contactId of contacts) {
        const values = reach.get(contactId) ?? {};
        const email = typeof values['email'] === 'string' && values['email'].trim() !== '';
        const phone = typeof values['phone'] === 'string' && values['phone'].trim() !== '';
        if (!email && !phone) throw invalid('contactIds', 'A Member needs an email or a phone to sign in; add one to the Contact first. Nothing was written.');
        const before = await memberRow(db, place, contactId, true);
        if (isMember(before) && before !== null) {
          already.push(before);
          continue;
        }
        const holder = email ? await emailHolder(db, place, String(values['email']), { except: contactId }) : null;
        if (holder !== null) {
          if (!already.some((m) => m.contact_id === holder.contact_id)) already.push(holder);
          twins.push({ contactId, holder: holder.contact_id });
          continue;
        }
        const after = await putMember(db, place, contactId, at, { status: 'invited', invitedAt: new Date(at), invitedBy: actor(context), joinedAt: null, removedAt: null, profile: before?.profile ?? {} });
        await keepInvitedEmail(db, place, contactId);
        logMember(context, before, after);
        context.activity.event({ type: MEMBER_INVITED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId } });
        await requestLink(context, db, place, contactId, 'invite');
        for (const offer of offers) await grantOffer(context, db, place, offer, contactId, { source: 'hand', makeMember: false });
        made.push(after);
      }
      const nameOf = async (id: string) => (await contactName(context, place, id)) ?? 'A Contact';
      const members = already.filter((m) => !twins.some((t) => t.holder === m.contact_id) || input.contactIds.includes(m.contact_id));
      const names = await Promise.all(members.map((m) => nameOf(m.contact_id)));
      const sentences = [
        ...(members.length ? [`${names.join(', ')} ${members.length === 1 ? 'is' : 'are'} already a Member of this portal: no second Member is made.`] : []),
        ...(await Promise.all(twins.map(async (t) => `${await nameOf(t.contactId)} has the email ${await nameOf(t.holder)} signs in to this portal with, and one email is one Member: no second Member is made.`))),
      ];
      const message = sentences.length ? `${sentences.join(' ')} Resend a sign-in link with memberships.links.resend.` : null;
      const answer = { members: await Promise.all([...made, ...already].map((m) => out(context, place, m))), alreadyMembers: already.map((m) => m.contact_id), message };
      return made.length === 0 ? kept(context, answer) : answer;
    },
  });

  const list = recordTool({
    name: 'memberships.members.list',
    title: 'List Members',
    description: "The portal's Members (invited and active; removed ones with includeRemoved), newest first, each with when they were invited and joined. Only Contacts the caller's Role shows them are listed.",
    input: z.object({ status: z.enum(['invited', 'active', 'removed', 'deleted']).optional(), includeRemoved: z.boolean().optional(), offerId: Id.optional() }),
    output: z.object({ members: z.array(MemberOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    examples: [{}, { status: 'invited' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const values: unknown[] = [place.subAccountId, place.accountId];
      let where = input.status !== undefined ? `AND m.status = $3` : input.includeRemoved === true ? '' : `AND m.status IN ('invited', 'active')`;
      if (input.status !== undefined) values.push(input.status);
      if (input.offerId !== undefined) {
        const holders = (await entitlementsOf(db, place, { offerId: input.offerId, unendedOnly: true })).map((e) => e.contact_id);
        values.push(holders);
        where += ` AND m.contact_id = ANY ($${values.length}::uuid[])`;
      }
      const found = await rows<MemberRow>(
        db,
        `SELECT m.contact_id, m.status, m.invited_at, m.invited_by, m.joined_at, m.removed_at, m.subject, m.profile, m.permission_version, m.version, m.created_at
           FROM membership_members m WHERE m.sub_account_id = $1 AND m.account_id = $2 ${where} ORDER BY m.created_at DESC, m.contact_id LIMIT 1000`,
        values,
      );
      const seen = await visibleContacts(context, db, place, found.map((m) => m.contact_id));
      return { members: await Promise.all(found.filter((m) => seen.has(m.contact_id)).map((m) => out(context, place, m))) };
    },
  });

  const get = recordTool({
    name: 'memberships.members.get',
    title: 'Read a Member',
    description: 'One Member of the portal by their Contact: invited or active. A Contact who is not a Member, or was removed, is not found.',
    input: z.object({ contactId: Id }),
    output: MemberOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    examples: [{ contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await requireContacts(context, db, place, [input.contactId]);
      return out(context, place, await liveMember(db, place, input.contactId));
    },
  });

  const remove = recordTool({
    name: 'memberships.members.remove',
    title: 'Remove Members from the Client Portal',
    description:
      "Removes Members from the portal: their sign-in stops at once, open sessions end and their entitlements are revoked, while the Contact, its payments and its history stay. The answer lists their recurring payments for the portal's Offers (subscriptions); those named in cancelSubscriptionIds (the payments left ticked) are cancelled with the removal, so nothing more is charged, and the rest keep running. Removing more than 20 at once needs a person's approval for an internal agent. A removed Member can be invited again; undo gives back their access and entitlements, charging and refunding nothing, unless the removal cancelled payments, which can only be corrected.",
    input: z.object({ contactIds: z.array(Id).min(1).max(5000), cancelSubscriptionIds: z.array(Id).max(5000).optional() }),
    output: z.object({ members: z.array(MemberOut), subscriptions: z.array(z.object({ id: Id, contactId: Id, offerId: Id.nullable(), cancelled: z.boolean() })) }),
    tables: ['membership_members', 'membership_entitlements', 'payments.subscriptions'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'delete' },
    endsAccess: { journaled: MEMBER_REMOVED },
    sensitive: { kind: 'bulk-delete', appliesTo: (input) => unique(input.contactIds).length > 20 },
    includes: ['payments.subscriptions.cancel'],
    copy: MEMBER_DATA,
    examples: [{ contactIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const at = context.now();
      const contacts = await requireContacts(context, db, place, input.contactIds);
      const removed: MemberRow[] = [];
      const paying: { id: string; contactId: string; offerId: string | null }[] = [];
      for (const contactId of contacts) {
        const before = await memberRow(db, place, contactId, true);
        if (!isMember(before) || before === null) {
          const name = (await contactName(context, place, contactId)) ?? 'That Contact';
          throw new ToolError({ code: 'not_found', message: `${name} is not a Member of this portal; nothing changed.` });
        }
        for (const held of await entitlementsOf(db, place, { contactIds: [contactId], unendedOnly: true })) {
          const subscriptionId = held.source === 'purchase' && typeof held.surfaces['subscriptionId'] === 'string' ? held.surfaces['subscriptionId'] : null;
          if (subscriptionId !== null && !paying.some((p) => p.id === subscriptionId)) paying.push({ id: subscriptionId, contactId, offerId: held.offer_id });
          await endOffer(context, db, place, held, 'removed');
        }
        const after = await putMember(db, place, contactId, at, { status: 'removed', invitedAt: before.invited_at, invitedBy: before.invited_by, joinedAt: before.joined_at, removedAt: new Date(at), profile: before.profile });
        logMember(context, before, after);
        context.activity.event({ type: MEMBER_REMOVED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId } });
        removed.push(after);
      }
      const cancel = unique(input.cancelSubscriptionIds ?? []);
      for (const [i, id] of cancel.entries()) {
        if (!paying.some((p) => p.id === id)) throw invalid(`cancelSubscriptionIds.${i}`, "That is not a recurring payment of these Members for this portal's Offers; nothing changed.");
      }
      for (const id of cancel) {
        const cancelled = await context.tools.call('payments.subscriptions.cancel', { id, at: 'now' });
        if (!cancelled.ok) throw new ToolError(cancelled.error);
      }
      return {
        members: await Promise.all(removed.map((m) => out(context, place, m))),
        subscriptions: paying.map((p) => ({ ...p, cancelled: cancel.includes(p.id) })),
      };
    },
  });

  return [invite, list, get, remove];
}
