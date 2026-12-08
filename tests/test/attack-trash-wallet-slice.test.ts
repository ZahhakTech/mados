// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { HARNESS_PRICES } from '../src/modules/wallet.ts';
import { DAY, HOUR, MINUTE, OWNER, ok, rest, until, usd } from './attack-deleted-sub-account.ts';
import { deliver } from './attack-payments.ts';

const JUNIPER_OWNER = 'Owner of Juniper';

type PlaceName = 'free' | 'held' | 'client' | 'back' | 'later' | 'owing' | 'last' | 'spender';
const NAMES: readonly PlaceName[] = ['free', 'held', 'client', 'back', 'later', 'owing', 'last', 'spender'];
interface Place {
  id: string;
  name: string;
}

function priced(item: string, units: number): number {
  const line = HARNESS_PRICES[item];
  if (!line) throw new Error(`the harness's price book has no ${item}`);
  const per = BigInt(line.per ?? 1);
  return Number((BigInt(units) * line.price + per - 1n) / per);
}
const cost = (tokensIn: number, tokensOut: number): number => priced('ai.in', tokensIn) + priced('ai.out', tokensOut);
const SPENT = cost(2_000, 1_000);
const TURN_HOLD = 27 * cost(8_000, 1_000);
const DRAFT_HOLD = 3 * cost(8_000, 1_000);
const REFILL = 100_000;
const CLIENT_FUNDS = 20_000_000;

interface Cell {
  available: number;
  reserved: number;
}
const total = (cell: Cell | null): number => (cell === null ? 0 : cell.available + cell.reserved);

interface Look {
  row: number;
  balance: number;
  slices: Record<PlaceName, Cell | null>;
  clientWallet: Cell | null;
  view: {
    balance: number;
    row: number;
    reserved: number;
    listed: Record<PlaceName, Cell | null>;
    unaccounted: number;
  };
}

interface Hold {
  state: string;
  reserved: number;
  charged: number;
  released: number;
}

interface Facts {
  before: Look;
  deleted: Look;
  asked: Look;
  halfHourOn: Look;
  hourOn: Look;
  dayOn: Look;
  restored: Look;
  spentAgain: Look;
  beforePurge: Look;
  firstRun: Look;
  secondRun: Look;
  toppedUp: Look;
  beforeSqueeze: Look;
  squeezed: Look;
  inTrash: { draft: string; search: string; modelCalls: number; clientTopUp: string; clientCharges: number; transferOut: string };
  hold: { atDelete: Hold[]; hourOn: Hold[]; beforePurge: Hold[] };
  again: { draft: string; refilled: number };
  moneyIn: { beforePurge: Record<PlaceName, { refilled: number; charged: number }>; secondRun: Record<PlaceName, { refilled: number; charged: number }> };
  returns: { firstRun: Record<PlaceName, number[]>; secondRun: Record<PlaceName, number[]>; squeezed: Record<PlaceName, number[]> };
  debtPaid: number;
  squeeze: { overrun: string; short: string };
  clientToRow: number[];
  clientCard: { beforePurge: boolean; afterPurge: boolean };
  clientRead: string;
  refundsByPurge: number;
  clientListed: number[] | null;
  juniper: { before: { row: number; balance: number }; after: { row: number; balance: number }; readsBefore: string; readsAfter: string };
  errors: string[];
  errorsAfter: string[];
}

let h: Harness;
let places: Record<PlaceName, Place>;
let facts: Facts;

const harbor = (): string => h.world.account('Harbor').id;
const owner = () => rest(h, OWNER, null);
const inPlace = (name: PlaceName) => rest(h, OWNER, places[name].name);
const said = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const settle = (): Promise<void> => h.clock.advance(0);
function must(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(`the test could not get to its question: ${what}`);
}
const byName = <T>(value: (name: PlaceName) => T): Record<PlaceName, T> => ({
  free: value('free'),
  held: value('held'),
  client: value('client'),
  back: value('back'),
  later: value('later'),
  owing: value('owing'),
  last: value('last'),
  spender: value('spender'),
});
async function eachPlace<T>(value: (name: PlaceName) => Promise<T>): Promise<Record<PlaceName, T>> {
  const out = new Map<PlaceName, T>();
  for (const name of NAMES) out.set(name, await value(name));
  return byName((name) => out.get(name) as T);
}

