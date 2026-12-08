// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { findRecords, loadFields, hiddenKeys, one, rows, tagOut, tagsByIds, valuesByKey, type KindHooks, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { RecordVisibility } from '@mados/tools';
import type { ClientBase } from 'pg';
import { rowUndoTarget } from './common.ts';

export const PRODUCT_KIND = 'product';

export async function addProductRecord(db: ClientBase, place: Place, id: string): Promise<void> {
  await db.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, '${PRODUCT_KIND}', $3)`, [place.subAccountId, place.accountId, id]);
  await db.query(`INSERT INTO record_state (sub_account_id, account_id, record_id, kind) VALUES ($1, $2, $3, '${PRODUCT_KIND}')`, [place.subAccountId, place.accountId, id]);
}

export async function mirrorProductTrash(db: ClientBase, place: Place, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query(
    `UPDATE records r SET deleted_at = coalesce(p.trashed_at, p.deleted_at), version = r.version + 1
       FROM payments.products p
      WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.id = ANY ($3::uuid[]) AND r.kind = '${PRODUCT_KIND}'
        AND p.sub_account_id = r.sub_account_id AND p.account_id = r.account_id AND p.id = r.id
        AND r.deleted_at IS DISTINCT FROM coalesce(p.trashed_at, p.deleted_at)`,
    [place.subAccountId, place.accountId, [...new Set(ids)]],
  );
}

export const productUndoTarget: RecordUndoTarget = {
  ...rowUndoTarget('product'),
  async afterUndo(context, place, items) {
    await mirrorProductTrash(context.db as ClientBase, place, items.map((i) => i.recordId));
  },
};

async function madeWithStandingProduct(db: ClientBase, place: Place, kind: 'price' | 'variant', id: string): Promise<boolean> {
  const table = kind === 'price' ? 'prices' : 'variants';
  const found = await one<{ made: boolean }>(
    db,
    `SELECT true AS made FROM payments.${table} x
       JOIN payments.products p ON p.sub_account_id = x.sub_account_id AND p.account_id = x.account_id AND p.id = x.product_id AND p.deleted_at IS NULL
       JOIN activity_log_lines l ON l.account_id = x.account_id AND l.sub_account_id = x.sub_account_id AND l.record_kind = $4 AND l.record_id = x.id AND (l.before IS NULL OR l.before = 'null'::jsonb)
      WHERE x.sub_account_id = $1 AND x.account_id = $2 AND x.id = $3
        AND EXISTS (SELECT 1 FROM activity_log_lines m WHERE m.account_id = l.account_id AND m.sub_account_id = l.sub_account_id AND m.entry_id = l.entry_id
                     AND m.record_kind = $5 AND m.record_id = x.product_id AND (m.before IS NULL OR m.before = 'null'::jsonb))
        AND EXISTS (SELECT 1 FROM pg_catalog.pg_locks k
                     WHERE k.locktype = 'advisory' AND k.pid = pg_catalog.pg_backend_pid() AND k.granted AND k.objsubid = 1
                       AND ((k.classid::bigint << 32) | k.objid::bigint) = hashtextextended('activity-log.undo:' || $2::text || ':' || l.entry_id::text, 0))
      LIMIT 1`,
    [place.subAccountId, place.accountId, id, kind, PRODUCT_KIND],
  );
  return found?.made === true;
}

export function productPartUndoTarget(kind: 'price' | 'variant'): RecordUndoTarget {
  const row = rowUndoTarget(kind);
  return {
    ...row,
    after: [PRODUCT_KIND],
    async restore(db, place, id, state) {
      if (state === null && (await madeWithStandingProduct(db, place, kind, id))) {
        const now = await one<{ version: string }>(db, `SELECT version FROM payments.${kind === 'price' ? 'prices' : 'variants'} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id]);
        return { version: Number(now?.version ?? 0) };
      }
      return row.restore(db, place, id, state);
    },
  };
}

export const productHooks: KindHooks = {
  sees: (_context, _place, records) => Promise.resolve(new Set(records.map((r) => r.id))),
  query: () => Promise.resolve({ owned: () => 'TRUE' }),
};

export async function productShared(
  db: ClientBase,
  place: Place,
  ids: readonly string[],
  visibility: RecordVisibility | null,
): Promise<Map<string, { tags: ReturnType<typeof tagOut>[]; fields: Record<string, unknown> }>> {
  const out = new Map<string, { tags: ReturnType<typeof tagOut>[]; fields: Record<string, unknown> }>();
  if (ids.length === 0) return out;
  const records = [...(await findRecords(db, place, ids)).values()].filter((r) => r.kind === PRODUCT_KIND);
  const tags = new Map((await tagsByIds(db, place, [...new Set(records.flatMap((r) => r.tagIds))])).filter((t) => t.deletedAt === null).map((t) => [t.id, tagOut(t)]));
  const defs = await loadFields(db, place, PRODUCT_KIND);
  const hidden = visibility === null ? new Set<string>() : hiddenKeys(defs, visibility);
  for (const r of records) out.set(r.id, { tags: r.tagIds.flatMap((id) => tags.get(id) ?? []), fields: valuesByKey(defs, r.fields, hidden) });
  return out;
}

export async function productRowsOf<T extends { id: string }>(db: ClientBase, place: Place, ids: readonly string[]): Promise<T[]> {
  if (ids.length === 0) return [];
  const found = await rows<T>(db, 'SELECT * FROM payments.products WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, [...ids]]);
  const byId = new Map(found.map((r) => [r.id, r]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}
