// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, PRINCIPALS, dbOf, invalid, kept, notFound, placeOf, recordTool, type Place } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import {
  ITEM_KINDS,
  endEntitlement,
  entitlementStatus,
  entitlementsOf,
  insertEntitlement,
  logEntitlement,
  memberHere,
  opensAt,
  unendedEntitlement,
  type EntitlementRow,
  type OfferData,
  type Source,
} from '../access.ts';
import { contactName, isMember, keepInvitedEmail, logMember, memberRow, putMember, signsInAs } from '../members.ts';
import { MEMBERSHIPS, MEMBER_DATA, getObject, iso, type ObjectRow } from '../store.ts';
import { Id, Instant, actor, instantOf, requireContacts, unique, visibleContacts, heldContacts } from './common.ts';
import { requestLink } from './auth.ts';
import { isPaid, offerData, plansOf } from './offers.ts';

export const MEMBER_INVITED = 'memberships.member.invited';
export const MEMBER_REMOVED = 'memberships.member.removed';
export const ENTITLEMENT_GRANTED = 'memberships.entitlement.granted';
export const ENTITLEMENT_ENDED = 'memberships.entitlement.ended';

export const EntitlementOut = z.object({
  id: Id,
  contactId: Id,
  offerId: Id.nullable(),
  offerName: z.string().nullable(),
  item: z.object({ kind: z.enum(ITEM_KINDS), id: Id }).nullable(),
  source: z.enum(['hand', 'purchase', 'workflow', 'import', 'store', 'level', 'app']),
  sourceRef: z.string().nullable(),
  grantedBy: z.object({ kind: z.string(), id: z.string(), onBehalfOf: z.string().optional() }).nullable(),
  status: z.enum(['active', 'scheduled', 'expired', 'revoked', 'refunded', 'removed', 'deleted', 'cancelled']),
  startsAt: Instant,
  endsAt: Instant.nullable(),
  endedAt: Instant.nullable(),
  paid: z.boolean(),
  subscriptionId: Id.nullable(),
});

export function entitlementOut(e: EntitlementRow, at: number, offer: { name: string; paid: boolean } | null) {
  const by = e.granted_by as { kind?: unknown; id?: unknown; onBehalfOf?: unknown } | null;
  return {
    id: e.id,
    contactId: e.contact_id,
    offerId: e.offer_id,
    offerName: offer?.name ?? null,
    item: e.item_kind !== null && e.item_id !== null ? { kind: e.item_kind, id: e.item_id } : null,
    source: e.source,
    sourceRef: e.source_ref,
    grantedBy:
      by !== null && typeof by.kind === 'string' && typeof by.id === 'string'
        ? { kind: by.kind, id: by.id, ...(typeof by.onBehalfOf === 'string' ? { onBehalfOf: by.onBehalfOf } : {}) }
        : null,
    status: entitlementStatus(e, at),
    startsAt: e.starts_at.toISOString(),
    endsAt: iso(e.ends_at),
    endedAt: iso(e.ended_at),
    paid: offer?.paid ?? false,
    subscriptionId: e.source === 'purchase' && typeof e.surfaces['subscriptionId'] === 'string' ? e.surfaces['subscriptionId'] : null,
  };
}

function sourceOf(context: ToolContext): Source {
  const kind = context.tenant.principal.kind;
  if (kind === 'workflow' || kind === 'workflow-ai-step') return 'workflow';
  if (kind === 'import') return 'import';
  return 'hand';
}


export interface GrantOptions {
  source: Source;
  sourceRef?: string | null;
  planId?: string | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
  makeMember: boolean;
  quiet?: boolean;
}