async function dune(label: PlaceName): Promise<Place> {
  const name = `Dune ${label} ${randomUUID().slice(0, 6)}`;
  const made = ok<{ id: string; brandId: string }>(await owner().call('clients.create', { name, timeZone: 'Europe/London' }), `creating ${name}`);
  h.world.subAccounts.push({ id: made.id, name, accountId: harbor(), brandId: made.brandId });
  return { id: made.id, name };
}

function draft(name: PlaceName, input = 2_000, output = 1_000): Promise<Outcome> {
  h.fakes.ai.script([{ text: 'A draft.', usage: { input, output } }]);
  return inPlace(name).call('ai.text.draft', { action: 'draft', brief: `A welcome text ${randomUUID().slice(0, 8)}.` });
}

async function trash(name: PlaceName): Promise<void> {
  ok(await owner().call('clients.delete', { id: places[name].id, confirmName: places[name].name }), `moving ${places[name].name} to the Account's trash`);
}

async function purged(names: readonly PlaceName[]): Promise<void> {
  const ids = names.map((name) => places[name].id);
  await until(
    async () => {
      const { rows } = await h.pools.admin.query<{ purged: boolean }>('SELECT purged_at IS NOT NULL AS purged FROM sub_accounts WHERE id = ANY($1::uuid[])', [ids]);
      return rows.every((r) => r.purged) ? true : null;
    },
    `${names.join(', ')} purged`,
    2 * MINUTE,
  );
}

interface Amount {
  amountMicros: number;
}
interface View {
  balance: Amount;
  row: Amount;
  reserved: Amount;
  owed: Amount;
  slices: { subAccountId: string; available: Amount; reserved: Amount }[];
}

async function rowsOf(accountId: string): Promise<{ kind: string; sub: string | null; available: number; reserved: number }[]> {
  const { rows } = await h.pools.admin.query<{ kind: string; sub: string | null; available: string; reserved: string }>(
    'SELECT kind, sub_account_id::text AS sub, available::text, reserved::text FROM wallet.balance_row WHERE account_id = $1',
    [accountId],
  );
  return rows.map((r) => ({ kind: r.kind, sub: r.sub, available: Number(r.available), reserved: Number(r.reserved) }));
}
function sums(rows: Awaited<ReturnType<typeof rowsOf>>): { row: number; balance: number } {
  const row = rows.find((r) => r.kind === 'account')?.available ?? 0;
  return { row, balance: row + rows.filter((r) => r.kind === 'slice').reduce((n, r) => n + r.available + r.reserved, 0) };
}

async function look(): Promise<Look> {
  await settle();
  const rows = await rowsOf(harbor());
  const cell = (kind: string, id: string): Cell | null => {
    const found = rows.find((r) => r.kind === kind && r.sub === id);
    return found ? { available: found.available, reserved: found.reserved } : null;
  };
  const { account } = ok<{ account: View | null }>(await owner().call('wallet.get', {}), "reading Harbor's Wallet");
  must(account, "Harbor's Owner reads no Account Wallet");
  const listed = byName((name): Cell | null => {
    const found = account.slices.find((s) => s.subAccountId === places[name].id);
    return found ? { available: found.available.amountMicros, reserved: found.reserved.amountMicros } : null;
  });
  const inListed = account.slices.reduce((n, s) => n + s.available.amountMicros + s.reserved.amountMicros, 0);
  return {
    ...sums(rows),
    slices: byName((name) => cell('slice', places[name].id)),
    clientWallet: cell('sub_wallet', places.client.id),
    view: {
      balance: account.balance.amountMicros,
      row: account.row.amountMicros,
      reserved: account.reserved.amountMicros,
      listed,
      unaccounted: account.balance.amountMicros + account.owed.amountMicros - account.row.amountMicros - inListed - total(cell('slice', harbor())),
    },
  };
}

