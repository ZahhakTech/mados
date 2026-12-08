// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { changed, dbOf, findRecords, lockKey, lockRecords, one, rows, standardValues, type MergeCheck, type Place, type RecordMerge, type RecordUndoTarget } from '@mados/record-core';
import { uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { isoNow } from './deps.ts';
import { emailHash } from './earn.ts';
import { AFFILIATE_KIND, COMMISSION_KIND, affiliateStateOf, changeAffiliate, loadAffiliate, wouldLoop, type AffiliateRow } from './store.ts';
import { commissionEvent, commissionSaved, loadCommissions } from './tools/commissions.ts';
import { REFERRAL_KIND } from './tools/referrals.ts';

interface ReferralRow {
  id: string;
  affiliate_id: string;
  contact_id: string | null;
  source: string;
  at: Date;
  expires_at: Date;
  self_referral: boolean;
  version: string;
}

function referralState(r: Pick<ReferralRow, 'affiliate_id' | 'contact_id' | 'source' | 'at' | 'expires_at' | 'self_referral'>) {
  return { affiliateId: r.affiliate_id, contactId: r.contact_id, source: r.source, at: r.at.toISOString(), expiresAt: r.expires_at.toISOString(), selfReferral: r.self_referral };
}

const CONTACT_KIND = 'contact';

export const CONTACT_MERGE_KIND = 'affiliate-contact-merge';

async function keepPointer(context: ToolContext, db: ClientBase, place: Place, keptId: string, mergedId: string): Promise<void> {
  const made = (await findRecords(db, place, [mergedId])).get(mergedId);
  if (!made) return;
  const email = (await standardValues(db, place, CONTACT_KIND, [mergedId], ['email'], { trash: true })).get(mergedId)?.['email'];
  const hash = typeof email === 'string' && email.trim() !== '' ? emailHash(email) : null;
  const was = await one<{ id: string; kept_id: string; email_hash: string | null; merged_made_at: Date; version: string }>(
    db,
    'SELECT id, kept_id, email_hash, merged_made_at, version::text AS version FROM affiliate_contact_merges WHERE sub_account_id = $1 AND account_id = $2 AND merged_id = $3 FOR UPDATE',
    [place.subAccountId, place.accountId, mergedId],
  );
  const saved = await one<{ id: string; version: string }>(
    db,
    `INSERT INTO affiliate_contact_merges (sub_account_id, account_id, id, merged_id, kept_id, email_hash, merged_made_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (sub_account_id, account_id, merged_id) DO UPDATE SET kept_id = EXCLUDED.kept_id, email_hash = EXCLUDED.email_hash, merged_made_at = EXCLUDED.merged_made_at, version = affiliate_contact_merges.version + 1
     RETURNING id, version::text AS version`,
    [place.subAccountId, place.accountId, uuidv7(), mergedId, keptId, hash, made.createdAt],
  );
  if (!saved) throw new Error(`the merge of ${mergedId} kept no pointer`);
  const state = (keptTo: string, h: string | null, at: string) => ({ mergedId, keptId: keptTo, emailHash: h, mergedMadeAt: at });
  changed(
    context,
    CONTACT_MERGE_KIND,
    saved.id,
    was ? { value: state(was.kept_id, was.email_hash, was.merged_made_at.toISOString()), version: Number(was.version) } : null,
    { value: state(keptId, hash, made.createdAt), version: Number(saved.version) },
  );
}

export async function followAffiliateMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  if (merge.kind !== CONTACT_KIND) return;
  const db = dbOf(context);
  const keptId = merge.keptId;
  const mergedId = merge.mergedId;
  await keepPointer(context, db, place, keptId, mergedId);
  const theirs = await rows<{ id: string; program_id: string }>(
    db,
    `SELECT a.id, a.program_id FROM affiliates a
      WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.contact_id = $3
        AND EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = a.sub_account_id AND r.account_id = a.account_id AND r.id = a.id)
      ORDER BY a.id`,
    [place.subAccountId, place.accountId, mergedId],
  );
  const kept = theirs.length === 0
    ? []
    : await rows<{ id: string; program_id: string }>(
        db,
        "SELECT id, program_id FROM affiliates WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND status <> 'removed' AND deleted_at IS NULL AND program_id = ANY ($4::uuid[]) ORDER BY id",
        [place.subAccountId, place.accountId, keptId, theirs.map((a) => a.program_id)],
      );
  const recruits = theirs.length === 0
    ? []
    : await rows<{ id: string }>(db, 'SELECT id FROM affiliates WHERE sub_account_id = $1 AND account_id = $2 AND parent_affiliate_id = ANY ($3::uuid[]) AND deleted_at IS NULL ORDER BY id', [
        place.subAccountId,
        place.accountId,
        theirs.map((a) => a.id),
      ]);
  const ids = [...new Set([...theirs, ...kept, ...recruits].map((a) => a.id))].sort();
  await lockRecords(db, place, ids);
  const locked = new Map<string, AffiliateRow>();
  for (const id of ids) {
    const row = await loadAffiliate(db, place, id, true);
    if (row) locked.set(id, row);
  }
  for (const programId of [...new Set(theirs.map((a) => a.program_id))].sort()) await lockKey(db, 'affiliates.chain', place.subAccountId, programId);
  const into = new Map<string, string>();
  for (const { id } of theirs) {
    const row = locked.get(id);
    const keeper = row === undefined ? undefined : kept.find((k) => k.program_id === row.program_id);
    if (row !== undefined && keeper !== undefined && row.status !== 'removed' && row.deleted_at === null) into.set(row.id, keeper.id);
  }
  const under = into.size === 0
    ? []
    : await rows<{ id: string }>(db, 'SELECT id FROM affiliates WHERE sub_account_id = $1 AND account_id = $2 AND parent_affiliate_id = ANY ($3::uuid[]) AND deleted_at IS NULL ORDER BY id', [
        place.subAccountId,
        place.accountId,
        [...into.keys()],
      ]);
  for (const { id } of under) {
    if (locked.has(id)) continue;
    const row = await loadAffiliate(db, place, id, true);
    if (row) locked.set(id, row);
  }
  const recruiterOf = async (row: AffiliateRow): Promise<string | null> => {
    let parent = row.parent_affiliate_id;
    for (let hop = 0; hop < 10 && parent !== null; hop++) {
      const target = into.get(parent);
      if (target === undefined) break;
      parent = target === row.id ? (locked.get(parent)?.parent_affiliate_id ?? null) : target;
    }
    if (parent === row.parent_affiliate_id) return parent;
    if (parent === row.id || (parent !== null && (await wouldLoop(db, place, row.id, parent)))) return row.parent_affiliate_id;
    return parent;
  };
  const now = isoNow(context);
  for (const row of [...locked.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const theirsToo = theirs.some((a) => a.id === row.id);
    const parentAffiliateId = await recruiterOf(row);
    if (!theirsToo && parentAffiliateId === row.parent_affiliate_id) continue;
    const next = { ...affiliateStateOf(row), parentAffiliateId, ...(theirsToo ? { contactId: keptId } : {}), ...(into.has(row.id) ? { status: 'removed' as const } : {}) };
    await changeAffiliate(context, db, place, row, next, now);
  }
  const owned = theirs.filter((a) => locked.has(a.id)).map((a) => a.id);
  await followReferrals(context, db, place, keptId, mergedId, into, owned);
  await followCommissions(context, db, place, keptId, mergedId, into);
}

async function followReferrals(context: ToolContext, db: ClientBase, place: Place, keptId: string, mergedId: string, into: ReadonlyMap<string, string>, owned: readonly string[]): Promise<void> {
  const found = await rows<ReferralRow>(
    db,
    `SELECT id, affiliate_id, contact_id, source, at, expires_at, self_referral, version::text AS version FROM affiliate_referrals
      WHERE sub_account_id = $1 AND account_id = $2
        AND (contact_id = $3 OR affiliate_id = ANY ($4::uuid[]) OR (affiliate_id = ANY ($5::uuid[]) AND contact_id = $6 AND NOT self_referral))
      ORDER BY id FOR UPDATE`,
    [place.subAccountId, place.accountId, mergedId, [...into.keys()], [...owned], keptId],
  );
  if (found.length === 0) return;
  const affiliates = [...new Set(found.map((r) => into.get(r.affiliate_id) ?? r.affiliate_id))];
  const owners = new Map((await rows<{ id: string; contact_id: string }>(db, 'SELECT id, contact_id FROM affiliates WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, affiliates])).map((a) => [a.id, a.contact_id]));
  for (const r of found) {
    const affiliateId = into.get(r.affiliate_id) ?? r.affiliate_id;
    const contactId = r.contact_id === mergedId ? keptId : r.contact_id;
    const selfReferral = r.self_referral || (contactId !== null && contactId === owners.get(affiliateId));
    if (affiliateId === r.affiliate_id && contactId === r.contact_id && selfReferral === r.self_referral) continue;
    const saved = await one<{ version: string }>(
      db,
      'UPDATE affiliate_referrals SET affiliate_id = $4, contact_id = $5, self_referral = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
      [place.subAccountId, place.accountId, r.id, affiliateId, contactId, selfReferral],
    );
    changed(context, REFERRAL_KIND, r.id, { value: referralState(r), version: Number(r.version) }, {
      value: referralState({ ...r, affiliate_id: affiliateId, contact_id: contactId, self_referral: selfReferral }),
      version: Number(saved?.version ?? Number(r.version) + 1),
    });
  }
}

async function followCommissions(context: ToolContext, db: ClientBase, place: Place, keptId: string, mergedId: string, into: ReadonlyMap<string, string>): Promise<void> {
  const found = await rows<{ id: string; affiliate_id: string; customer_contact_id: string | null; waiting: boolean }>(
    db,
    `SELECT c.id, c.affiliate_id, c.customer_contact_id,
            EXISTS (SELECT 1 FROM affiliate_payouts p WHERE p.sub_account_id = c.sub_account_id AND p.account_id = c.account_id AND p.id = c.payout_id AND p.status = 'pending') AS waiting
       FROM affiliate_commissions c
      WHERE c.sub_account_id = $1 AND c.account_id = $2 AND (c.customer_contact_id = $3 OR c.affiliate_id = ANY ($4::uuid[])) ORDER BY c.id FOR UPDATE OF c`,
    [place.subAccountId, place.accountId, mergedId, [...into.keys()]],
  );
  const moves = found
    .map((c) => ({ id: c.id, affiliateId: c.waiting ? c.affiliate_id : (into.get(c.affiliate_id) ?? c.affiliate_id), customer: c.customer_contact_id === mergedId ? keptId : c.customer_contact_id, was: c }))
    .filter((m) => m.affiliateId !== m.was.affiliate_id || m.customer !== m.was.customer_contact_id);
  if (moves.length === 0) return;
  const before = new Map((await loadCommissions(db, place, moves.map((m) => m.id))).map((c) => [c.id, c]));
  for (const m of moves) {
    await db.query('UPDATE affiliate_commissions SET affiliate_id = $4, customer_contact_id = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, m.id, m.affiliateId, m.customer]);
  }
  for (const c of await loadCommissions(db, place, moves.map((m) => m.id))) commissionSaved(context, c, before.get(c.id) ?? null);
}

export async function checkAffiliateMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<MergeCheck> {
  if (merge.kind !== CONTACT_KIND) return {};
  const found = await one<{ affiliates: string; referrals: string; commissions: string }>(
    dbOf(context),
    `WITH theirs AS (
       SELECT a.id, a.program_id, a.status, a.deleted_at FROM affiliates a
        WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.contact_id = $3
          AND EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = a.sub_account_id AND r.account_id = a.account_id AND r.id = a.id)
     ), closing AS (
       SELECT t.id FROM theirs t
        WHERE t.status <> 'removed' AND t.deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM affiliates k WHERE k.sub_account_id = $1 AND k.account_id = $2 AND k.contact_id = $4 AND k.status <> 'removed' AND k.deleted_at IS NULL AND k.program_id = t.program_id)
     )
     SELECT (SELECT count(*) FROM theirs) AS affiliates,
            (SELECT count(*) FROM affiliate_referrals r
              WHERE r.sub_account_id = $1 AND r.account_id = $2
                AND (r.contact_id = $3 OR r.affiliate_id IN (SELECT id FROM closing)
                     OR (r.affiliate_id IN (SELECT id FROM theirs) AND r.contact_id = $4 AND NOT r.self_referral))) AS referrals,
            (SELECT count(*) FROM affiliate_commissions c
              WHERE c.sub_account_id = $1 AND c.account_id = $2
                AND (c.customer_contact_id = $3
                     OR (c.affiliate_id IN (SELECT id FROM closing)
                         AND NOT EXISTS (SELECT 1 FROM affiliate_payouts p WHERE p.sub_account_id = c.sub_account_id AND p.account_id = c.account_id AND p.id = c.payout_id AND p.status = 'pending')))) AS commissions`,
    [place.subAccountId, place.accountId, merge.mergedId, merge.keptId],
  );
  return { moves: { affiliates: Number(found?.affiliates ?? 0), referrals: Number(found?.referrals ?? 0), commissions: Number(found?.commissions ?? 0) } };
}

export function mergeUndoTargets(): Readonly<Record<string, RecordUndoTarget>> {
  const versionOf = async (db: ClientBase, table: string, place: Place, id: string): Promise<number | null> => {
    const row = await one<{ version: string }>(db, `SELECT version::text AS version FROM ${table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [place.subAccountId, place.accountId, id]);
    return row ? Number(row.version) : null;
  };
  const field = (state: unknown, key: string): unknown => (state !== null && typeof state === 'object' ? (state as Record<string, unknown>)[key] : undefined);
  const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  return {
    [CONTACT_MERGE_KIND]: {
      lockVersion: (db, place, id) =>
        one<{ version: string }>(db, 'SELECT version::text AS version FROM affiliate_contact_merges WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]).then((r) => (r ? Number(r.version) : null)),
      async restore(db, place, id, state) {
        const keptTo = text(field(state, 'keptId'));
        if (keptTo === null) {
          const gone = await one<{ version: string }>(db, 'DELETE FROM affiliate_contact_merges WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version', [place.subAccountId, place.accountId, id]);
          return { version: Number(gone?.version ?? 0) + 1 };
        }
        const mergedId = text(field(state, 'mergedId'));
        if (mergedId === null) throw new Error(`contact merge ${id}: its line names no merged Contact`);
        const saved = await one<{ version: string }>(
          db,
          `INSERT INTO affiliate_contact_merges (sub_account_id, account_id, id, merged_id, kept_id, email_hash, merged_made_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (sub_account_id, account_id, merged_id) DO UPDATE SET kept_id = EXCLUDED.kept_id, email_hash = EXCLUDED.email_hash, merged_made_at = EXCLUDED.merged_made_at, version = affiliate_contact_merges.version + 1
           RETURNING version::text AS version`,
          [place.subAccountId, place.accountId, id, mergedId, keptTo, text(field(state, 'emailHash')), text(field(state, 'mergedMadeAt'))],
        );
        return { version: Number(saved?.version ?? 1) };
      },
    },
    [REFERRAL_KIND]: {
      after: [AFFILIATE_KIND],
      lockVersion: (db, place, id) => versionOf(db, 'affiliate_referrals', place, id),
      async restore(db, place, id, state) {
        const affiliateId = text(field(state, 'affiliateId'));
        if (affiliateId === null) throw new Error(`referral ${id}: a referral is never unmade by undo`);
        const saved = await one<{ version: string }>(
          db,
          'UPDATE affiliate_referrals SET affiliate_id = $4, contact_id = $5, self_referral = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
          [place.subAccountId, place.accountId, id, affiliateId, text(field(state, 'contactId')), field(state, 'selfReferral') === true],
        );
        if (!saved) throw new Error(`referral ${id} is gone`);
        return { version: Number(saved.version) };
      },
    },
    [COMMISSION_KIND]: {
      after: [AFFILIATE_KIND],
      lockVersion: (db, place, id) => versionOf(db, 'affiliate_commissions', place, id),
      async restore(db, place, id, state) {
        const affiliateId = text(field(state, 'affiliateId'));
        if (affiliateId === null) throw new Error(`commission ${id}: a commission is never unmade by undo`);
        const saved = await one<{ version: string }>(
          db,
          'UPDATE affiliate_commissions SET affiliate_id = $4, customer_contact_id = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
          [place.subAccountId, place.accountId, id, affiliateId, text(field(state, 'customerContactId'))],
        );
        if (!saved) throw new Error(`commission ${id} is gone`);
        return { version: Number(saved.version) };
      },
      async afterUndo(context, place, items) {
        for (const c of await loadCommissions(dbOf(context), place, items.map((i) => i.recordId))) commissionEvent(context, c, false);
      },
    },
  };
}
