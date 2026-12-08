// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from 'pg';

export interface ObjectsResult {
  restored: number;
  missing: string[];
}

interface Listed {
  name: string;
  generation: string;
  timeDeleted?: string;
}

export async function restoreObjects(options: {
  pool: Pick<Pool, 'query'>;
  accountId: string;
  subAccountId?: string | null;
  bucket: string;
  token: string;
  storage?: string;
  fetch?: typeof fetch;
}): Promise<ObjectsResult> {
  const send = options.fetch ?? fetch;
  const base = `${(options.storage ?? 'https://storage.googleapis.com').replace(/\/$/, '')}/storage/v1/b/${encodeURIComponent(options.bucket)}/o`;
  const headers = { authorization: `Bearer ${options.token}` };
  const { rows } = await options.pool.query<{ prefix: string }>(
    `SELECT DISTINCT storage_prefix AS prefix FROM public.membership_videos
      WHERE account_id = $1 AND ($2::uuid IS NULL OR sub_account_id = $2) AND deleted_at IS NULL AND storage_prefix <> ''
      ORDER BY 1`,
    [options.accountId, options.subAccountId ?? null],
  );
  const list = async (prefix: string, softDeleted: boolean): Promise<Listed[]> => {
    const out: Listed[] = [];
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams({ prefix, fields: 'items(name,generation,timeDeleted),nextPageToken', ...(softDeleted ? { softDeleted: 'true' } : {}), ...(pageToken ? { pageToken } : {}) });
      const response = await send(`${base}?${query.toString()}`, { headers });
      if (!response.ok) throw new Error(`Cloud Storage refused to list ${prefix}${softDeleted ? ' (soft deleted)' : ''}: ${response.status}`);
      const page = (await response.json()) as { items?: Listed[]; nextPageToken?: string };
      for (const item of page.items ?? []) out.push(item);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  };
  let restored = 0;
  const missing: string[] = [];
  for (const { prefix } of rows) {
    const live = new Set((await list(prefix, false)).map((o) => o.name));
    const newest = new Map<string, Listed>();
    for (const o of await list(prefix, true)) {
      if (live.has(o.name)) continue;
      const kept = newest.get(o.name);
      if (!kept || BigInt(o.generation) > BigInt(kept.generation)) newest.set(o.name, o);
    }
    if (live.size === 0 && newest.size === 0) {
      missing.push(prefix);
      continue;
    }
    for (const o of newest.values()) {
      const response = await send(`${base}/${encodeURIComponent(o.name)}/restore?generation=${encodeURIComponent(o.generation)}&ifGenerationMatch=0`, { method: 'POST', headers });
      if (response.status === 412) continue;
      if (!response.ok) throw new Error(`Cloud Storage refused to restore ${o.name}#${o.generation}: ${response.status}`);
      restored++;
    }
  }
  return { restored, missing };
}