async function holdsOf(name: PlaceName): Promise<Hold[]> {
  const { rows } = await h.pools.admin.query<Hold>(
    `SELECT CASE WHEN r.state = 'unknown' THEN 'held' ELSE r.state END AS state,
            coalesce(sum(l.amount) FILTER (WHERE l.kind = 'reserve'), 0)::int AS reserved,
            coalesce(sum(l.amount) FILTER (WHERE l.kind IN ('settle', 'charge')), 0)::int AS charged,
            coalesce(sum(l.amount) FILTER (WHERE l.kind IN ('release', 'expire')), 0)::int AS released
       FROM wallet.reservation r
       LEFT JOIN wallet.line l ON l.sub_account_id = r.sub_account_id AND l.ledger = 'USD'
        AND (l.op_id = r.op_id OR l.op_id LIKE r.op_id || ':%' OR l.op_id LIKE 'expire:' || r.id::text || ':%'
             OR l.op_id IN (SELECT u.op_id FROM wallet.usage_event u WHERE u.sub_account_id = r.sub_account_id AND u.reservation_id = r.id))
      WHERE r.sub_account_id = $1 AND r.item IN ('ai', 'ai.pro')
      GROUP BY r.id, r.state, r.created_at ORDER BY r.created_at, r.id`,
    [places[name].id],
  );
  return rows;
}

let ledger: { row: string; slices: Record<PlaceName, string | null>; clientWallet: string | null };
async function ledgerAccounts(): Promise<typeof ledger> {
  const { rows } = await h.pools.admin.query<{ kind: string; sub: string | null; account: string }>(
    'SELECT kind, sub_account_id::text AS sub, available_account_id::text AS account FROM wallet.balance_row WHERE account_id = $1',
    [harbor()],
  );
  const row = rows.find((r) => r.kind === 'account')?.account;
  must(row, "Harbor's Wallet has no row of its own");
  const of = (kind: string, id: string) => rows.find((r) => r.kind === kind && r.sub === id)?.account ?? null;
  return { row, slices: byName((name) => of('slice', places[name].id)), clientWallet: of('sub_wallet', places.client.id) };
}

async function posted(from: string | null, to: string | null): Promise<number[]> {
  if (from === null || to === null) return [];
  const { rows } = await h.pools.admin.query<{ amount: number }>(
    `SELECT max(amount)::int AS amount FROM (
       SELECT op_key AS key, amount, created_at AS at FROM wallet.transfer WHERE debit_account_id = $1 AND credit_account_id = $2
       UNION ALL
       SELECT op_id, amount, applied_at FROM wallet.line WHERE debit_account_id = $1 AND credit_account_id = $2) m
      GROUP BY key ORDER BY min(at), key`,
    [from, to],
  );
  return rows.map((r) => r.amount);
}
const sum = (amounts: readonly number[]): number => amounts.reduce((n, amount) => n + amount, 0);
async function moneyIn(name: PlaceName): Promise<{ refilled: number; charged: number }> {
  const { rows } = await h.pools.admin.query<{ charged: number }>(
    `SELECT coalesce(sum(amount), 0)::int AS charged FROM wallet.line WHERE account_id = $1 AND sub_account_id = $2 AND ledger = 'USD' AND kind IN ('settle', 'charge')`,
    [harbor(), places[name].id],
  );
  return { refilled: sum(await posted(ledger.row, ledger.slices[name])), charged: rows[0]?.charged ?? 0 };
}
const returnsOf = (name: PlaceName): Promise<number[]> => posted(ledger.slices[name], ledger.row);

async function hasCard(name: PlaceName): Promise<boolean> {
  const { rows } = await h.pools.admin.query('SELECT 1 FROM wallet.billing_card WHERE account_id = $1 AND sub_account_id = $2', [harbor(), places[name].id]);
  return rows.length > 0;
}

function amountsIn(value: unknown): number[] {
  if (value === null || typeof value !== 'object') return [];
  const out: number[] = [];
  for (const [key, inner] of Object.entries(value)) {
    if (key === 'amountMicros' && typeof inner === 'number') out.push(inner);
    else out.push(...amountsIn(inner));
  }
  return out;
}

