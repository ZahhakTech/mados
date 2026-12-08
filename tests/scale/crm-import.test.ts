// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords } from '../test/attack-records.ts';
import { ADMIN, CITIES, FIRST_NAMES, LAST_NAMES, note, ok, requireTestMachine, rest, timedCall } from './seed.ts';

const ROWS = 1_000_000;
const MIN = 60_000;

let h: Harness;

beforeAll(async () => {
  requireTestMachine();
  h = await bootRecords();
}, 10 * MIN);

afterAll(async () => {
  await h?.close();
}, 10 * MIN);

interface ImportOut {
  id: string;
  status: string;
  rows: number;
  added: number;
  updated: number;
  rejected: number;
}

describe('A CSV of 1,000,000 rows', () => {
  it('regression: a 1,000,000-row import completes, its Activity log entry within the longest string JSON.stringify can make (contacts.import.csv.ac8)', async () => {
    const lines = ['First name,Last name,Email,Phone,City'];
    for (let i = 1; i <= ROWS; i++) {
      lines.push(`${FIRST_NAMES[i % 40]},${LAST_NAMES[(i * 13) % 40]},import${i}@bulk${i % 1000}.example,+1505${String(i).padStart(7, '0')},${CITIES[i % 10]}`);
    }
    const csv = Buffer.from(`${lines.join('\n')}\n`);
    const mapping = { 'First name': 'firstName', 'Last name': 'lastName', Email: 'email', Phone: 'phone', City: 'city' };
    const subAccountId = h.world.subAccount('Acme').id;
    const before = Number((await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM contacts WHERE sub_account_id = $1`, [subAccountId])).rows[0]?.n);

    const t0 = performance.now();
    const outcome = await rest(h, ADMIN).call('contacts.import.start', { fileName: 'million.csv', contentBase64: csv.toString('base64'), mapping, mode: 'add' });
    const seconds = Math.round((performance.now() - t0) / 1000);
    note(`SCALE import: ${ROWS} rows (${Math.round(csv.length / 1e6)} MB) answered in ${seconds} s: ${outcome.ok ? 'ok' : JSON.stringify(outcome.error).slice(0, 400)}`);
    for (const hidden of h.unexpectedErrors) note(`SCALE import: hidden behind internal: ${hidden.tool}: ${String((hidden.error as Error)?.stack ?? hidden.error).slice(0, 1500)}`);
    const started = ok<ImportOut>(outcome, 'importing a million rows');

    let job = started;
    for (let waited = 0; job.status !== 'finished' && waited < 60 * MIN; waited += 5_000) {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      job = ok<ImportOut>(await rest(h, ADMIN).call('contacts.import.get', { id: started.id }), 'reading the import');
    }
    note(`SCALE import: ${job.status}, ${job.added} added, ${job.updated} updated, ${job.rejected} rejected, ${Math.round((performance.now() - t0) / 1000)} s in all`);
    expect(job.status, 'the job completes').toBe('finished');
    expect(job.rows, 'every row read').toBe(ROWS);
    expect(job.added + job.updated + job.rejected, 'a result for every row, by count').toBe(ROWS);
    const results = Number(
      (await h.pools.admin.query<{ n: string }>(`SELECT jsonb_array_length(results) AS n FROM contact_imports WHERE sub_account_id = $1 AND id = $2`, [subAccountId, started.id])).rows[0]?.n,
    );
    expect(results, 'a result kept for every row').toBe(ROWS);
    expect(job.added, 'every row is a new Contact').toBe(ROWS);
    const listed = (await timedCall<{ count: number }>(h, rest(h, ADMIN), 'contacts.list', { filter: { field: 'email', op: 'contains', value: '@bulk' }, limit: 1 }, 'listing the imported Contacts', 10 * MIN)).data;
    expect(listed.count, 'every added Contact is in the list').toBe(ROWS);
    const after = Number((await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM contacts WHERE sub_account_id = $1`, [subAccountId])).rows[0]?.n);
    expect(after - before).toBe(ROWS);
  }, 90 * MIN);
});
