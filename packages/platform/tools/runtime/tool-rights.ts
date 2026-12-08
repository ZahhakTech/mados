// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from 'pg';
import type { Registry } from '../src/registry.ts';

export async function syncToolRights(migrator: Pool, registry: Registry): Promise<number> {
  const rows: { tool: string; module: string; action: string; own: boolean }[] = [];
  const included = (name: string): string[] => {
    const seen = new Set<string>([name]);
    const queue = [name];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      for (const inner of registry.get(next)?.includes ?? []) {
        if (!seen.has(inner)) {
          seen.add(inner);
          queue.push(inner);
        }
      }
    }
    seen.delete(name);
    return [...seen];
  };
  for (const tool of registry.tools) {
    const rights = [tool.permission, ...included(tool.name).flatMap((name) => registry.get(name)?.permission ?? [])];
    for (const [n, { module, action }] of rights.entries()) {
      if (!rows.some((r) => r.tool === tool.name && r.module === module && r.action === action)) rows.push({ tool: tool.name, module, action, own: n === 0 });
    }
  }
  const client = await migrator.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM tool_rights WHERE tool = ANY ($1::text[])', [registry.tools.map((t) => t.name)]);
    await client.query(
      `INSERT INTO tool_rights (tool, module, action, own)
       SELECT r.tool, r.module, r.action, r.own FROM jsonb_to_recordset($1::jsonb) AS r(tool text, module text, action text, own boolean)
       ON CONFLICT DO NOTHING`,
      [JSON.stringify(rows)],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return rows.length;
}