export async function grantOffer(context: ToolContext, db: ClientBase, place: Place, offer: ObjectRow<Partial<OfferData>>, asked: string, options: GrantOptions): Promise<EntitlementRow | null> {
  if (offer.status !== 'published') throw invalid('offerId', `"${offer.name}" is a draft: a draft Offer cannot be granted or bought until it is published.`);
  const contactId = options.makeMember ? await signsInAs(db, place, asked) : asked;
  const at = context.now();
  const d = offerData(offer);
  const held = await unendedEntitlement(db, place, contactId, { offerId: offer.id }, true);
  if (held !== null) {
    if (held.ends_at === null || held.ends_at.getTime() > at) return null;
    const ended = await endEntitlement(db, place, held.id, held.ends_at, 'expired');
    logEntitlement(context, held, ended);
  }
  const member = await memberRow(db, place, contactId, true);
  if (!isMember(member) && options.makeMember) {
    const made = await putMember(db, place, contactId, at, { status: 'invited', invitedAt: new Date(at), invitedBy: actor(context), joinedAt: null, removedAt: null, profile: member?.profile ?? {} });
    await keepInvitedEmail(db, place, contactId);
    logMember(context, member, made);
    if (options.quiet !== true) {
      context.activity.event({ type: MEMBER_INVITED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId } });
      await requestLink(context, db, place, contactId, 'invite');
    }
  } else if (!isMember(member)) {
    throw notFound();
  }
  const opens = instantOf(d.opensAt, 'opensAt');
  const startsAt = new Date(Math.max(options.startsAt?.getTime() ?? at, opens?.getTime() ?? Number.NEGATIVE_INFINITY));
  const ends = [options.endsAt?.getTime(), instantOf(d.closesAt, 'closesAt')?.getTime(), d.accessDays === null ? undefined : startsAt.getTime() + d.accessDays * 86_400_000].filter(
    (v): v is number => typeof v === 'number',
  );
  const made = await insertEntitlement(db, place, at, {
    contactId,
    offerId: offer.id,
    source: options.source,
    sourceRef: options.sourceRef ?? null,
    planId: options.planId ?? null,
    grantedBy: actor(context),
    startsAt,
    endsAt: ends.length ? new Date(ends.reduce((m, v) => Math.min(m, v), Infinity)) : null,
  });
  logEntitlement(context, null, made);
  const courseIds = d.items.filter((item) => item.kind === 'course').map((item) => item.id);
  context.activity.event({ type: ENTITLEMENT_GRANTED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, offerId: offer.id, entitlementId: made.id, source: options.source, courseIds } });
  return made;
}

export async function endOffer(context: ToolContext, db: ClientBase, place: Place, held: EntitlementRow, reason: 'revoked' | 'refunded' | 'removed' | 'deleted' | 'cancelled'): Promise<EntitlementRow> {
  const ended = await endEntitlement(db, place, held.id, new Date(context.now()), reason);
  logEntitlement(context, held, ended);
  context.activity.event({ type: ENTITLEMENT_ENDED, schemaVersion: 1, recordKind: 'contact', recordId: held.contact_id, data: { contactId: held.contact_id, offerId: held.offer_id, entitlementId: held.id, reason } });
  return ended;
}

