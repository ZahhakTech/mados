// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, dbOf, listKey, readCursor, recordTool, rows, writeCursor } from '@mados/record-core';
import { seesNothing, type AnyTool, type RecordVisibility, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { PageInput } from '../schemas.ts';
import { MODULE } from '../store.ts';

const Held = z.object({ count: z.number().int().nonnegative(), bytes: z.number().int().nonnegative() });
const Storage = z.object({
  files: Held,
  olderVersions: Held,
  trash: Held,
  bytes: z.number().int().nonnegative(),
});

const SORTS = ['size', 'name'] as const;

interface UsageRow {
  sub_account_id: string;
  live_files: string;
  live_bytes: string;
  older_count: string;
  older_bytes: string;
  trash_files: string;
  trash_bytes: string;
}

const USAGE_SQL = `
  WITH f AS (
    SELECT f.sub_account_id, f.id, f.deleted_at IS NULL AS live, v.storage_key AS current_key, v.size AS current_size
      FROM media_files f
      JOIN media_file_versions v ON v.sub_account_id = f.sub_account_id AND v.account_id = f.account_id AND v.file_id = f.id AND v.version = f.file_version
     WHERE f.account_id = $1 AND f.sub_account_id = ANY ($2::uuid[]) AND f.purged_at IS NULL
  ),
  other AS (
    SELECT DISTINCT f.sub_account_id, f.id, f.live, v.storage_key, v.size
      FROM f
      JOIN media_file_versions v ON v.sub_account_id = f.sub_account_id AND v.account_id = $1 AND v.file_id = f.id
     WHERE v.storage_key <> f.current_key
  ),
  files AS (
    SELECT sub_account_id,
           count(*) FILTER (WHERE live) AS live_files,
           coalesce(sum(current_size) FILTER (WHERE live), 0) AS live_bytes,
           count(*) FILTER (WHERE NOT live) AS trash_files,
           coalesce(sum(current_size) FILTER (WHERE NOT live), 0) AS trash_bytes
      FROM f GROUP BY sub_account_id
  ),
  others AS (
    SELECT sub_account_id,
           count(*) FILTER (WHERE live) AS older_count,
           coalesce(sum(size) FILTER (WHERE live), 0) AS older_bytes,
           coalesce(sum(size) FILTER (WHERE NOT live), 0) AS trash_bytes
      FROM other GROUP BY sub_account_id
  )
  SELECT files.sub_account_id, files.live_files::text, files.live_bytes::text,
         coalesce(others.older_count, 0)::text AS older_count, coalesce(others.older_bytes, 0)::text AS older_bytes,
         files.trash_files::text, (files.trash_bytes + coalesce(others.trash_bytes, 0))::text AS trash_bytes
    FROM files LEFT JOIN others ON others.sub_account_id = files.sub_account_id`;

async function subAccountsRead(context: ToolContext): Promise<Map<string, string>> {
  const db = dbOf(context);
  const here = context.tenant.subAccountId;
  if (here !== null) {
    const { rows: own } = await db.query<{ name: string }>('SELECT name FROM sub_accounts WHERE account_id = $1 AND id = $2', [context.tenant.accountId, here]);
    return new Map([[here, own[0]?.name ?? '']]);
  }
  const { rows: live } = await db.query<{ id: string; name: string }>(
    `SELECT id, name FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL
       AND ($2::uuid[] IS NULL OR id = ANY($2) AND ($3::uuid IS NULL OR brand_id = $3)) ORDER BY id`,
    [context.tenant.accountId, context.visibility.subAccounts ?? null, context.tenant.brandId ?? null],
  );
  const ids = live.map((row) => row.id);
  const sight = context.visibilityAcross ? await context.visibilityAcross(ids) : new Map<string, RecordVisibility>();
  if (!context.visibilityAcross) for (const id of ids) sight.set(id, await context.visibilityIn(id));
  const out = new Map<string, string>();
  for (const row of live) {
    const seen = sight.get(row.id);
    if (seen !== undefined && !seesNothing(seen)) out.set(row.id, row.name);
  }
  return out;
}

export function usageTools(): AnyTool[] {
  const summary = recordTool({
    name: 'media.usage.summary',
    title: 'Sum media storage per Sub-account',
    description:
      "Use this to see how much file storage each media library holds: per Sub-account, its live files (count and their current versions' bytes), the earlier versions those files keep (each stored copy of bytes once, those an undone edit set aside included), and its trash (files not yet purged and every version they hold, which emptying the trash frees), with the three together. From the Account, every live Sub-account you reach and may view Media in; in a Sub-account, that one alone. Purged files count nowhere; a file past its purge date still counts in the trash until its bytes are removed. Sorted by size (all three together, largest first) or by name, searchable by Sub-account name (q); totals cover every Sub-account the search finds, not only the page.",
    input: z.object({ ...PageInput, q: z.string().max(255).optional(), sort: z.enum(SORTS).optional(), direction: z.enum(['asc', 'desc']).optional() }),
    output: z.object({
      subAccounts: z.array(Storage.extend({ subAccountId: Id, name: z.string() })),
      totals: Storage,
      count: z.number().int().nonnegative(),
      cursor: z.string().nullable(),
    }),
    tables: [],
    actionClass: 'read',
    scope: 'either',
    reportsOnPlaces: true,
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { q: 'Harbor', sort: 'name' }],
    handler: async (input, context) => {
      const names = await subAccountsRead(context);
      const q = input.q?.trim().toLowerCase() ?? '';
      const ids = [...names].filter(([, name]) => q === '' || name.toLowerCase().includes(q)).map(([id]) => id);
      const found = ids.length === 0 ? [] : await rows<UsageRow>(dbOf(context), USAGE_SQL, [context.tenant.accountId, ids]);
      const byId = new Map(found.map((r) => [r.sub_account_id, r]));
      const all = ids.map((id) => {
        const r = byId.get(id);
        const files = { count: Number(r?.live_files ?? 0), bytes: Number(r?.live_bytes ?? 0) };
        const olderVersions = { count: Number(r?.older_count ?? 0), bytes: Number(r?.older_bytes ?? 0) };
        const trash = { count: Number(r?.trash_files ?? 0), bytes: Number(r?.trash_bytes ?? 0) };
        return { subAccountId: id, name: names.get(id) ?? '', files, olderVersions, trash, bytes: files.bytes + olderVersions.bytes + trash.bytes };
      });
      const sort = input.sort ?? 'size';
      const sign = (input.direction ?? (sort === 'size' ? 'desc' : 'asc')) === 'desc' ? -1 : 1;
      const byName = (a: (typeof all)[number], b: (typeof all)[number]) => a.name.localeCompare(b.name) || (a.subAccountId < b.subAccountId ? -1 : 1);
      all.sort((a, b) => (sort === 'size' && a.bytes !== b.bytes ? (a.bytes - b.bytes) * sign : sort === 'name' ? byName(a, b) * sign : byName(a, b)));
      const sum = (pick: (row: (typeof all)[number]) => { count: number; bytes: number }) =>
        all.reduce((total, row) => ({ count: total.count + pick(row).count, bytes: total.bytes + pick(row).bytes }), { count: 0, bytes: 0 });
      const totals = { files: sum((r) => r.files), olderVersions: sum((r) => r.olderVersions), trash: sum((r) => r.trash), bytes: all.reduce((total, r) => total + r.bytes, 0) };
      const key = listKey({ list: 'media.usage.summary', q, sort, direction: input.direction ?? null });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const limit = input.limit ?? 50;
      return {
        subAccounts: all.slice(offset, offset + limit),
        totals,
        count: all.length,
        cursor: offset + limit < all.length ? writeCursor(offset + limit, key) : null,
      };
    },
  });
  return [summary];
}
