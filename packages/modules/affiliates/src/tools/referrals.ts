// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, PRINCIPALS, changed, dbOf, findRecords, invalid, notFound, placeOf, recordTool, recordsWith, visibleRecord, type Place } from '@mados/record-core';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { earn, emailHash, latestReferral, SIGN_UP_SLACK_MS, takeEarners } from '../earn.ts';
import { commissionSaved, loadCommissions } from './commissions.ts';
import { MODULE, REF_TOKEN_KIND, affiliateByToken, keptContact, loadAffiliate, loadProgram, mergedWithEmail, takeReferenced } from '../store.ts';

export const REFERRAL_KIND = 'affiliate-referral';
export const REFERRAL_RECORDED = 'affiliates.referral.recorded';

async function newContactWithEmail(db: ClientBase, place: Place, email: string, now: number): Promise<string | null> {
  for (const id of await recordsWith(db, place, 'contact', 'email', email.trim().toLowerCase())) {
    const made = (await findRecords(db, place, [id])).get(id);
    if (made && made.kind === 'contact' && made.deletedAt === null && Date.parse(made.createdAt) >= now - SIGN_UP_SLACK_MS) return id;
  }
  for (const merged of await mergedWithEmail(db, place, emailHash(email), new Date(now - SIGN_UP_SLACK_MS))) {
    const kept = await keptContact(db, place, merged);
    if (kept !== null) return kept;
  }
  return null;
}

export function referralTools(): AnyTool[] {
  const record = recordTool({
    name: 'affiliates.referrals.record',
    title: 'Record a referral',
    description:
      "Records that an affiliate referred a customer, by the affiliate's referral token (ref: the last part of their referral link) or, for staff and workflows, the affiliate's id. A visitor signing up through the link gives their email; staff and workflows give the Contact (contactId). The latest referral wins for the program's referral window. A paused or removed affiliate, a deleted program, or a Contact referring themselves records nothing (recorded: false). A program paying per new Contact earns its amount here, once per Contact.",
    input: z.object({ ref: z.string().min(22).max(64).optional(), affiliateId: Id.optional(), contactId: Id.optional(), email: z.string().trim().email().max(320).optional() }),
    output: z.object({ referralId: Id.nullable(), affiliateId: Id, recorded: z.boolean() }),
    tables: ['affiliate_referrals', 'affiliate_commissions'],
    actionClass: 'irreversible',
    undo: { none: 'A referral is what happened; a later referral of the same Contact wins over it.' },
    principals: [...PRINCIPALS, 'visitor'],
    permission: { module: MODULE, action: 'create' },
    visitor: { token: (input) => (input.ref === undefined ? null : { kind: REF_TOKEN_KIND, value: input.ref }) },
    examples: [{ affiliateId: EXAMPLE_ID, contactId: EXAMPLE_ID }, { ref: 'AbCdEfGhIjKlMnOpQrStUvWx', email: 'bob@example.com' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const visitor = context.tenant.principal.kind === 'visitor';
      if (input.ref === undefined && (visitor || input.affiliateId === undefined)) throw invalid('ref', "Give the affiliate's referral token (ref) or, as staff, their id (affiliateId).");
      const found = input.ref !== undefined ? await affiliateByToken(db, place, input.ref) : await loadAffiliate(db, place, input.affiliateId ?? '');
      if (!found || found.deleted_at !== null || (input.affiliateId !== undefined && found.id !== input.affiliateId)) throw notFound();
      if (input.contactId === undefined && input.email === undefined) throw invalid('contactId', 'Name the Contact who was referred (contactId), or the email address they signed up with.');
      if (visitor && input.contactId !== undefined && (context.via ?? []).length === 0) throw invalid('contactId', 'Give the email address you signed up with.');
      const now = context.now();
      let contactId = input.contactId ?? (input.email !== undefined ? await newContactWithEmail(db, place, input.email, now) : null);
      await takeReferenced(db, place, { contacts: contactId === null ? [] : [contactId] });
      if (input.contactId !== undefined) {
        if (visitor) {
          const named = (await findRecords(db, place, [input.contactId])).get(input.contactId);
          if (named?.kind !== 'contact' || named.deletedAt !== null) throw notFound();
        } else if ((await visibleRecord(context, place, input.contactId)).kind !== 'contact') throw notFound();
      } else if (contactId !== null) {
        const named = (await findRecords(db, place, [contactId])).get(contactId);
        if (named?.kind !== 'contact' || named.deletedAt !== null) {
          const kept = await keptContact(db, place, contactId);
          contactId = null;
          if (kept !== null) {
            await takeReferenced(db, place, { contacts: [kept] });
            const again = (await findRecords(db, place, [kept])).get(kept);
            if (again?.kind === 'contact' && again.deletedAt === null) contactId = kept;
          }
        }
      }
      await takeEarners(db, place, found.id);
      const affiliate = await loadAffiliate(db, place, found.id);
      if (!affiliate || affiliate.deleted_at !== null) throw notFound();
      const program = await loadProgram(db, place, affiliate.program_id);
      const live = affiliate.status === 'active' && program !== null && program.deleted_at === null;
      if (!live || program === null || (contactId !== null && contactId === affiliate.contact_id)) return refusedQuietly(context, affiliate.id);
      const id = uuidv7();
      const at = new Date(now);
      const expires = new Date(now + program.referral_window_days * 86_400_000);
      const hash = input.email !== undefined && input.contactId === undefined ? emailHash(input.email) : null;
      await db.query(
        `INSERT INTO affiliate_referrals (sub_account_id, account_id, id, affiliate_id, contact_id, email_hash, source, at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [place.subAccountId, place.accountId, id, affiliate.id, contactId, hash, visitor ? 'link' : 'manual', at, expires],
      );
      changed(context, REFERRAL_KIND, id, null, { value: { affiliateId: affiliate.id, contactId, source: visitor ? 'link' : 'manual', at: at.toISOString(), expiresAt: expires.toISOString(), selfReferral: false }, version: 1 });
      context.activity.event({
        type: REFERRAL_RECORDED,
        schemaVersion: 1,
        ...(contactId === null ? {} : { recordKind: 'contact', recordId: contactId }),
        data: { referralId: id, affiliateId: affiliate.id, programId: affiliate.program_id, affiliateContactId: affiliate.contact_id, contactId, at: at.toISOString() },
      });
      if (contactId !== null && program.commission.per === 'contact' && program.commission.type === 'fixed' && (hash === null || (await latestReferral(db, place, contactId, at))?.affiliate_id === affiliate.id)) {
        const made = await earn(db, place, {
          key: `contact:${contactId}`,
          kind: 'sign-up',
          paymentId: null,
          customerContactId: contactId,
          saleMicros: 0,
          currency: program.commission.currency,
          productIds: null,
          couponCode: null,
          at,
          description: 'A referred Contact signed up',
        }, affiliate.id);
        for (const c of await loadCommissions(db, place, made.filter((e) => e.made).map((e) => e.id))) commissionSaved(context, c, null);
      }
      return { referralId: id, affiliateId: affiliate.id, recorded: true };
    },
  });
  return [record];
}

function refusedQuietly(context: ToolContext, affiliateId: string): { referralId: null; affiliateId: string; recorded: false } {
  context.activity.event({ type: 'affiliates.referral.ignored', schemaVersion: 1, data: { affiliateId } });
  return { referralId: null, affiliateId, recorded: false };
}