function namedIn(answer: unknown, name: string): number[] | null {
  if (answer === null || typeof answer !== 'object') return null;
  if (!Array.isArray(answer) && Object.values(answer).some((v) => v === name)) return amountsIn(answer);
  for (const inner of Object.values(answer)) {
    const found = namedIn(inner, name);
    if (found !== null) return found;
  }
  return null;
}

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  const errorsFrom = h.unexpectedErrors.length;
  const juniper = h.world.account('Juniper').id;
  const stranger = rest(h, JUNIPER_OWNER, null);
  const juniperBefore = sums(await rowsOf(juniper));

  const made = new Map<PlaceName, Place>();
  for (const name of NAMES) made.set(name, await dune(name));
  places = byName((name) => made.get(name) as Place);

  const account = ok<{ account: { id: string } }>(await owner().call('payments.accounts.connect', { provider: 'fake' }), "connecting Harbor's Payment account").account;
  ok(await deliver(h, account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } }), 'the Payment account ready');
  ok(await owner().call('brands.payment-account.set', { brandId: h.world.brand('Harbor Digital').id, paymentAccountId: account.id }), 'Harbor Digital sells through it');
  ok(await owner().call('rebilling.set', { target: { subAccountId: places.client.id }, item: 'texts', rebill: true, markupBps: 20_000, currency: 'USD' }), 'Harbor rebills `client`, which opens its Sub-account Wallet');
  ok(await owner().call('wallet.billing-card.set', { subAccountId: places.client.id, token: 'tok_fake_visa' }), "saving the client's card");
  ok(await owner().call('wallet.client-topups.create', { subAccountId: places.client.id, amount: usd(20) }, { operationId: randomUUID() }), "the client's top-up of 20 USD");

  for (const name of ['free', 'back', 'later', 'last'] as const) ok(await draft(name), `a draft in ${name}`);
  h.fakes.ai.script([{ tool: 'contacts.list', input: { limit: 1 }, usage: { input: 2_000, output: 1_000 } }, { fail: true }]);
  ok(await inPlace('held').call('assistant.messages.send', { text: `List one Contact (${randomUUID().slice(0, 8)})`, mode: 'auto' }), 'an assistant answer in `held` whose turn stays open');
  const before = await look();
  ledger = await ledgerAccounts();
  must(total(before.slices.free) > 0 && total(before.slices.back) > 0 && total(before.slices.later) > 0 && total(before.slices.last) > 0, `a draft left no money in its slice (${JSON.stringify(before.slices)})`);
  const readsBefore = said(await stranger.call('wallet.get', { subAccountId: places.free.id }));

  for (const name of ['free', 'held', 'client', 'back'] as const) await trash(name);
  const deleted = await look();
  const holdAtDelete = await holdsOf('held');

  const modelCalls = h.fakes.ai.calls.length;
  const charges = h.fakes.payments.sent.length;
  const draftInTrash = said(await draft('back'));
  const searchInTrash = said(await inPlace('back').call('ai.web.search', { query: `window cleaning prices ${randomUUID().slice(0, 8)}` }));
  const topUpInTrash = said(await owner().call('wallet.client-topups.create', { subAccountId: places.client.id, amount: usd(5) }, { operationId: randomUUID() }));
  const transferOut = said(await owner().call('wallet.transfers.create', { toAccountId: juniper, amount: usd(1) }));
  const asked = await look();
  const inTrash = { draft: draftInTrash, search: searchInTrash, modelCalls: h.fakes.ai.calls.length - modelCalls, clientTopUp: topUpInTrash, clientCharges: h.fakes.payments.sent.length - charges, transferOut };

  await h.clock.advance(31 * MINUTE);
  ok(await draft('spender'), 'a draft in `spender`');
  const halfHourOn = await look();

  await h.clock.advance(31 * MINUTE);
  const hourOn = await look();
  const holdHourOn = await holdsOf('held');

  await h.clock.advance(23 * HOUR);
  const dayOn = await look();

  ok(await owner().call('clients.restore', { id: places.back.id }), 'restoring `back`');
  ok(await owner().call('clients.resume', { id: places.back.id }), 'resuming `back`');
  const restored = await look();
  const refilledBefore = (await moneyIn('back')).refilled;
  const againDraft = said(await draft('back'));
  const spentAgain = await look();
  const again = { draft: againDraft, refilled: (await moneyIn('back')).refilled - refilledBefore };

  ok(await draft('owing', 1_000, 300_000), 'a draft in `owing` that runs past its hold');
  await settle();
  ledger = await ledgerAccounts();
  for (const name of ['later', 'owing'] as const) await trash(name);

  const beforePurge = await look();
  const holdBeforePurge = await holdsOf('held');
  const moneyBefore = await eachPlace(moneyIn);
  const cardBefore = await hasCard('client');
  const refundsBefore = h.fakes.payments.refunds.length;
  must(total(beforePurge.slices.owing) < 0, `the slice of \`owing\` is not below zero (${JSON.stringify(beforePurge.slices.owing)})`);
  must(total(beforePurge.clientWallet) >= CLIENT_FUNDS, `the Sub-account Wallet of \`client\` does not hold what its client paid (${JSON.stringify(beforePurge.clientWallet)})`);

  await h.clock.advance(29 * DAY + HOUR);
  await purged(['free', 'held', 'client']);
  const firstRun = await look();
  const returnsFirst = await eachPlace(returnsOf);

  await h.clock.advance(DAY);
  await purged(['later', 'owing']);
  const secondRun = await look();
  const returnsSecond = await eachPlace(returnsOf);
  const moneyAfter = await eachPlace(moneyIn);
  const clientToRow = await posted(ledger.clientWallet, ledger.row);
  const cardAfter = await hasCard('client');
  const clientRead = said(await owner().call('wallet.get', { subAccountId: places.client.id }));
  const refundsByPurge = h.fakes.payments.refunds.length - refundsBefore;
  const clientListed = namedIn(ok(await owner().call('wallet.get', {}), "reading Harbor's Wallet after the purge"), places.client.name);
  const inWords = (e: { tool: string; error: unknown }) => `${e.tool}: ${e.error instanceof Error ? e.error.message : JSON.stringify(e.error)}`;
  const errors = h.unexpectedErrors.slice(errorsFrom).map(inWords);
  const errorsMark = h.unexpectedErrors.length;

  ok(await owner().call('wallet.topups.create', { amount: usd(10) }, { operationId: randomUUID() }), 'Harbor tops up 10 USD');
  const toppedUp = await look();
  const debtPaid = (await moneyIn('owing')).refilled - moneyAfter.owing.refilled;

  await trash('last');
  const beforeSqueeze = await look();
  const overrun = said(await draft('spender', 1_000, 30_000_000));
  await settle();
  const short = said(await draft('spender'));
  const squeezed = await look();
  const returnsSqueezed = await eachPlace(returnsOf);

  facts = {
    before,
    deleted,
    asked,
    halfHourOn,
    hourOn,
    dayOn,
    restored,
    spentAgain,
    beforePurge,
    firstRun,
    secondRun,
    toppedUp,
    beforeSqueeze,
    squeezed,
    inTrash,
    hold: { atDelete: holdAtDelete, hourOn: holdHourOn, beforePurge: holdBeforePurge },
    again,
    moneyIn: { beforePurge: moneyBefore, secondRun: moneyAfter },
    returns: { firstRun: returnsFirst, secondRun: returnsSecond, squeezed: returnsSqueezed },
    debtPaid,
    squeeze: { overrun, short },
    clientToRow,
    clientCard: { beforePurge: cardBefore, afterPurge: cardAfter },
    clientRead,
    refundsByPurge,
    clientListed,
    juniper: { before: juniperBefore, after: sums(await rowsOf(juniper)), readsBefore, readsAfter: said(await stranger.call('wallet.get', { subAccountId: places.free.id })) },
    errors,
    errorsAfter: h.unexpectedErrors.slice(errorsMark).map(inWords),
  };
}, 9 * MINUTE);
afterAll(async () => {
  await h?.close();
});

