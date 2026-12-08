// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { defaultConfig, replayAudit, rowCheck } from '@mados/wallet';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-ai.ts';

const seed = process.env['E2E_SEED'] ? Number(process.env['E2E_SEED']) : undefined;
const RUNS = Number(process.env['E2E_RUNS'] ?? '4');

let h: Harness;
let harbor: string;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, wallet: { limits: { topUpDaily: 1_000_000_000_000n } } });
  harbor = h.world.account('Harbor').id;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const PLACES = [
  { who: 'Sam', subAccount: 'Acme' },
  { who: 'Birch Admin', subAccount: 'Birch' },
] as const;

type Cmd =
  | { k: 'topup'; cents: number }
  | { k: 'draft'; place: number; input: number; output: number }
  | { k: 'ask'; place: number; calls: number; input: number; output: number }
  | { k: 'image'; place: number }
  | { k: 'search'; place: number }
  | { k: 'refund'; pick: number; cents: number }
  | { k: 'advance'; minutes: number };

const place = fc.integer({ min: 0, max: PLACES.length - 1 });
const tokens = fc.oneof({ weight: 3, arbitrary: fc.integer({ min: 1, max: 4_000 }) }, { weight: 2, arbitrary: fc.integer({ min: 4_000, max: 200_000 }) }, { weight: 1, arbitrary: fc.integer({ min: 200_000, max: 3_000_000 }) });
const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ k: fc.constant('topup' as const), cents: fc.integer({ min: 1, max: 120 }) }) },
  { weight: 8, arbitrary: fc.record({ k: fc.constant('draft' as const), place, input: tokens, output: tokens }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant('ask' as const), place: fc.constant(0), calls: fc.integer({ min: 1, max: 4 }), input: tokens, output: tokens }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('image' as const), place }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('search' as const), place }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('refund' as const), pick: fc.nat(), cents: fc.integer({ min: 1, max: 150 }) }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant('advance' as const), minutes: fc.integer({ min: 1, max: 90 }) }) },
);

interface Row {
  kind: string;
  sub: string | null;
  available: bigint;
  reserved: bigint;
  limit: bigint;
  lastSpend: Date | null;
}

async function rows(): Promise<Row[]> {
  const out = await h.pools.admin.query<{ kind: string; sub: string | null; available: string; reserved: string; limit: string; last_spend_at: Date | null }>(
    'SELECT kind, sub_account_id AS sub, available::text, reserved::text, inbound_limit::text AS limit, last_spend_at FROM wallet.balance_row WHERE account_id = $1 ORDER BY kind, sub_account_id',
    [harbor],
  );
  return out.rows.map((r) => ({ kind: r.kind, sub: r.sub, available: BigInt(r.available), reserved: BigInt(r.reserved), limit: BigInt(r.limit), lastSpend: r.last_spend_at }));
}

const spendable = (now: readonly Row[]): bigint => now.filter((r) => r.kind !== 'sub_wallet').reduce((sum, r) => sum + r.available, 0n);

const IDLE_MS = defaultConfig().idleMs;

const reachable = (now: readonly Row[], subAccountId: string, at: number): bigint =>
  now
    .filter(
      (r) =>
        r.kind === 'account' ||
        (r.kind === 'slice' && (r.sub === subAccountId || (r.available > 0n && (r.lastSpend === null || r.lastSpend.getTime() < at - IDLE_MS)))),
    )
    .reduce((sum, r) => sum + r.available, 0n);

async function owed(): Promise<bigint> {
  const out = await h.pools.admin.query<{ t: string }>('SELECT coalesce(sum(slice_amount), 0)::text AS t FROM wallet.deferred_charge WHERE account_id = $1 AND applied_at IS NULL', [harbor]);
  return BigInt(out.rows[0]?.t ?? '0');
}

async function owedBy(subAccountId: string): Promise<bigint> {
  const out = await h.pools.admin.query<{ t: string }>(
    'SELECT coalesce(sum(slice_amount), 0)::text AS t FROM wallet.deferred_charge WHERE account_id = $1 AND sub_account_id = $2 AND applied_at IS NULL',
    [harbor, subAccountId],
  );
  return BigInt(out.rows[0]?.t ?? '0');
}

async function topUp(cents: number) {
  return rest(h, OWNER, null).call('wallet.topups.create', { amount: { amountMicros: cents * 10_000, currency: 'USD' } }, { operationId: randomUUID() });
}

async function draft(at: (typeof PLACES)[number], input: number, output: number) {
  h.fakes.ai.script([{ text: 'A draft.', usage: { input, output } }]);
  return rest(h, at.who, at.subAccount).call('ai.text.draft', { action: 'draft', brief: `A welcome text ${randomUUID().slice(0, 8)}.` });
}

async function settled(): Promise<void> {
  for (let i = 0; i < 3; i++) await h.engine?.settle();
}

