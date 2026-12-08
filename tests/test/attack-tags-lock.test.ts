// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords, ok, records, rest } from './attack-records.ts';
import { key, live, manual, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const tags = (names: string[], id = key('tag')): Step => ({ id, kind: 'tags', action: 'add', tags: names, next: null });
const RECORDS = 40;

describe('tags under concurrent workflow steps', () => {
  it('regression: two workflows adding the same tags to the same Records at once deadlock inside: their tag steps fail and run again', async () => {
    const stamp = newId().slice(-6);
    const [a, b, c] = [`lock-a-${stamp}`, `lock-b-${stamp}`, `lock-c-${stamp}`];
    const ids = await records(h, RECORDS);
    const one = await live(h, manual([tags([a, b]), tags([c])]));
    const two = await live(h, manual([tags([c, b, a])]));
    const owner = rest(h);
    const half = Math.floor(RECORDS / 2);
    const calls = await Promise.all([
      owner.call('workflows.enrol', { workflowId: one.id, recordIds: ids.slice(0, half) }),
      owner.call('workflows.enrol', { workflowId: two.id, recordIds: [...ids].reverse().slice(0, half) }),
      owner.call('workflows.enrol', { workflowId: one.id, recordIds: ids.slice(half) }),
      owner.call('workflows.enrol', { workflowId: two.id, recordIds: [...ids].reverse().slice(half) }),
      ...[...ids].reverse().map((recordId) => owner.call('records.tags.add', { recordId, tags: [b, a] })),
    ]);
    const refused = calls.filter((o) => !o.ok).map((o) => (o.ok ? '' : `${o.error.code} ${o.error.message}`));
    expect(refused, `calls refused: ${JSON.stringify(refused)}; inside: ${JSON.stringify(h.unexpectedErrors.map((e) => `${e.tool}: ${e.error instanceof Error ? e.error.message : JSON.stringify(e.error)}`.slice(0, 200)))}`).toEqual([]);
    const byStatus = async () =>
      Object.fromEntries(
        (
          await h.pools.admin.query<{ status: string; n: number }>(
            'SELECT status, count(*)::int AS n FROM workflow_enrollments WHERE workflow_id = ANY($1) AND deleted_at IS NULL AND NOT test GROUP BY status',
            [[one.id, two.id]],
          )
        ).rows.map((r) => [r.status, r.n]),
      );
    const until = Date.now() + 60_000;
    let statuses = await byStatus();
    while (statuses['finished'] !== 2 * RECORDS && Date.now() < until) {
      await h.engine?.settle();
      await new Promise((resolve) => setTimeout(resolve, 500));
      statuses = await byStatus();
    }
    const stuck = (
      await h.pools.admin.query<{ status: string; log: unknown }>(
        "SELECT status, log FROM workflow_enrollments WHERE workflow_id = ANY($1) AND deleted_at IS NULL AND NOT test AND status <> 'finished' LIMIT 2",
        [[one.id, two.id]],
      )
    ).rows;
    expect(statuses, `Enrollments by status, after a minute: ${JSON.stringify(stuck).slice(0, 1500)}`).toEqual({ finished: 2 * RECORDS });

    const { rows: made } = await h.pools.admin.query<{ name: string; n: number }>(
      'SELECT lower(name) AS name, count(*)::int AS n FROM tags WHERE sub_account_id = $1 AND lower(name) = ANY($2) AND deleted_at IS NULL GROUP BY lower(name) ORDER BY 1',
      [h.world.subAccount('Acme').id, [a, b, c]],
    );
    expect(made, 'each tag made once').toEqual([a, b, c].sort().map((name) => ({ name, n: 1 })));

    const { rows: held } = await h.pools.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM record_tags rt JOIN tags t ON t.id = rt.tag_id AND t.sub_account_id = rt.sub_account_id
        WHERE rt.record_id = ANY($1) AND lower(t.name) = ANY($2)`,
      [ids, [a, b, c]],
    );
    expect(held[0]?.n, 'every Record holds each of the three tags once').toBe(3 * RECORDS);

    const inside = h.unexpectedErrors.splice(0).map((e) => `${e.tool}: ${e.error instanceof Error ? e.error.message : JSON.stringify(e.error)}`.slice(0, 300));
    const counted = inside.reduce<Record<string, number>>((n, e) => ({ ...n, [e]: (n[e] ?? 0) + 1 }), {});
    expect(inside, `failures inside: ${JSON.stringify(counted)}`).toEqual([]);
    ok(await owner.call('workflows.problems.list', { workflowId: one.id }), 'reading problems');
  });
});