const inTheTrash = (): Look[] => [facts.deleted, facts.asked, facts.halfHourOn, facts.hourOn, facts.dayOn];
const since = (figure: (seen: Look) => number): number[] => inTheTrash().map((seen) => figure(seen) - figure(facts.before));

describe('a Sub-account in the trash, and its slice', () => {
  it("nothing spends from its slice and nothing moves it: a draft and a web search asked there are not found and reach no model, the slice holds what it held at each look for a day, and the Account's row and balance change only by what another Sub-account spends and a turn's close charges", () => {
    const atDelete = { free: facts.before.slices.free, back: facts.before.slices.back };
    expect({
      asked: { draft: facts.inTrash.draft, search: facts.inTrash.search, modelCalls: facts.inTrash.modelCalls, transferOut: facts.inTrash.transferOut },
      free: inTheTrash().map((seen) => seen.slices.free),
      back: inTheTrash().map((seen) => seen.slices.back),
      rowAndSpender: since((seen) => seen.row + total(seen.slices.spender)),
      balance: since((seen) => seen.balance),
      reads: inTheTrash().map((seen) => ({ balance: seen.view.balance - seen.balance, row: seen.view.row - seen.row, listed: seen.view.listed.back, unaccounted: seen.view.unaccounted })),
    }).toEqual({
      asked: { draft: 'not_found', search: 'not_found', modelCalls: 0, transferOut: 'forbidden' },
      free: Array.from({ length: 5 }, () => atDelete.free),
      back: Array.from({ length: 5 }, () => atDelete.back),
      rowAndSpender: [0, 0, -SPENT, -SPENT, -SPENT],
      balance: [0, 0, -SPENT, -2 * SPENT, -2 * SPENT],
      reads: Array.from({ length: 5 }, () => ({ balance: 0, row: 0, listed: atDelete.back, unaccounted: 0 })),
    });
  });

  it("a hold in its slice is settled there an hour after the turn's last model call, at what the turn used: of the 263,250 held, 5,250 is charged and 258,000 is free in the slice again, and nothing is reserved when the purge comes", () => {
    const settled = { hold: [{ state: 'settled', reserved: TURN_HOLD, charged: SPENT, released: TURN_HOLD - SPENT }], slice: { available: TURN_HOLD - SPENT, reserved: 0 } };
    expect({
      atDelete: { hold: facts.hold.atDelete, slice: facts.deleted.slices.held },
      hourOn: { hold: facts.hold.hourOn, slice: facts.hourOn.slices.held },
      beforePurge: { hold: facts.hold.beforePurge, slice: facts.beforePurge.slices.held },
    }).toEqual({
      atDelete: { hold: [{ state: 'held', reserved: TURN_HOLD, charged: 0, released: 0 }], slice: { available: 0, reserved: TURN_HOLD } },
      hourOn: settled,
      beforePurge: settled,
    });
  });

  it('restored and resumed, its slice is as it was at the delete, to the millionth, and spends again: a draft is charged its 5,250 from that slice, with no new refill', () => {
    const atDelete = facts.before.slices.back;
    expect({ restored: facts.restored.slices.back, again: facts.again, after: facts.spentAgain.slices.back }).toEqual({
      restored: atDelete,
      again: { draft: 'ok', refilled: 0 },
      after: { available: total(atDelete) - SPENT, reserved: 0 },
    });
  });

  it("regression: a client's card is not charged for a Sub-account in the trash: wallet.client-topups.create at Account scope is refused there, charges nothing and leaves its Sub-account Wallet as it was", () => {
    expect({ answered: facts.inTrash.clientTopUp === 'ok' ? 'ok' : 'refused', charges: facts.inTrash.clientCharges, wallet: facts.asked.clientWallet }).toEqual({ answered: 'refused', charges: 0, wallet: facts.deleted.clientWallet });
  });
});