export function entitlementTools(): AnyTool[] {
  const grant = recordTool({
    name: 'memberships.entitlements.grant',
    title: 'Grant an Offer',
    description:
      "Grants a published Offer to Contacts, by hand or from a workflow or an Import: each gets one entitlement recording its source, who granted it and its dates (until endsAt, the Offer's close or its days of access, whichever comes first). A Contact who is not a Member yet becomes one and gets their sign-in invite (an Import sends nothing), unless another Member signs in with their email: that Member gets the entitlement instead, since the portal's sign-in knows a person by their email. Refused for a draft Offer; a Contact who already holds it keeps it (alreadyHeld), with no second entitlement.",
    input: z.object({
      offerId: Id,
      contactIds: z.array(Id).min(1).max(1000),
      endsAt: Instant.optional(),
      startedAt: Instant.optional(),
    }),
    output: z.object({ entitlements: z.array(EntitlementOut), alreadyHeld: z.array(Id), message: z.string().nullable() }),
    tables: ['membership_entitlements', 'membership_members'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    principals: [...PRINCIPALS, 'import'],
    history: true,
    copy: MEMBER_DATA,
    examples: [{ offerId: EXAMPLE_ID, contactIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const offer = await getObject<Partial<OfferData>>(db, place, 'offer', input.offerId, { lock: true });
      const contacts = await heldContacts(context, db, place, input.contactIds);
      const source = sourceOf(context);
      const endsAt = instantOf(input.endsAt, 'endsAt');
      if (endsAt !== null && endsAt.getTime() <= context.now()) throw invalid('endsAt', 'The end must be in the future.');
      const startedAt = source === 'import' ? instantOf(input.startedAt, 'startedAt') : null;
      const paid = isPaid(await plansOf(db, place, [offer.id]));
      const made: EntitlementRow[] = [];
      const held: string[] = [];
      for (const contactId of contacts) {
        const row = await grantOffer(context, db, place, offer, contactId, { source, startsAt: startedAt, endsAt, makeMember: true, quiet: source === 'import' });
        if (row === null) held.push(contactId);
        else made.push(row);
      }
      const names = await Promise.all(held.map(async (id) => (await contactName(context, place, id)) ?? 'A Contact'));
      const message = held.length ? `${names.join(', ')} already ${held.length === 1 ? 'holds' : 'hold'} "${offer.name}": no second entitlement is made.` : null;
      const answer = { entitlements: made.map((e) => entitlementOut(e, context.now(), { name: offer.name, paid })), alreadyHeld: held, message };
      return made.length === 0 ? kept(context, answer) : answer;
    },
  });

  const revoke = recordTool({
    name: 'memberships.entitlements.revoke',
    title: 'Revoke an Offer',
    description:
      "Revokes an Offer from Members: each one's entitlement ends at once, on the web and in the member apps, and what it opened closes. Revoking it from more than 20 Members at once needs a person's approval for an internal agent. Undo puts each entitlement back with its original source and dates.",
    input: z.object({ offerId: Id, contactIds: z.array(Id).min(1).max(5000) }),
    output: z.object({ entitlements: z.array(EntitlementOut) }),
    tables: ['membership_entitlements'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    sensitive: { kind: 'bulk-delete', appliesTo: (input) => unique(input.contactIds).length > 20 },
    copy: MEMBER_DATA,
    examples: [{ offerId: EXAMPLE_ID, contactIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const offer = await getObject(db, place, 'offer', input.offerId, { trash: true });
      const contacts = await heldContacts(context, db, place, input.contactIds);
      const ended: EntitlementRow[] = [];
      for (const contactId of contacts) {
        const held = await unendedEntitlement(db, place, contactId, { offerId: offer.id }, true);
        if (held === null) continue;
        ended.push(await endOffer(context, db, place, held, 'revoked'));
      }
      if (ended.length === 0) return kept(context, { entitlements: [] });
      return { entitlements: ended.map((e) => entitlementOut(e, context.now(), { name: offer.name, paid: false })) };
    },
  });

  const list = recordTool({
    name: 'memberships.entitlements.list',
    title: 'List entitlements',
    description:
      "Entitlements with their source, who granted them, their dates and whether each is active, scheduled, expired or ended: a Member's (contactId), an Offer's holders (offerId), or every one. A Member reads only their own.",
    input: z.object({ contactId: Id.optional(), offerId: Id.optional(), includeEnded: z.boolean().optional() }),
    output: z.object({ entitlements: z.array(EntitlementOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{}, { contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const at = context.now();
      let contactIds: string[] | undefined;
      if (context.tenant.principal.kind === 'member') {
        const own = await memberHere(context, db, place);
        if (input.contactId !== undefined && input.contactId !== own) throw notFound();
        contactIds = [own];
      } else if (input.contactId !== undefined) {
        contactIds = await requireContacts(context, db, place, [input.contactId]);
      }
      const all = await entitlementsOf(db, place, { ...(contactIds === undefined ? {} : { contactIds }), ...(input.offerId === undefined ? {} : { offerId: input.offerId }) });
      const seen = contactIds !== undefined ? new Set(contactIds) : await visibleContacts(context, db, place, unique(all.map((e) => e.contact_id)));
      const shown = all.filter((e) => seen.has(e.contact_id) && (input.includeEnded === true || (e.ended_at === null && (e.ends_at === null || opensAt(e, at) || e.starts_at.getTime() > at))));
      const offerIds = unique(shown.flatMap((e) => (e.offer_id === null ? [] : [e.offer_id])));
      const offers = new Map<string, { name: string; paid: boolean }>();
      for (const id of offerIds) {
        const o = await getObject(db, place, 'offer', id, { trash: true }).catch(() => null);
        if (o) offers.set(id, { name: o.name, paid: isPaid(await plansOf(db, place, [id])) });
      }
      return { entitlements: shown.map((e) => entitlementOut(e, at, e.offer_id === null ? null : (offers.get(e.offer_id) ?? null))) };
    },
  });

  return [grant, revoke, list];
}
