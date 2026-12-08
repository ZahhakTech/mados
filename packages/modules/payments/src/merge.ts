// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { unchangedSince } from '@mados/outbox';
import type { MergeCheck, Place, RecordMerge, RecordUndoTarget } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import { KIND_TABLES, dbOf, invalid, logRow, one, rows, snap, type LineKind } from './common.ts';

const MOVES: readonly LineKind[] = ['invoice', 'payment', 'order', 'checkout', 'subscription', 'invoice-schedule', 'saved-card', 'gift-card'];

const MOVE_PASSES = 4;

async function followCompanyMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  const db = dbOf(context);
  const found = await rows<{ id: string }>(db, 'SELECT id FROM payments.invoices WHERE sub_account_id = $1 AND account_id = $2 AND company_id = $3 ORDER BY id FOR UPDATE', [
    place.subAccountId,
    place.accountId,
    merge.mergedId,
  ]);
  for (const { id } of found) {
    const before = await snap(db, 'invoice', place, id);
    await db.query('UPDATE payments.invoices SET company_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id, merge.keptId]);
    await logRow(context, 'invoice', place, id, before);
  }
}

export async function followPaymentsMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  if (merge.kind === 'company') return followCompanyMerge(context, place, merge);
  if (merge.kind !== 'contact') return;
  const db = dbOf(context);
  for (let pass = 0; pass < MOVE_PASSES; pass++) {
    let moved = 0;
    for (const kind of MOVES) {
      const table = KIND_TABLES[kind];
      const found = await rows<{ id: string }>(db, `SELECT id FROM payments.${table} WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 ORDER BY id FOR UPDATE`, [
        place.subAccountId,
        place.accountId,
        merge.mergedId,
      ]);
      for (const { id } of found) {
        const before = await snap(db, kind, place, id);
        await db.query(`UPDATE payments.${table} SET contact_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id, merge.keptId]);
        await logRow(context, kind, place, id, before);
      }
      moved += found.length;
    }
    if (moved === 0) break;
  }
  const drafts = await rows<{ id: string; recipients: { contactId: string }[] }>(
    db,
    `SELECT id, recipients FROM payments.estimates WHERE sub_account_id = $1 AND account_id = $2 AND state = 'draft' AND recipient_tokens = '[]'::jsonb
        AND recipients @> jsonb_build_array(jsonb_build_object('contactId', $3::text)) ORDER BY id FOR UPDATE`,
    [place.subAccountId, place.accountId, merge.mergedId],
  );
  for (const draft of drafts) {
    const ids = [...new Set(draft.recipients.map((r) => (r.contactId === merge.mergedId ? merge.keptId : r.contactId)))];
    const before = await snap(db, 'estimate', place, draft.id);
    await db.query('UPDATE payments.estimates SET recipients = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      draft.id,
      JSON.stringify(ids.map((contactId) => ({ contactId }))),
    ]);
    await logRow(context, 'estimate', place, draft.id, before);
  }
  await followReviewMerge(context, place, merge);
}

async function followReviewMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  const db = dbOf(context);
  const reviews = await rows<{ id: string; product_id: string; via: string; deleted_at: Date | null }>(
    db,
    'SELECT id, product_id, via, deleted_at FROM payments.product_reviews WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 ORDER BY id FOR UPDATE',
    [place.subAccountId, place.accountId, merge.mergedId],
  );
  for (const review of reviews) {
    const kept =
      review.via !== 'order-link' || review.deleted_at !== null
        ? undefined
        : await one<{ id: string }>(
            db,
            "SELECT id FROM payments.product_reviews WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND product_id = $4 AND via = 'order-link' AND deleted_at IS NULL",
            [place.subAccountId, place.accountId, merge.keptId, review.product_id],
          );
    const before = await snap(db, 'product-review', place, review.id);
    await db.query(
      `UPDATE payments.product_reviews SET contact_id = $4${kept ? ', deleted_at = now()' : ''}, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
      [place.subAccountId, place.accountId, review.id, merge.keptId],
    );
    await logRow(context, 'product-review', place, review.id, before);
  }
  const links = await rows<{ id: string }>(db, 'SELECT id FROM payments.order_review_links WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 ORDER BY id FOR UPDATE', [
    place.subAccountId,
    place.accountId,
    merge.mergedId,
  ]);
  for (const { id } of links) {
    const before = await snap(db, 'order-review-link', place, id);
    await db.query('UPDATE payments.order_review_links SET contact_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id, merge.keptId]);
    await logRow(context, 'order-review-link', place, id, before);
  }
}

const MOVED = new Set<string>(MOVES);

const foundWhole = new WeakMap<object, Set<string>>();

const MOVED_WORDS: Record<string, string> = {
  invoice: 'an invoice',
  payment: 'a payment',
  order: 'an order',
  checkout: 'a checkout',
  subscription: 'a subscription',
  'invoice-schedule': 'a recurring invoice',
  'saved-card': 'a saved card',
  'gift-card': 'a gift card',
};

async function mergeUndoneWhole(context: ToolContext, place: Place, kind: LineKind, recordId: string): Promise<void> {
  const db = dbOf(context);
  const MOVE = "l.before ? 'contact_id' AND l.after ? 'contact_id' AND l.before->>'contact_id' IS DISTINCT FROM l.after->>'contact_id'";
  const under = await one<{ entry_id: string }>(
    db,
    `SELECT m.entry_id FROM (
        SELECT DISTINCT l.entry_id FROM activity_log_lines l
         WHERE l.account_id = $1 AND l.sub_account_id = $2 AND l.record_kind = $3 AND l.record_id = $4 AND ${MOVE}) m
      WHERE EXISTS (
        SELECT 1 FROM pg_catalog.pg_locks k
         WHERE k.locktype = 'advisory' AND k.pid = pg_catalog.pg_backend_pid() AND k.granted AND k.objsubid = 1
           AND ((k.classid::bigint << 32) | k.objid::bigint) = hashtextextended('activity-log.undo:' || $1::text || ':' || m.entry_id::text, 0))
      LIMIT 1`,
    [place.accountId, place.subAccountId, kind, recordId],
  );
  if (!under) return;
  const xact = await one<{ id: string }>(db, 'SELECT pg_catalog.pg_current_xact_id()::text AS id');
  const key = `${under.entry_id}:${xact?.id ?? ''}`;
  const passed = foundWhole.get(db) ?? new Set<string>();
  if (passed.has(key)) return;
  const lines = await rows<{ record_kind: string; record_id: string; version_after: string }>(
    db,
    `SELECT l.record_kind, l.record_id, l.version_after FROM activity_log_lines l
      WHERE l.account_id = $1 AND l.sub_account_id = $2 AND l.entry_id = $3 AND l.record_kind = ANY($4::text[]) AND ${MOVE}
      ORDER BY l.line`,
    [place.accountId, place.subAccountId, under.entry_id, [...MOVED]],
  );
  const changed = new Map<string, number>();
  for (const line of lines) {
    const table = KIND_TABLES[line.record_kind as LineKind];
    const now = await one<{ version: string }>(db, `SELECT version FROM payments.${table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, line.record_id]);
    if (now && !(await unchangedSince(db, { ...line, sub_account_id: place.subAccountId }, Number(now.version)))) changed.set(line.record_kind, (changed.get(line.record_kind) ?? 0) + 1);
  }
  if (changed.size === 0) {
    passed.add(key);
    foundWhole.set(db, passed);
    return;
  }
  const what = [...changed.keys()].map((k) => MOVED_WORDS[k] ?? k).join(', ');
  throw invalid(
    'entryId',
    `This merge cannot be undone: ${what} moved with it changed since (paid, refunded, renewed or edited), and undoing only the rest would split one Contact's payments between two. Nothing was put back.`,
  );
}

export function mergeUndoTargets(targets: Readonly<Record<string, RecordUndoTarget>>): Record<string, RecordUndoTarget> {
  const out: Record<string, RecordUndoTarget> = { ...targets };
  for (const kind of MOVES) {
    const target = out[kind];
    if (!target) continue;
    out[kind] = {
      ...target,
      async mayUndo(context, place, recordId) {
        await target.mayUndo?.(context, place, recordId);
        await mergeUndoneWhole(context, place, kind, recordId);
      },
    };
  }
  return out;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export async function checkPaymentsMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<MergeCheck> {
  if (merge.kind !== 'contact') return {};
  const db = dbOf(context);
  const args = [place.subAccountId, place.accountId, merge.mergedId];
  const [counted] = await rows<{ links: string; documents: string; estimates: string }>(
    db,
    `SELECT
       (SELECT count(*) FROM payments.card_links l WHERE l.sub_account_id = $1 AND l.account_id = $2 AND l.contact_id = $3
           AND l.card_id IS NULL AND l.deleted_at IS NULL AND l.expires_at > now()) AS links,
       (SELECT count(DISTINCT r.document_id) FROM payments.document_recipients r
          JOIN payments.documents d ON d.sub_account_id = r.sub_account_id AND d.account_id = r.account_id AND d.id = r.document_id
         WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.contact_id = $3 AND r.deleted_at IS NULL
           AND d.deleted_at IS NULL AND d.status IN ('draft', 'sent')) AS documents,
       (SELECT count(*) FROM payments.estimates e WHERE e.sub_account_id = $1 AND e.account_id = $2 AND e.deleted_at IS NULL AND e.state = 'sent'
           AND e.recipients @> jsonb_build_array(jsonb_build_object('contactId', $3::text))) AS estimates`,
    args,
  );
  const links = Number(counted?.links ?? 0);
  const documents = Number(counted?.documents ?? 0);
  const estimates = Number(counted?.estimates ?? 0);
  const instead = 'or keep that Contact instead (swap which Contact stays).';
  const blockers: string[] = [];
  if (links > 0) {
    blockers.push(`The Contact merged away has ${plural(links, 'card link', 'card links')} still waiting for a card, which would be saved for that Contact: merge once the card is saved or the link has expired, ${instead}`);
  }
  if (documents > 0) {
    blockers.push(`The Contact merged away is a recipient of ${plural(documents, 'document', 'documents')} not yet completed, and a document's recipients never change: withdraw or finish it first, ${instead}`);
  }
  if (estimates > 0) {
    blockers.push(`The Contact merged away has ${plural(estimates, 'estimate', 'estimates')} sent and not yet answered, whose link answers as that Contact: merge once it is answered, ${instead}`);
  }
  return { blockers };
}