describe('a purge, and the money in the slice', () => {
  const rowAndPurged = (seen: Look): number => seen.row + total(seen.slices.free) + total(seen.slices.held) + total(seen.slices.later) + total(seen.slices.owing);

  it("loses nothing and makes nothing: after each run the Account's balance is what it was, its row and the purged Sub-accounts' slices hold together what they held, and what each had been given and charged stays in the ledger, with what the row paid the slice that owed", () => {
    const before = facts.moneyIn.beforePurge;
    const owed = -total(facts.beforePurge.slices.owing);
    expect({
      balance: [facts.firstRun.balance - facts.beforePurge.balance, facts.secondRun.balance - facts.firstRun.balance],
      rowAndPurged: [rowAndPurged(facts.firstRun) - rowAndPurged(facts.beforePurge), rowAndPurged(facts.secondRun) - rowAndPurged(facts.firstRun)],
      read: [facts.firstRun.view.balance - facts.firstRun.balance, facts.secondRun.view.balance - facts.secondRun.balance],
      ledger: facts.moneyIn.secondRun,
      errors: facts.errors,
    }).toEqual({
      balance: [0, 0],
      rowAndPurged: [0, 0],
      read: [0, 0],
      ledger: { ...before, owing: { refilled: before.owing.refilled + owed, charged: before.owing.charged } },
      errors: [],
    });
  });

  it("the money of a Sub-account billed to its own client is not taken into the Account's row and nothing is refunded by itself: after the purge its Sub-account Wallet's row still holds what it held, nothing of it was posted to the Account's row, the payment provider made no refund, and its saved card is gone", () => {
    expect({ afterPurge: facts.secondRun.clientWallet, toRow: facts.clientToRow, refunds: facts.refundsByPurge, card: facts.clientCard, read: facts.clientRead }).toEqual({
      afterPurge: facts.beforePurge.clientWallet,
      toRow: [],
      refunds: 0,
      card: { beforePurge: true, afterPurge: false },
      read: 'not_found',
    });
  });

  it("regression: wallet.get at Account scope lists what is left of a purged Sub-account's own Sub-account Wallet under the Sub-account's name: the client's 20 USD", () => {
    expect({ listed: facts.clientListed?.includes(total(facts.secondRun.clientWallet)) ?? false, left: total(facts.secondRun.clientWallet) }).toEqual({ listed: true, left: total(facts.beforePurge.clientWallet) });
  });

  it("regression: a purge returns the unspent money of a Sub-account's slice to the Account's own row, in one posting of what it held, with the balance unchanged: the slice holds nothing and is listed nowhere", () => {
    const held = total(facts.beforePurge.slices.free);
    expect({
      left: total(facts.firstRun.slices.free),
      toRow: facts.returns.firstRun.free,
      listed: facts.firstRun.view.listed.free,
      balance: facts.firstRun.balance - facts.beforePurge.balance,
    }).toEqual({ left: 0, toRow: [held], listed: null, balance: 0 });
  });

  it("regression: what a settled hold gave back to the slice returns to the row too: of the 263,250 the slice of `held` was given, 5,250 was charged and the other 258,000 is in the Account's own row after the purge", () => {
    expect({
      given: facts.moneyIn.beforePurge.held.refilled,
      charged: facts.moneyIn.secondRun.held.charged,
      toRow: facts.returns.firstRun.held,
      left: total(facts.firstRun.slices.held),
    }).toEqual({ given: TURN_HOLD, charged: SPENT, toRow: [TURN_HOLD - SPENT], left: 0 });
  });

  it("regression: each run of the purge returns the slices of the Sub-accounts it purges, once: the first two Sub-accounts' slices, the second one more and nothing again of the first two; the Account's row gains what they held and wallet.get's parts add up to its balance", () => {
    const [free, held, later] = [total(facts.beforePurge.slices.free), total(facts.beforePurge.slices.held), total(facts.beforePurge.slices.later)];
    expect({
      afterFirst: { toRow: { free: facts.returns.firstRun.free, held: facts.returns.firstRun.held, later: facts.returns.firstRun.later }, rowGained: facts.firstRun.row - facts.beforePurge.row, unaccounted: facts.firstRun.view.unaccounted },
      afterSecond: { toRow: { free: facts.returns.secondRun.free, held: facts.returns.secondRun.held, later: facts.returns.secondRun.later } },
      juniper: { row: facts.juniper.after.row - facts.juniper.before.row, balance: facts.juniper.after.balance - facts.juniper.before.balance, reads: [facts.juniper.readsBefore, facts.juniper.readsAfter] },
    }).toEqual({
      afterFirst: { toRow: { free: [free], held: [held], later: [] }, rowGained: free + held, unaccounted: 0 },
      afterSecond: { toRow: { free: [free], held: [held], later: [later] } },
      juniper: { row: 0, balance: 0, reads: ['not_found', 'not_found'] },
    });
  });

  it("regression: a slice below zero at the purge is closed into the Account's own row: the row holds more than the slice owes and pays all of it as the slice is closed, so the slice holds nothing", () => {
    const [owed, later] = [-total(facts.beforePurge.slices.owing), total(facts.beforePurge.slices.later)];
    expect({ covers: facts.firstRun.row >= owed, left: total(facts.secondRun.slices.owing), rowChange: facts.secondRun.row - facts.firstRun.row }).toEqual({ covers: true, left: 0, rowChange: later - owed });
  });

  it("a purged Sub-account's slice owes nothing after the purge, so the Account's next top-up pays it nothing: the slice is at zero, the row and the purged slices hold together 10 USD more, and so does the balance", () => {
    const owed = -total(facts.beforePurge.slices.owing);
    expect({
      owed,
      slice: facts.toppedUp.slices.owing,
      paid: facts.debtPaid,
      rowAndPurged: rowAndPurged(facts.toppedUp) - rowAndPurged(facts.secondRun),
      balance: facts.toppedUp.balance - facts.secondRun.balance,
    }).toEqual({ owed: cost(1_000, 300_000) - REFILL, slice: { available: 0, reserved: 0 }, paid: 0, rowAndPurged: 10_000_000, balance: 10_000_000 });
  });
});

