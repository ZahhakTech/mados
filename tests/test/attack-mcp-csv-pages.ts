// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { call, execute, harnessAssistant, LEAN, resultOf } from './attack-mcp-code-mode.ts';
import { ok } from './attack-records.ts';

export async function checkCsvPages(h: Harness, owner: Driver, action: string, input: Record<string, unknown>, reference: { csv: string; count: number; fileName: string }, mode: 'lean' | 'code', afterFirst?: () => Promise<void>): Promise<void> {
  const who = harnessAssistant(h, 'Owner of Harbor', { subAccount: null });
  const differentAccount = harnessAssistant(h, 'Owner of Kestrel', { subAccount: null });
  const activity = async () => (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM activity_log WHERE action = $1', [action])).rows[0]?.n ?? 0;
  const before = await activity();
  let operationId: string | undefined = mode === 'lean' ? undefined : randomUUID();
  const args = { action, input };
  const asked = await call(h, who, 'actions_run_write', { ...args, operation_id: operationId }, LEAN);
  expect(asked.code).toBe('approval_required');
  const approval = (asked.data['error'] as { approval: { id: string; kind: string } }).approval;
  expect(approval.kind).toBe('bulk-export');
  expect(await activity()).toBe(before);
  ok(await owner.call('approvals.decide', { id: approval.id, decision: 'approve' }), 'approving the CSV export');

  let reconstructed = '';
  let offset: number | undefined;
  let pages = 0;
  do {
    const options = { approval_id: approval.id, operation_id: operationId, ...(offset === undefined ? {} : { csv_offset: offset }) };
    let data: Record<string, unknown>;
    if (mode === 'lean') {
      const answer = await call(h, who, 'actions_run_write', { ...args, ...options }, LEAN);
      expect(answer.ok, answer.message).toBe(true);
      data = answer.data;
    } else {
      const code = `async () => madOS.call(${JSON.stringify(action)}, ${JSON.stringify(input)}, ${JSON.stringify({ ...options, csv_page: true })})`;
      const answer = await execute(h, who, code);
      expect(JSON.stringify(answer.data).length, 'the script response cap').toBeLessThanOrEqual(24_000);
      data = resultOf<Record<string, unknown>>(answer, 'reading the CSV page from Code Mode');
    }
    expect(JSON.stringify(data).length, 'the action response cap').toBeLessThanOrEqual(mode === 'lean' ? 24_000 : 20_000);
    const page = data['csv_page'] as { operation_id?: string; next_offset?: number } | undefined;
    expect(page?.operation_id).toEqual(expect.stringMatching(/\S/));
    operationId ??= page?.operation_id;
    expect(data).toMatchObject({ count: reference.count, fileName: reference.fileName, csv_page: { operation_id: operationId, total_chars: reference.csv.length, offset: reconstructed.length } });
    const slice = data['csv'];
    if (typeof slice !== 'string' || !slice.length) throw new Error('The export returned an empty page');
    expect(Buffer.from(slice, 'utf8').toString('utf8') === slice, 'each page is complete Unicode').toBe(true);
    reconstructed += slice;
    offset = page?.next_offset;
    if (offset !== undefined) expect(offset).toBe(reconstructed.length);
    if (++pages === 1) {
      expect(offset, 'the fixture requires multiple pages').toBeDefined();
      const continuation = { ...args, operation_id: operationId, csv_offset: offset };
      const unapproved = await call(h, who, 'actions_run_write', continuation, LEAN);
      expect(unapproved.ok, 'a page also needs the original approval').toBe(false);
      expect(unapproved.data).not.toHaveProperty('csv');
      const refused = await call(h, differentAccount, 'actions_run_write', { ...continuation, approval_id: approval.id }, LEAN);
      expect(refused.ok, 'a different Account cannot use the approved snapshot').toBe(false);
      expect(refused.data).not.toHaveProperty('csv');
      await afterFirst?.();
    }
    if (pages > 60) throw new Error('The export never returned its final page');
  } while (offset !== undefined);

  expect(reconstructed === reference.csv, 'every character in the REST copy is present and in order').toBe(true);
  if (mode === 'code') {
    const options = { approval_id: approval.id, operation_id: operationId };
    const code = `async () => (await madOS.call(${JSON.stringify(action)}, ${JSON.stringify(input)}, ${JSON.stringify(options)})).csv.length`;
    expect(resultOf(await execute(h, who, code), 'calculating with the legacy inline script result')).toBe(reference.csv.length);
  }
  expect(await activity(), 'one original export entry across every downloaded page').toBe(before + 1);
}