async function everBelowLimit(since: bigint): Promise<string[]> {
  const out = await h.pools.admin.query<{ kind: string; cause: string; available_after: string; reserved_after: string }>(
    `SELECT c.kind, c.cause, c.available_after::text, c.reserved_after::text
       FROM wallet.row_change c JOIN wallet.balance_row b ON b.id = c.row_id
      WHERE b.account_id = $1 AND c.seq > $2 AND (c.available_after < CASE WHEN c.kind = 'slice' THEN c.inbound_limit ELSE 0 END OR c.reserved_after < 0) ORDER BY c.seq`,
    [harbor, since.toString()],
  );
  return out.rows.map((r) => `${r.kind} ${r.cause} available ${r.available_after} reserved ${r.reserved_after}`);
}

async function lastChange(): Promise<bigint> {
  const out = await h.pools.admin.query<{ seq: string }>('SELECT coalesce(max(seq), 0)::text AS seq FROM wallet.row_change');
  return BigInt(out.rows[0]?.seq ?? '0');
}

const said = (outcome: { ok: true } | { ok: false; error: { code: string; message: string } }): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message.slice(0, 80)}`);

async function run(cmds: Cmd[]): Promise<void> {
  const from = await lastChange();
  const log: string[] = [];
  const paid: { paymentId: string; left: number }[] = [];
  const where = () => `after ${log.length} steps:\n${log.join('\n')}`;
  for (const c of cmds) {
    const asks = c.k === 'draft' || c.k === 'ask' || c.k === 'image' || c.k === 'search' ? h.world.subAccount((PLACES[c.place] ?? PLACES[0]).subAccount).id : null;
    const before = { rows: await rows(), at: h.clock.now(), owed: await owed(), owes: asks === null ? 0n : await owedBy(asks) };
    let result = '';
    switch (c.k) {
      case 'topup': {
        const out = await topUp(c.cents);
        result = said(out);
        if (out.ok) paid.push({ paymentId: (out.data as { topUp: { paymentId: string } }).topUp.paymentId, left: c.cents });
        break;
      }
      case 'draft':
        result = said(await draft(PLACES[c.place] ?? PLACES[0], c.input, c.output));
        break;
      case 'ask': {
        const at = PLACES[c.place] ?? PLACES[0];
        const usage = { input: c.input, output: c.output };
        h.fakes.ai.script([...Array.from({ length: c.calls - 1 }, () => ({ tool: 'contacts.list', input: { limit: 1 }, usage })), { text: 'Done.', usage }]);
        result = said(await rest(h, at.who, at.subAccount).call('assistant.messages.send', { text: `How many Contacts are there? ${randomUUID().slice(0, 8)}` }));
        break;
      }
      case 'image': {
        const at = PLACES[c.place] ?? PLACES[0];
        result = said(await rest(h, at.who, at.subAccount).call('ai.media.generate', { prompt: `A cleaning van ${randomUUID().slice(0, 8)}` }));
        break;
      }
      case 'search': {
        const at = PLACES[c.place] ?? PLACES[0];
        result = said(await rest(h, at.who, at.subAccount).call('ai.web.search', { query: `window cleaning prices ${randomUUID().slice(0, 8)}` }));
        break;
      }
      case 'refund': {
        const target = paid[c.pick % Math.max(1, paid.length)];
        if (!target || target.left <= 0) {
          result = 'no top-up to refund';
          break;
        }
        const cents = Math.min(c.cents, target.left);
        const out = await h.operator('Harbor').driver('internal').call('wallet.refunds.legal', { accountId: harbor, paymentId: target.paymentId, amount: { amountMicros: cents * 10_000, currency: 'USD' }, legalReason: 'A regulator ordered it' });
        result = said(out);
        if (out.ok) target.left -= cents;
        break;
      }
      case 'advance':
        await h.clock.advance(c.minutes * 60_000);
        result = 'ok';
        break;
    }
    await settled();
    const now = await rows();
    const state = (r: readonly Row[], debt: bigint) => `row ${r.find((x) => x.kind === 'account')?.available ?? 0n}, slices ${r.filter((x) => x.kind === 'slice').map((x) => x.available).join('/')}, owed ${debt}`;
    log.push(`${JSON.stringify(c)} -> ${result}   [${state(now, await owed())}]`);
    expect(result.startsWith('internal'), `a step failed as internal, ${where()}`).toBe(false);
    const low = now.filter((r) => r.available < (r.kind === 'slice' ? r.limit : 0n) || r.reserved < 0n).map((r) => `${r.kind} ${r.sub ?? ''} available ${r.available} reserved ${r.reserved} limit ${r.limit}`);
    expect(low, `a balance below its limit (${low.join('; ')}), ${where()}`).toEqual([]);
    if (asks !== null && result === 'ok') {
      expect(reachable(before.rows, asks, before.at) > 0n, `an AI call was answered with nothing to hold it from (${state(before.rows, before.owed)} before it), ${where()}`).toBe(true);
      expect(before.owes, `an AI call was answered for a Sub-account whose slice owed ${before.owes} (${state(before.rows, before.owed)} before it), ${where()}`).toBe(0n);
    }
  }
  await h.clock.advance(2 * 3_600_000);
  await settled();
  expect(await everBelowLimit(from), `a row went below its limit on the way, ${where()}`).toEqual([]);
  const short = (await owed()) + (await rows()).filter((r) => r.kind === 'slice' && r.available < 0n).reduce((sum, r) => sum - r.available, 0n);
  if (short > 0n) {
    ok(await topUp(Number(short / 10_000n) + 100), 'topping up what is owed and a dollar');
    await settled();
    expect(await owed(), `a charge still waits after the top-up that covers it, ${where()}`).toBe(0n);
    const low = (await rows()).filter((r) => r.available < 0n).map((r) => `${r.kind} available ${r.available}`);
    expect(low, `a row below zero after the top-up that covers it, ${where()}`).toEqual([]);
  }
  const sums = await h.pools.admin.query<{ ledger: string; s: string }>(
    `WITH moves AS (SELECT ledger, -amount AS amt FROM wallet.transfer UNION ALL SELECT ledger, amount FROM wallet.transfer)
     SELECT ledger, sum(amt)::text AS s FROM moves GROUP BY ledger HAVING sum(amt) <> 0`,
  );
  expect(sums.rows, `every ledger adds up to zero, ${where()}`).toEqual([]);
  expect((await rowCheck(h.pools.migrator)).failures, `the row check, ${where()}`).toEqual([]);
  expect((await replayAudit(h.pools.migrator)).violations, `the replay audit, ${where()}`).toEqual([]);
}

async function nearEmpty(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    await settled();
    const left = spendable(await rows());
    if (left < 1_000_000n) return;
    const tokens = Number(((left - 500_000n) * 1_000n) / 3_750n);
    ok(await draft(PLACES[0], 1, Math.max(tokens, 1)), 'spending the seeded Wallet down');
  }
  throw new Error(`Harbor's Wallet would not go under a dollar: ${spendable(await rows())}`);
}

