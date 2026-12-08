// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { download } from '../test/attack-contacts.ts';
import { OWNER, b64, bootRecords, loggedBy } from '../test/attack-records.ts';
import { note, ok, requireTestMachine, rest } from './seed.ts';

const ROWS = 5000;
const MIN = 60_000;

let h: Harness;

beforeAll(async () => {
  requireTestMachine();
  h = await bootRecords();
}, 10 * MIN);

afterAll(async () => {
  await h?.close();
}, 10 * MIN);

interface ImportJob {
  id: string;
  status: string;
  rows: number;
  added: number;
  rejected: number;
  contactsAdded: number;
  rejectedFileId: string | null;
}

function csv(rows: readonly (readonly string[])[]): string {
  return rows.map((row) => row.map((cell) => (/[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)).join(',')).join('\r\n') + '\r\n';
}

const lineCount = (text: string) => text.split('\n').filter((line) => line.trim() !== '').length;

async function finished(d: Driver, id: string): Promise<ImportJob> {
  for (let waited = 0; ; waited += 1_000) {
    const job = ok<ImportJob>(await d.call('opportunities.import.get', { id }), 'reading the import');
    if (job.status === 'finished') return job;
    if (waited > 30 * MIN) throw new Error(`the import is still ${job.status}`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

describe('A CSV of 5,000 Opportunities', () => {
  it('a 5,000-row import finishes with every row counted, each deal live, one Activity log entry, and at most one notice for the owner of them all', async () => {
    const made = ok<{ id: string }>(await rest(h, OWNER, null).call('clients.create', { name: 'Clearview Windows', timeZone: 'America/New_York', country: 'US', currency: 'USD' }), 'adding the Sub-account');
    const d = (await h.signedIn(h.world.user(OWNER).email, { subAccountId: made.id })).driver('rest');
    const p = ok<{ id: string }>(await d.call('pipelines.create', { name: 'Replacements', stages: [{ name: 'New' }, { name: 'Proposal' }, { name: 'Won' }] }), 'making the pipeline');
    const ownerEmail = h.world.user(OWNER).email;
    const lines: string[][] = [['name', 'stage', 'value', 'owner', 'email']];
    for (let i = 0; i < ROWS; i++) lines.push([`Window replacement ${i}`, i % 500 === 7 ? 'Measured' : i % 2 ? 'Proposal' : 'New', `${1000 + i}.25`, ownerEmail, `clearview-${i}@example.com`]);
    const input = { fileName: 'windows.csv', contentBase64: b64(csv(lines)), pipelineId: p.id, mapping: { name: 'name', stage: 'stage', value: 'value', owner: 'ownerEmail', email: 'email' } };
    const t0 = performance.now();
    const { outcome, entries } = await loggedBy(h, 'opportunities.import.start', () => d.call('opportunities.import.start', input));
    const job = await finished(d, ok<ImportJob>(outcome, `importing ${ROWS} rows`).id);
    note(`SCALE opportunities.import.start: ${ROWS} rows in ${Math.round((performance.now() - t0) / 1000)} s`);
    const bad = Array.from({ length: ROWS }, (_, i) => i).filter((i) => i % 500 === 7).length;
    expect({ rows: job.rows, added: job.added, rejected: job.rejected, contactsAdded: job.contactsAdded, entries }).toEqual({ rows: ROWS, added: ROWS - bad, rejected: bad, contactsAdded: ROWS - bad, entries: 1 });
    const { rows: live } = await h.pools.admin.query<{ amount: string }>(
      `SELECT o.amount_micros::text AS amount FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.id = o.id
       WHERE o.pipeline_id = $1 AND r.deleted_at IS NULL`,
      [p.id],
    );
    expect(live.length).toBe(ROWS - bad);
    let want = 0n;
    for (let i = 0; i < ROWS; i++) if (i % 500 !== 7) want += BigInt(1000 + i) * 1_000_000n + 250_000n;
    expect(live.reduce((n, o) => n + BigInt(o.amount), 0n)).toBe(want);
    expect(lineCount(await download(h, d, job.rejectedFileId ?? ''))).toBe(bad + 1);
    const { rows: entry } = await h.pools.admin.query<{ id: string }>("SELECT id FROM activity_log WHERE sub_account_id = $1 AND action = 'opportunities.import.start' ORDER BY at DESC, id DESC LIMIT 1", [made.id]);
    const { rows } = await h.pools.admin.query<{ event_type: string; n: string }>(
      "SELECT event_type, count(*) AS n FROM outbox_events WHERE activity_id = $1 AND event_type IN ('records.owner.assigned', 'records.follower.added') GROUP BY event_type",
      [entry[0]?.id ?? null],
    );
    for (const r of rows) expect(Number(r.n), `${r.event_type} notices to the owner`).toBeLessThanOrEqual(1);
  }, 60 * MIN);
});