describe("the Account's row runs short", () => {
  const rowAndIdle = (seen: Look): number => seen.row + total(seen.slices.free) + total(seen.slices.held) + total(seen.slices.later) + total(seen.slices.back) + total(seen.slices.last);

  it("a refill the row cannot cover takes nothing more from the purged Sub-accounts' slices: each came back once, at its purge, in one posting of what the slice held; they hold nothing, the balance is unchanged, and wallet.get's parts add up before and after", () => {
    const [free, held, later] = [total(facts.beforePurge.slices.free), total(facts.beforePurge.slices.held), total(facts.beforePurge.slices.later)];
    expect({
      asked: facts.squeeze,
      toRow: { free: facts.returns.squeezed.free, held: facts.returns.squeezed.held, later: facts.returns.squeezed.later },
      left: [total(facts.squeezed.slices.free), total(facts.squeezed.slices.held), total(facts.squeezed.slices.later)],
      rowAndIdle: rowAndIdle(facts.squeezed) - rowAndIdle(facts.beforeSqueeze),
      balance: facts.squeezed.balance - facts.beforeSqueeze.balance,
      unaccounted: [facts.beforeSqueeze.view.unaccounted, facts.squeezed.view.unaccounted],
      errors: facts.errorsAfter,
    }).toEqual({
      asked: { overrun: 'ok', short: 'quota_exceeded' },
      toRow: { free: [free], held: [held], later: [later] },
      left: [0, 0, 0],
      rowAndIdle: 0,
      balance: -DRAFT_HOLD,
      unaccounted: [0, 0],
      errors: [],
    });
  });

  it("that refill takes the free money of a Sub-account in the trash back too, as of any idle slice: its slice holds nothing, and what it held was posted to the Account's row once", () => {
    const held = total(facts.beforeSqueeze.slices.last);
    expect({ held: held > 0, slice: facts.squeezed.slices.last, toRow: facts.returns.squeezed.last }).toEqual({ held: true, slice: { available: 0, reserved: 0 }, toRow: [held] });
  });
});