describe("Harbor's Wallet under random top-ups, AI calls far past their holds, refunds and time", () => {
  it('is never run past its floor, answers no AI call it cannot hold for or while its slice owes, collects what waited at the next top-up, and its ledger stays whole', async () => {
    h.fakes.ai.script([{ text: 'Hello.' }]);
    ok(await rest(h, 'Sam', 'Acme').call('assistant.messages.send', { text: 'Hello' }), "Sam's first question");
    await nearEmpty();
    await fc.assert(fc.asyncProperty(fc.array(cmd, { minLength: 12, maxLength: 40 }), run), {
      numRuns: RUNS,
      ...(seed === undefined ? {} : { seed }),
      endOnFailure: process.env['E2E_SHRINK'] !== '1',
      includeErrorInReport: true,
    });
  }, 3_600_000);

  it("an AI call past its hold may take its Sub-account's Budget slice below zero, never below its floor", async () => {
    await nearEmpty();
    const outcome = said(await draft(PLACES[0], 1, 250_000));
    await settled();
    const now = await rows();
    const belowFloor = now.filter((r) => r.available < (r.kind === 'slice' ? r.limit : 0n)).map((r) => `${r.kind} available ${r.available} limit ${r.limit}`);
    expect({ outcome, belowFloor, floors: [...new Set(now.filter((r) => r.kind === 'slice').map((r) => r.limit))] }).toEqual({ outcome: 'ok', belowFloor: [], floors: [-2_000_000n] });
  }, 600_000);

  it('regression: while a charge that waited is still owed, no AI call is held for or answered, so what the Wallet owes does not grow', async () => {
    const short = (await owed()) + (await rows()).filter((r) => r.kind === 'slice' && r.available < 0n).reduce((sum, r) => sum - r.available, 0n);
    if (short > 0n) ok(await topUp(Number(short / 10_000n) + 100), 'paying what is owed');
    await settled();
    await nearEmpty();
    ok(await topUp(200), 'two dollars');
    await settled();
    const acme = h.world.subAccount('Acme').id;
    const held = reachable(await rows(), acme, h.clock.now());
    const first = said(await draft(PLACES[0], 1, 3_000_000));
    await settled();
    const owedAfterFirst = await owed();
    const next: string[] = [];
    for (let i = 0; i < 3; i++) {
      next.push(said(await draft(PLACES[0], 1, 3_000_000)).split(':')[0] ?? '');
      await settled();
    }
    const grew = (await owed()) > owedAfterFirst;
    expect({ nothingOwedBefore: (await owed()) >= 0n && held > 1_000_000n, first, leftOwing: owedAfterFirst > 0n, next, grew }).toEqual({
      nothingOwedBefore: true,
      first: 'ok',
      leftOwing: true,
      next: ['quota_exceeded', 'quota_exceeded', 'quota_exceeded'],
      grew: false,
    });
  }, 600_000);
});
