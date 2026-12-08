// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { DAY, HOUR, MINUTE, OWNER, ok, rest, until, usd } from './attack-deleted-sub-account.ts';
import { ALL_RIGHTS, asRole } from './attack-records.ts';
import { deliver, deliverRaw, signed, type FakeEvent } from './attack-payments.ts';

const ADMIN = 'Admin of Harbor';
const KESTREL_OWNER = 'Owner of Kestrel';
const NOT_FOUND = 'not_found: Not found.';
const TOP_UP = 5_000_000;
const FUNDS = 20_000_000;
const REBILLED_DRAFT = 10_500;
const LEVEL = 19_990_000;

type PlaceName = 'gone' | 'spent' | 'standing' | 'trashed' | 'auto';
interface Place {
  id: string;
  name: string;
  paymentId: string;
}

const OWN = ['owner', 'admin', 'key', 'connected', 'in-app'] as const;
const CALLERS = [...OWN, 'kestrel'] as const;
type Caller = (typeof CALLERS)[number];
const TARGETS = ['never', 'gone', 'trashed', 'standing'] as const;
type Target = (typeof TARGETS)[number];

const WRITES = ['wallet.client-topups.create', 'wallet.billing-card.set', 'wallet.caps.update', 'wallet.alerts.update', 'wallet.auto-recharge.update', 'rebilling.set', 'wallet.usage.export'] as const;
const READS = ['wallet.get', 'wallet.caps.get', 'wallet.usage.list', 'wallet.settled.get', 'rebilling.get', 'wallet.reservations.get'] as const;
const TOOLS = [...WRITES, ...READS] as const;
type Tool = (typeof TOOLS)[number];
const SETTINGS = ['wallet.billing-card.set', 'wallet.caps.update', 'wallet.alerts.update', 'wallet.auto-recharge.update'] as const;

interface Did {
  said: string;
  changed: string[];
  charged: number[];
}
interface Batch {
  by: Record<Tool, Did>;
  tells: boolean;
  refunds: number;
  wallet: number;
  slice: number;
}
interface Inside {
  said: Record<string, string>;
  changed: string[];
  charged: number[];
  wallet: number;
}
interface Panel {
  ran: string[];
  cards: string[];
  chargedBeforeClick: number[];
  click: string;
  charged: number[];
  wallet: number;
}
interface Step {
  what: string;
  taken: string;
  change: number;
  left: number;
}
interface PurgedRead {
  said: string;
  listed: string[] | null;
}
interface AutoLook {
  wallet: number;
  runs: string[];
  charged: number[];
}

interface Facts {
  purge: { rows: number; wallet: [number, number]; slice: [number, number]; kept: Record<string, number>; refunds: number; charges: number };
  asked: Record<Caller, Record<Target, Batch>>;
  panel: Record<'auto' | 'plain', Record<'gone' | 'trashed' | 'standing', Panel>>;
  inside: Record<'trashed' | 'standing', Inside>;
  card: Record<'trashed' | 'standing', { first: Did; second: Did }>;
  auto: { open: number; set: string; above: AutoLook; below: AutoLook; dayOn: AutoLook; restored: AutoLook };
  later: { runs: string[]; automaticCharges: number; holds: string[] };
  refunds: {
    tools: string[];
    request: string;
    by: Record<'standing' | 'trashed' | 'gone', { legal: string; payments: string; dashboard: Step[] }>;
    spent: Step[];
    spentErrors: string[];
    live: Step[];
    weAsked: number;
  };
  purged: Record<Caller | 'lee', PurgedRead> & { afterRefund: PurgedRead };
  close: { said: Record<Caller | 'operator', string>; changed: boolean };
  purgedPayment: { listed: boolean; topUps: { paymentId: boolean; day: boolean; amount: unknown }[] | null };
  juniperUnchanged: boolean;
  errors: string[];
}

let h: Harness;
let places: Record<PlaceName, Place>;
let facts: Facts;
let payAccount = '';
let walletTables: string[] = [];

const harbor = (): string => h.world.account('Harbor').id;
const owner = (): Driver => rest(h, OWNER, null);
const settle = (): Promise<void> => h.clock.advance(0);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
function said(outcome: Outcome): string {
  if (outcome.ok) return 'ok';
  const at = (outcome.error.fields ?? []).map((f) => f.path).join(',');
  return `${outcome.error.code}${at === '' ? '' : ` at ${at}`}: ${outcome.error.message.replace(UUID, '<id>')}`;
}
const codeOf = (answer: string): string => answer.split(':')[0] ?? answer;

async function each<K extends string, V>(keys: readonly K[], value: (key: K) => Promise<V>): Promise<Record<K, V>> {
  const out = new Map<K, V>();
  for (const key of keys) out.set(key, await value(key));
  return Object.fromEntries(out) as Record<K, V>;
}
const pick = <K extends string, V>(keys: readonly K[], value: (key: K) => V): Record<K, V> => Object.fromEntries(keys.map((key) => [key, value(key)])) as Record<K, V>;

async function client(label: PlaceName, items: readonly string[] = ['texts']): Promise<Place> {
  const name = `Dune ${label} ${randomUUID().slice(0, 6)}`;
  const made = ok<{ id: string; brandId: string }>(await owner().call('clients.create', { name, timeZone: 'Europe/London' }), `creating ${name}`);
  h.world.subAccounts.push({ id: made.id, name, accountId: harbor(), brandId: made.brandId });
  for (const item of items) ok(await owner().call('rebilling.set', { target: { subAccountId: made.id }, item, rebill: true, markupBps: 20_000, currency: 'USD' }), `Harbor rebills ${label} for ${item}`);
  ok(await owner().call('wallet.billing-card.set', { subAccountId: made.id, token: 'tok_fake_visa' }), `saving the card of ${label}`);
  const top = ok<{ topUp: { paymentId: string } }>(await owner().call('wallet.client-topups.create', { subAccountId: made.id, amount: usd(FUNDS / 1_000_000) }, { operationId: randomUUID() }), `the first top-up of ${label}`);
  return { id: made.id, name, paymentId: top.topUp.paymentId };
}

async function draft(place: Place): Promise<void> {
  h.fakes.ai.script([{ text: 'A draft.', usage: { input: 2_000, output: 1_000 } }]);
  ok(await rest(h, OWNER, place.name).call('ai.text.draft', { action: 'draft', brief: `A welcome text ${randomUUID().slice(0, 8)}.` }), `a draft in ${place.name}`);
}

async function trash(place: Place): Promise<void> {
  ok(await owner().call('clients.delete', { id: place.id, confirmName: place.name }), `moving ${place.name} to the Account's trash`);
}

type Marks = Record<string, string>;
async function marks(id: string): Promise<Marks> {
  const out: Marks = {};
  const mark = async (table: string, column: string): Promise<string> => {
    const { rows } = await h.pools.admin.query<{ mark: string }>(
      `SELECT count(*)::text || ':' || coalesce(md5(string_agg(to_jsonb(t)::text, '|' ORDER BY to_jsonb(t)::text)), '') AS mark FROM ${table} t WHERE t.${column}::text = $1`,
      [id],
    );
    return rows[0]?.mark ?? '';
  };
  for (const table of walletTables) out[`wallet.${table}`] = await mark(`wallet.${table}`, 'sub_account_id');
  out['rebilling_settings'] = await mark('rebilling_settings', 'target_id');
  return out;
}
const HOURLY_CLOSE = ['wallet.hour_close', 'wallet.transfer'];
const changedBetween = (before: Marks, after: Marks): string[] => {
  const changed = Object.keys(after).filter((table) => after[table] !== before[table]);
  return changed.includes('wallet.hour_close') ? changed.filter((table) => !HOURLY_CLOSE.includes(table)) : changed;
};

async function held(id: string, kind: 'sub_wallet' | 'slice'): Promise<number> {
  const { rows } = await h.pools.admin.query<{ held: string }>('SELECT (available + reserved)::text AS held FROM wallet.balance_row WHERE kind = $2 AND sub_account_id::text = $1', [id, kind]);
  return Number(rows[0]?.held ?? '0');
}
const chargedSince = (mark: number): number[] => h.fakes.payments.sent.slice(mark).map((c) => c.amountMicros);

async function reservationOf(id: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id::text FROM wallet.reservation WHERE sub_account_id::text = $1 ORDER BY created_at LIMIT 1', [id]);
  return rows[0]?.id ?? randomUUID();
}

function inputOf(tool: Tool, id: string, n: number, reservation: string): unknown {
  switch (tool) {
    case 'wallet.client-topups.create':
      return { subAccountId: id, amount: { amountMicros: TOP_UP, currency: 'USD' } };
    case 'wallet.billing-card.set':
      return { subAccountId: id, token: 'tok_fake_visa' };
    case 'wallet.caps.update':
      return { subAccountId: id, daily: usd(100 + n), clientTopUpsPerDay: usd(1_000 + n) };
    case 'wallet.alerts.update':
      return { subAccountId: id, level: usd(1 + n) };
    case 'wallet.auto-recharge.update':
      return { subAccountId: id, on: true, threshold: usd(1), amount: usd(20), monthlyLimit: usd(100 + n) };
    case 'rebilling.set':
      return { target: { subAccountId: id }, item: 'calls', rebill: true, markupBps: 15_000 + 100 * n, currency: 'USD' };
    case 'wallet.reservations.get':
      return { id: reservation };
    default:
      return { subAccountId: id };
  }
}

async function ask(d: Driver, id: string, n: number): Promise<Batch> {
  const owed = await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM wallet.topup WHERE sub_account_id::text = $1 AND entry_owed', [id]);
  if (owed.rows[0]?.n !== '0') await h.clock.advance(2 * 60_000 + 1_000);
  await settle();
  const [wallet, slice] = [await held(id, 'sub_wallet'), await held(id, 'slice')];
  const refunds = h.fakes.payments.refunds.length;
  const reservation = await reservationOf(id);
  let tells = false;
  let before = await settledMarks(id);
  const by = await each(TOOLS, async (tool): Promise<Did> => {
    const charges = h.fakes.payments.sent.length;
    const outcome = await d.call(tool, inputOf(tool, id, n, reservation), { operationId: randomUUID() });
    await settle();
    if (tool === 'wallet.get' && outcome.ok) {
      const read = outcome.data as { subAccountWallet: { available: { amountMicros: number }; reserved: { amountMicros: number } } | null };
      tells = read.subAccountWallet !== null && read.subAccountWallet.available.amountMicros + read.subAccountWallet.reserved.amountMicros === (await held(id, 'sub_wallet'));
    }
    const after = await marks(id);
    const did = { said: said(outcome), changed: changedBetween(before, after), charged: chargedSince(charges) };
    before = after;
    return did;
  });
  return { by, tells, refunds: h.fakes.payments.refunds.length - refunds, wallet: (await held(id, 'sub_wallet')) - wallet, slice: (await held(id, 'slice')) - slice };
}

async function settledMarks(id: string): Promise<Marks> {
  let last = await marks(id);
  for (const end = Date.now() + 15_000; Date.now() < end; ) {
    await settle();
    await new Promise((done) => setTimeout(done, 300));
    const now = await marks(id);
    if (changedBetween(last, now).length === 0) return now;
    last = now;
  }
  return last;
}

async function inside(place: Place): Promise<Inside> {
  await settle();
  const before = await settledMarks(place.id);
  const wallet = await held(place.id, 'sub_wallet');
  const charges = h.fakes.payments.sent.length;
  const d = rest(h, OWNER, place.name);
  const mcp = h.assistant(OWNER, { subAccount: place.name }).driver('mcp');
  const topUp = { subAccountId: place.id, amount: { amountMicros: TOP_UP, currency: 'USD' } };
  const out: Record<string, string> = {};
  out['wallet.get'] = said(await d.call('wallet.get', {}));
  out['wallet.client-topups.create'] = said(await d.call('wallet.client-topups.create', topUp, { operationId: randomUUID() }));
  out['wallet.billing-card.set'] = said(await d.call('wallet.billing-card.set', { subAccountId: place.id, token: 'tok_fake_visa' }));
  out['wallet.alerts.update'] = said(await d.call('wallet.alerts.update', { level: usd(9) }));
  out['wallet.auto-recharge.update'] = said(await d.call('wallet.auto-recharge.update', { on: true, threshold: usd(1), amount: usd(20), monthlyLimit: usd(77) }));
  out['wallet.usage.list'] = said(await d.call('wallet.usage.list', {}));
  out['wallet.receipts.list'] = said(await d.call('wallet.receipts.list', {}));
  out['wallet.caps.get'] = said(await d.call('wallet.caps.get', { subAccountId: place.id }));
  out['a Connected assistant: wallet.client-topups.create'] = said(await mcp.call('wallet.client-topups.create', topUp, { operationId: randomUUID() }));
  out['a Connected assistant: wallet.get'] = said(await mcp.call('wallet.get', {}));
  await settle();
  return { said: out, changed: changedBetween(before, await marks(place.id)), charged: chargedSince(charges), wallet: (await held(place.id, 'sub_wallet')) - wallet };
}

interface Turn {
  message: {
    toolCalls: { tool: string; ok: boolean; error: { code: string; message: string } | null }[];
    previews: { id: string; tool: string; status: string }[];
  };
}

async function panel(id: string, mode: Record<string, unknown>): Promise<Panel> {
  const TOOL = 'wallet.client-topups.create';
  const charges = h.fakes.payments.sent.length;
  const wallet = await held(id, 'sub_wallet');
  h.fakes.ai.script([{ tool: TOOL, input: { subAccountId: id, amount: { amountMicros: TOP_UP, currency: 'USD' } } }, { text: 'Ready for you to check.' }]);
  const turn = ok<Turn>(await owner().call('assistant.messages.send', { text: `Top that client's Wallet up by 5 dollars (${randomUUID().slice(0, 8)})`, ...mode }), 'asking the assistant for a top-up');
  await settle();
  const ran = turn.message.toolCalls.filter((c) => c.tool === TOOL).map((c) => (c.ok ? 'ok' : (c.error?.code ?? 'failed')));
  const open = turn.message.previews.find((c) => c.tool === TOOL && c.status === 'open');
  const chargedBeforeClick = chargedSince(charges);
  const click = open ? codeOf(said(await owner().call('assistant.previews.confirm', { id: open.id }))) : 'no card';
  await settle();
  return { ran, cards: turn.message.previews.filter((c) => c.tool === TOOL).map((c) => c.status), chargedBeforeClick, click, charged: chargedSince(charges), wallet: (await held(id, 'sub_wallet')) - wallet };
}

async function autoRuns(id: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ run: string }>(`SELECT state || ' ' || amount::text AS run FROM wallet.topup WHERE sub_account_id::text = $1 AND op_key LIKE 'auto:%' ORDER BY created_at, op_key`, [id]);
  return rows.map((r) => r.run);
}

async function rowsOf(accountId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ mark: string }>(
    `SELECT coalesce(md5(string_agg(kind || coalesce(sub_account_id::text, '') || available::text || reserved::text, '|' ORDER BY kind, sub_account_id)), '') AS mark FROM wallet.balance_row WHERE account_id = $1`,
    [accountId],
  );
  return rows[0]?.mark ?? '';
}

async function purgedRead(d: Driver): Promise<PurgedRead> {
  const outcome = await d.call('wallet.get', {});
  if (!outcome.ok) return { said: said(outcome), listed: null };
  const read = outcome.data as { account: { purged?: { name: string; available: { amountMicros: number }; reserved: { amountMicros: number } }[] } | null };
  const label = (name: string): string => (name === places.gone.name ? 'gone' : name === places.spent.name ? 'spent' : name);
  return { said: 'ok', listed: read.account?.purged?.map((p) => `${label(p.name)}: ${p.available.amountMicros + p.reserved.amountMicros}`) ?? null };
}

const refunded = (paymentId: string, amountMicros: number, id?: string): FakeEvent => ({
  ...(id === undefined ? {} : { id }),
  type: 'refund.succeeded',
  data: { paymentId, refundId: `re_dashboard_${randomUUID()}`, amountMicros, currency: 'USD' },
});

async function step(steps: Step[], id: string, what: string, send: () => Promise<Outcome>): Promise<void> {
  const before = await held(id, 'sub_wallet');
  const taken = codeOf(said(await send()));
  await settle();
  const left = await held(id, 'sub_wallet');
  steps.push({ what, taken, change: left - before, left });
}

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  const errorsFrom = h.unexpectedErrors.length;
  const kestrel = h.world.account('Kestrel').id;
  const juniperBefore = await rowsOf(kestrel);
  const found = await h.pools.admin.query<{ name: string }>(
    `SELECT c.table_name AS name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'wallet' AND c.column_name = 'sub_account_id' AND t.table_type = 'BASE TABLE' ORDER BY 1`,
  );
  walletTables = found.rows.map((r) => r.name);

  const account = ok<{ account: { id: string } }>(await owner().call('payments.accounts.connect', { provider: 'fake' }), "connecting Harbor's Payment account").account;
  payAccount = account.id;
  ok(await deliver(h, payAccount, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } }), 'the Payment account ready');
  ok(await owner().call('brands.payment-account.set', { brandId: h.world.brand('Harbor Digital').id, paymentAccountId: payAccount }), 'Harbor Digital sells through it');

  const gone = await client('gone');
  const spent = await client('spent', ['texts', 'ai']);
  await draft(gone);
  await draft(spent);
  await settle();
  const atDelete = { wallet: await held(gone.id, 'sub_wallet'), slice: await held(gone.id, 'slice') };
  await trash(gone);
  await trash(spent);
  const [refundsAtDelete, chargesAtDelete] = [h.fakes.payments.refunds.length, h.fakes.payments.sent.length];
  await h.clock.advance(30 * DAY + HOUR);
  await until(
    async () => {
      const { rows } = await h.pools.admin.query<{ purged: boolean }>('SELECT purged_at IS NOT NULL AS purged FROM sub_accounts WHERE id = ANY($1::uuid[])', [[gone.id, spent.id]]);
      return rows.every((r) => r.purged) ? true : null;
    },
    'gone and spent purged',
    2 * MINUTE,
  );
  await settle();
  const purge: Facts['purge'] = {
    rows: (await h.pools.admin.query('SELECT 1 FROM sub_accounts WHERE id = $1', [gone.id])).rows.length,
    wallet: [atDelete.wallet, await held(gone.id, 'sub_wallet')],
    slice: [atDelete.slice, await held(gone.id, 'slice')],
    kept: Object.fromEntries(Object.entries(await marks(gone.id)).map(([table, mark]) => [table, Number(mark.split(':')[0])])),
    refunds: h.fakes.payments.refunds.length - refundsAtDelete,
    charges: h.fakes.payments.sent.length - chargesAtDelete,
  };

  const standing = await client('standing');
  const trashed = await client('trashed');
  const auto = await client('auto', ['texts', 'ai']);
  places = { gone, spent, standing, trashed, auto };
  await draft(standing);
  await draft(trashed);
  h.fakes.ai.script([{ tool: 'contacts.list', input: { limit: 1 }, usage: { input: 2_000, output: 1_000 } }, { fail: true }]);
  ok(await rest(h, OWNER, auto.name).call('assistant.messages.send', { text: `List one Contact (${randomUUID().slice(0, 8)})`, mode: 'auto' }), 'an assistant answer in `auto` whose turn stays open');
  await settle();
  const autoOpen = await held(auto.id, 'sub_wallet');

  const key = ok<{ key: { id: string }; secret: string }>(await owner().call('keys.create', { name: `Wallet key ${randomUUID().slice(0, 6)}`, kind: 'master' }), 'a master key of Harbor');
  const [inApp] = h.inAppAssistant(OWNER).drivers;
  if (!inApp) throw new Error('the in-app assistant has no driver');
  const drivers: Record<Caller, Driver> = {
    owner: owner(),
    admin: rest(h, ADMIN, null),
    key: h.app({ id: key.key.id, secret: key.secret }, { subAccount: null, brand: 'Harbor Digital' }).driver('rest'),
    connected: h.assistant(OWNER).driver('mcp'),
    'in-app': inApp,
    kestrel: rest(h, KESTREL_OWNER, null),
  };

  const setting = (on: boolean) => owner().call('wallet.auto-recharge.update', { subAccountId: auto.id, on, threshold: { amountMicros: LEVEL, currency: 'USD' }, amount: usd(20), monthlyLimit: usd(500) });
  const set = said(await setting(true));

  await trash(trashed);
  await trash(auto);
  await settle();

  const purgedBy = await each(CALLERS, (who) => purgedRead(drivers[who]));
  const lee = await asRole(h, 'Lee', { rights: { billing: ALL_RIGHTS } }, () => purgedRead(rest(h, 'Lee', null)));
  const listing = await owner().call('wallet.get', {});
  const entry = listing.ok ? ((listing.data as { account: { purged?: { name: string; topUps?: { paymentId: string; postedAt: string; amount: unknown }[] }[] } | null }).account?.purged ?? []).find((p) => p.name === gone.name) : undefined;
  const paid = await h.pools.admin.query<{ day: string }>(
    `SELECT to_char(coalesce(posted_at, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day FROM wallet.topup WHERE sub_account_id::text = $1 AND payment_ref = $2`,
    [gone.id, gone.paymentId],
  );
  const purgedPayment: Facts['purgedPayment'] = {
    listed: entry !== undefined,
    topUps: entry?.topUps?.map((t) => ({ paymentId: t.paymentId === gone.paymentId, day: t.postedAt.startsWith(paid.rows[0]?.day ?? 'no day'), amount: t.amount })) ?? null,
  };

  const ids: Record<Target, string> = { never: randomUUID(), gone: gone.id, trashed: trashed.id, standing: standing.id };
  const asked = await each(CALLERS, (who) => each(TARGETS, (target) => ask(drivers[who], ids[target], CALLERS.indexOf(who) + 1)));
  const shown = ['gone', 'trashed', 'standing'] as const;
  const panels = { auto: await each(shown, (target) => panel(ids[target], { mode: 'auto' })), plain: await each(shown, (target) => panel(ids[target], {})) };
  const insides = await each(['trashed', 'standing'] as const, (target) => inside(places[target]));

  const charges = h.fakes.payments.sent.length;
  const autoLook = async (): Promise<AutoLook> => ({ wallet: await held(auto.id, 'sub_wallet'), runs: await autoRuns(auto.id), charged: chargedSince(charges) });
  await h.clock.advance(61_000);
  await h.clock.advance(61_000);
  const above = await autoLook();
  await h.clock.advance(61 * MINUTE);
  await h.clock.advance(61_000);
  await h.clock.advance(61_000);
  const below = await autoLook();
  await h.clock.advance(DAY);
  const dayOn = await autoLook();
  ok(await owner().call('clients.restore', { id: auto.id }), 'restoring `auto`');
  ok(await owner().call('clients.resume', { id: auto.id }), 'resuming `auto`');
  await h.clock.advance(61_000);
  await h.clock.advance(61_000);
  const restored = await autoLook();
  ok(await setting(false), 'automatic top-up of `auto` off');

  const rowsBeforeClose = await rowsOf(harbor());
  const closeBy = await each(CALLERS, async (who) => codeOf(said(await drivers[who].call('wallet.slices.close', { inTrashDays: 1 }))));
  const closeByOperator = codeOf(said(await h.operator('Harbor').driver('internal').call('wallet.slices.close', { inTrashDays: 1 })));
  await settle();
  const close: Facts['close'] = { said: { ...closeBy, operator: closeByOperator }, changed: rowsBeforeClose !== (await rowsOf(harbor())) };

  await settle();
  const holds = await h.pools.admin.query<{ state: string }>('SELECT state FROM wallet.reservation WHERE sub_account_id = $1 ORDER BY created_at', [trashed.id]);
  const later: Facts['later'] = {
    runs: await autoRuns(trashed.id),
    automaticCharges: h.fakes.payments.sent.filter((c) => c.subAccountId === trashed.id && /automatic/i.test(c.description)).length,
    holds: holds.rows.map((r) => r.state),
  };

  const card = await each(['trashed', 'standing'] as const, async (target) => {
    const id = places[target].id;
    const once = async (): Promise<Did> => {
      const before = await marks(id);
      const mark = h.fakes.payments.sent.length;
      const outcome = await owner().call('wallet.billing-card.set', { subAccountId: id, token: 'tok_fake_3ds' });
      await settle();
      return { said: said(outcome), changed: changedBetween(before, await marks(id)), charged: chargedSince(mark) };
    };
    return { first: await once(), second: await once() };
  });

  const refundsMade = h.fakes.payments.refunds.length;
  const operator = h.operator('Harbor').driver('internal');
  const by = await each(['standing', 'trashed', 'gone'] as const, async (target) => {
    const place = places[target];
    const legal = said(await operator.call('wallet.refunds.legal', { accountId: harbor(), paymentId: place.paymentId, amount: usd(5), legalReason: 'A regulator ordered it' })).replace(/ch_\S+/, '<payment>');
    const payments = said(await owner().call('payments.refunds.create', { paymentId: place.paymentId, amount: usd(5) }));
    const dashboard: Step[] = [];
    const forged = signed(refunded(place.paymentId, 5_000_000));
    await step(dashboard, place.id, 'a refund of 5 USD, its signature forged', () => deliverRaw(h, payAccount, forged.payload, 'forged'));
    const first = signed(refunded(place.paymentId, 5_000_000, `evt_${randomUUID()}`));
    await step(dashboard, place.id, 'a refund of 5 USD', () => deliverRaw(h, payAccount, first.payload, first.signature));
    await step(dashboard, place.id, 'the same event again', () => deliverRaw(h, payAccount, first.payload, first.signature));
    await step(dashboard, place.id, 'a refund of 20 USD, with 15 left of the payment', () => deliver(h, payAccount, refunded(place.paymentId, 20_000_000)));
    await step(dashboard, place.id, 'a refund of 5 USD, with nothing left of the payment', () => deliver(h, payAccount, refunded(place.paymentId, 5_000_000)));
    return { legal, payments, dashboard };
  });
  const afterRefund = await purgedRead(owner());
  const inWords = (e: { tool: string; error: unknown }) => `${e.tool}: ${e.error instanceof Error ? e.error.message : JSON.stringify(e.error)}`;
  const errorsBefore = h.unexpectedErrors.slice(errorsFrom).map(inWords);
  const spentSteps: Step[] = [];
  await step(spentSteps, spent.id, 'the whole 20 USD of the top-up, 10,500 of it spent', () => deliver(h, payAccount, refunded(spent.paymentId, FUNDS)));
  const spentErrors = h.unexpectedErrors.slice(errorsFrom + errorsBefore.length).map(inWords);
  const errorsAfter = h.unexpectedErrors.length;
  const liveSteps: Step[] = [];
  const run = await h.pools.admin.query<{ ref: string | null }>(`SELECT payment_ref AS ref FROM wallet.topup WHERE sub_account_id = $1 AND op_key LIKE 'auto:%' AND state = 'posted' ORDER BY created_at LIMIT 1`, [auto.id]);
  await step(liveSteps, auto.id, 'the whole 20 USD of the first top-up', () => deliver(h, payAccount, refunded(auto.paymentId, FUNDS)));
  await step(liveSteps, auto.id, 'the whole 20 USD of the automatic top-up, 10,500 of the 40 spent', () => deliver(h, payAccount, refunded(run.rows[0]?.ref ?? 'none', FUNDS)));

  facts = {
    purge,
    asked,
    panel: panels,
    inside: insides,
    card,
    auto: { open: autoOpen, set, above, below, dayOn, restored },
    later,
    refunds: {
      tools: h.registry.tools.map((t) => t.name).filter((name) => /refund/.test(name)),
      request: said(await owner().call('wallet.refunds.request', { amount: usd(5), reason: 'The client asked for it back' })),
      by,
      spent: spentSteps,
      spentErrors,
      live: liveSteps,
      weAsked: h.fakes.payments.refunds.length - refundsMade,
    },
    purged: { ...purgedBy, lee, afterRefund },
    purgedPayment,
    close,
    juniperUnchanged: juniperBefore === (await rowsOf(kestrel)),
    errors: [...errorsBefore, ...h.unexpectedErrors.slice(errorsAfter).map(inWords)],
  };
}, 9 * MINUTE);
afterAll(async () => {
  await h?.close();
});

const PANEL_NOT_FOUND: Panel = { ran: ['not_found'], cards: [], chargedBeforeClick: [], click: 'no card', charged: [], wallet: 0 };
const PANEL_CARD_NOT_FOUND: Panel = { ran: [], cards: ['open'], chargedBeforeClick: [], click: 'not_found', charged: [], wallet: 0 };
const CLOSE_REFUSED: Facts['close']['said'] = { owner: 'unknown_tool', admin: 'unknown_tool', key: 'unknown_tool', connected: 'unknown_tool', 'in-app': 'unknown_tool', kestrel: 'unknown_tool', operator: 'unknown_tool' };
const CARD_ROWS = ['wallet.billing_card'];

function acted(batch: Batch): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const tool of TOOLS) {
    const did = batch.by[tool];
    if (did.changed.length > 0 || did.charged.length > 0) out[tool] = { changed: did.changed, charged: did.charged };
  }
  if (batch.wallet !== 0 || batch.slice !== 0 || batch.refunds !== 0) out['moved'] = { wallet: batch.wallet, slice: batch.slice, refunds: batch.refunds };
  return out;
}
const answers = (batch: Batch, tools: readonly Tool[] = TOOLS): Partial<Record<Tool, string>> => Object.fromEntries(tools.map((tool) => [tool, batch.by[tool].said]));
const codes = (batch: Batch): string[] => [...new Set(TOOLS.map((tool) => codeOf(batch.by[tool].said)))].sort();
const topUpAnswer = (answer: string): string => (answer === 'ok' ? 'paid' : answer === NOT_FOUND || answer.startsWith('invalid_input at subAccountId') ? 'refused' : answer);

describe('a purged Sub-account, an id that never was, and another Account', () => {
  it("nobody is answered anything of a purged Sub-account that an id that never was would not be: Harbor's Owner and Admin are told not_found by every tool, a key and the assistants the same or the refusal that comes before any tool; nothing is charged, held, moved or changed; and Kestrel's Owner is told not_found of every Sub-account of Harbor's, standing, in the trash or purged", () => {
    const differs = pick(OWN, (who) => TOOLS.filter((tool) => facts.asked[who].gone.by[tool].said !== facts.asked[who].never.by[tool].said));
    expect({
      purge: { rows: facts.purge.rows, wallet: facts.purge.wallet[1] - facts.purge.wallet[0], slice: facts.purge.slice[1], held: facts.purge.wallet[1], refunds: facts.purge.refunds, charges: facts.purge.charges },
      gone: pick(OWN, (who) => codes(facts.asked[who].gone)),
      differs,
      acted: pick(OWN, (who) => ({ gone: acted(facts.asked[who].gone), never: acted(facts.asked[who].never) })),
      kestrel: pick(TARGETS, (target) => ({ answers: [...new Set(Object.values(answers(facts.asked.kestrel[target])))], acted: acted(facts.asked.kestrel[target]) })),
      juniperUnchanged: facts.juniperUnchanged,
      panel: { auto: facts.panel.auto.gone, plain: facts.panel.plain.gone },
      errors: facts.errors,
    }).toEqual({
      purge: { rows: 0, wallet: 0, slice: 0, held: FUNDS, refunds: 0, charges: 0 },
      gone: { owner: ['not_found'], admin: ['not_found'], key: ['forbidden', 'not_found'], connected: ['approval_required', 'not_found'], 'in-app': ['approval_required', 'not_found'] },
      differs: { owner: [], admin: [], key: [], connected: [], 'in-app': [] },
      acted: pick(OWN, () => ({ gone: {}, never: {} })),
      kestrel: pick(TARGETS, () => ({ answers: [NOT_FOUND], acted: {} })),
      juniperUnchanged: true,
      panel: { auto: PANEL_CARD_NOT_FOUND, plain: PANEL_NOT_FOUND },
      errors: [],
    });
  });
});

describe('inside a Sub-account in the trash', () => {
  it("its own Wallet tools are not found there, for Harbor's Owner and for a Connected assistant: a top-up, its card, its low-balance level, its automatic top-up and every read; nothing is charged and no row changes; and each works in a Sub-account that stands", () => {
    const tools = Object.keys(facts.inside.standing.said);
    expect({ trashed: facts.inside.trashed, standing: facts.inside.standing }).toEqual({
      trashed: { said: Object.fromEntries(tools.map((tool) => [tool, NOT_FOUND])), changed: [], charged: [], wallet: 0 },
      standing: {
        said: Object.fromEntries(tools.map((tool) => [tool, 'ok'])),
        changed: ['wallet.alert_setting', 'wallet.auto_recharge', 'wallet.balance_row', 'wallet.receipt', 'wallet.topup', 'wallet.transfer'],
        charged: [TOP_UP, TOP_UP],
        wallet: 2 * TOP_UP,
      },
    });
  });
});

describe('a Sub-account in the trash, named at Account scope', () => {
  it("regression: a client's card is not charged for a Sub-account in the trash, whoever tops it up at Account scope: Harbor's Owner and Admin, a key, a Connected assistant, the in-app assistant, and its panel when the Owner asks it, are each refused and nothing is charged; each is paid for a Sub-account that stands", () => {
    const TOOL = 'wallet.client-topups.create';
    const paid = (target: 'trashed' | 'standing') => ({
      ...pick(OWN, (who) => ({ answer: topUpAnswer(facts.asked[who][target].by[TOOL].said), charged: facts.asked[who][target].by[TOOL].charged, wallet: facts.asked[who][target].wallet })),
      'the panel in Auto': { charged: facts.panel.auto[target].charged, wallet: facts.panel.auto[target].wallet },
      'the panel with no mode': { charged: facts.panel.plain[target].charged, wallet: facts.panel.plain[target].wallet },
    });
    const each5 = { answer: 'paid', charged: [TOP_UP], wallet: TOP_UP };
    const none = { answer: 'refused', charged: [], wallet: 0 };
    expect({ standing: paid('standing'), trashed: paid('trashed') }).toEqual({
      standing: { ...pick(OWN, () => each5), 'the panel in Auto': { charged: [TOP_UP], wallet: TOP_UP }, 'the panel with no mode': { charged: [TOP_UP], wallet: TOP_UP } },
      trashed: { ...pick(OWN, () => none), 'the panel in Auto': { charged: [], wallet: 0 }, 'the panel with no mode': { charged: [], wallet: 0 } },
    });
  });

  it("regression: the four settings tools refuse a Sub-account in the trash at Account scope, as its top-up does: its billing card, caps, low-balance level and automatic top-up are each refused and nothing changes", () => {
    const saved = (target: 'trashed' | 'standing') => pick(OWN, (who) => pick(SETTINGS, (tool) => ({ said: codeOf(facts.asked[who][target].by[tool].said), changed: facts.asked[who][target].by[tool].changed, charged: facts.asked[who][target].by[tool].charged })));
    const card = (target: 'trashed' | 'standing') => pick(['first', 'second'] as const, (which) => ({ ...facts.card[target][which], said: codeOf(facts.card[target][which].said) }));
    const person = {
      'wallet.billing-card.set': { said: 'ok', changed: [], charged: [] },
      'wallet.caps.update': { said: 'ok', changed: ['wallet.cap'], charged: [] },
      'wallet.alerts.update': { said: 'ok', changed: ['wallet.alert_setting'], charged: [] },
      'wallet.auto-recharge.update': { said: 'ok', changed: ['wallet.auto_recharge'], charged: [] },
    };
    const agent = (refusal: string, level: Did) => ({ ...pick(SETTINGS, () => ({ said: refusal, changed: [], charged: [] })), 'wallet.alerts.update': level });
    const callers = (own: Record<(typeof SETTINGS)[number], Did>) => ({
      owner: own,
      admin: own,
      key: agent('forbidden', own['wallet.alerts.update']),
      connected: agent('approval_required', own['wallet.alerts.update']),
      'in-app': agent('approval_required', own['wallet.alerts.update']),
    });
    const REFUSED = { said: 'invalid_input at subAccountId', changed: [], charged: [] };
    expect({ trashed: saved('trashed'), standing: saved('standing'), card: { trashed: card('trashed'), standing: card('standing') } }).toEqual({
      trashed: callers(pick(SETTINGS, () => REFUSED)),
      standing: callers(person),
      card: { trashed: { first: REFUSED, second: REFUSED }, standing: { first: { said: 'ok', changed: [], charged: [] }, second: { said: 'ok', changed: CARD_ROWS, charged: [] } } },
    });
  });

  it("an automatic top-up switched on before the delete makes no run in the trash, even once the balance falls under its level, and runs again once the Sub-account is restored, charging its client's card as it did; nothing is charged or held in the trash", () => {
    expect({ auto: facts.auto, later: facts.later }).toEqual({
      auto: {
        open: FUNDS,
        set: 'ok',
        above: { wallet: FUNDS, runs: [], charged: [] },
        below: { wallet: FUNDS - REBILLED_DRAFT, runs: [], charged: [] },
        dayOn: { wallet: FUNDS - REBILLED_DRAFT, runs: [], charged: [] },
        restored: { wallet: 2 * FUNDS - REBILLED_DRAFT, runs: [`posted ${FUNDS}`], charged: [FUNDS] },
      },
      later: { runs: [], automaticCharges: 0, holds: ['settled'] },
    });
  });

  it("at Account scope Harbor's own callers read the Wallet of a Sub-account in the trash as they read one that stands, and an export of its usage is written; its rebilling is not found; no money moves", () => {
    const QUIET: readonly Tool[] = [...READS, 'wallet.usage.export', 'rebilling.set'];
    const read = (target: 'trashed' | 'standing') => pick(OWN, (who) => ({ ...pick(QUIET, (tool) => codeOf(facts.asked[who][target].by[tool].said)), tells: facts.asked[who][target].tells }));
    const reads = (settled: string, exported: string, rebilling: [string, string]) => ({
      'wallet.get': 'ok',
      'wallet.caps.get': 'ok',
      'wallet.usage.list': 'ok',
      'wallet.settled.get': settled,
      'rebilling.get': rebilling[1],
      'wallet.reservations.get': 'ok',
      'wallet.usage.export': exported,
      'rebilling.set': rebilling[0],
      tells: true,
    });
    const inTrash = (settled: string, exported: string, set: string) => reads(settled, exported, [set, 'not_found']);
    const stands = (settled: string, exported: string, set: string) => reads(settled, exported, [set, 'ok']);
    expect({
      trashed: read('trashed'),
      standing: read('standing'),
      exports: pick(OWN, (who) => facts.asked[who].trashed.by['wallet.usage.export'].changed),
      moved: pick(OWN, (who) => [...READS, 'wallet.usage.export' as const].flatMap((tool) => facts.asked[who].trashed.by[tool].charged)),
    }).toEqual({
      trashed: {
        owner: inTrash('ok', 'ok', 'not_found'),
        admin: inTrash('not_found', 'ok', 'not_found'),
        key: inTrash('not_found', 'forbidden', 'forbidden'),
        connected: inTrash('ok', 'approval_required', 'approval_required'),
        'in-app': inTrash('ok', 'approval_required', 'approval_required'),
      },
      standing: {
        owner: stands('ok', 'ok', 'ok'),
        admin: stands('not_found', 'ok', 'ok'),
        key: stands('not_found', 'forbidden', 'forbidden'),
        connected: stands('ok', 'approval_required', 'approval_required'),
        'in-app': stands('ok', 'approval_required', 'approval_required'),
      },
      exports: { owner: ['wallet.usage_export'], admin: ['wallet.usage_export'], key: [], connected: [], 'in-app': [] },
      moved: pick(OWN, () => []),
    });
  });
});

describe("what a purge left of a client's own money", () => {
  it("wallet.get at Account scope lists the client's money a purge left, by the purged Sub-account's name, to Harbor's callers who reach every Sub-account, and to nobody else: a User of a narrower reach reads an empty list, another Account none of Harbor's, and a Sub-account Wallet refunded in full is listed no more", () => {
    const both = { said: 'ok', listed: [`gone: ${FUNDS}`, `spent: ${FUNDS - REBILLED_DRAFT}`] };
    const { afterRefund, ...readers } = facts.purged;
    expect({ readers, goneAfterRefund: afterRefund.listed?.some((entry) => entry.startsWith('gone')) ?? null }).toEqual({
      readers: { owner: both, admin: both, key: both, connected: both, 'in-app': both, kestrel: { said: 'ok', listed: [] }, lee: { said: 'ok', listed: [] } },
      goneAfterRefund: false,
    });
  });

  it("regression: wallet.get's listing of a purged Sub-account's own Sub-account Wallet names its client's top-up: the provider's payment id, the day it was posted and its 20 USD, so the agency can find the payment in its provider's dashboard", () => {
    expect(facts.purgedPayment).toEqual({ listed: true, topUps: [{ paymentId: true, day: true, amount: { amountMicros: FUNDS, currency: 'USD' } }] });
  });

  it("wallet.slices.close is the platform's alone: Harbor's Owner and Admin, a key, a Connected assistant, the in-app assistant, an Operator and another Account's Owner are each told there is no such tool, and no row of Harbor's Wallet changes", () => {
    expect({ refused: Object.values(facts.close.said).every((answer) => answer !== 'ok'), said: facts.close.said, changed: facts.close.changed }).toEqual({ refused: true, said: CLOSE_REFUSED, changed: false });
  });
});

describe("the refund of a client's top-up", () => {
  const taken = (start: number): Step[] => [
    { what: 'a refund of 5 USD, its signature forged', taken: 'unauthenticated', change: 0, left: start },
    { what: 'a refund of 5 USD', taken: 'ok', change: -5_000_000, left: start - 5_000_000 },
    { what: 'the same event again', taken: 'ok', change: 0, left: start - 5_000_000 },
    { what: 'a refund of 20 USD, with 15 left of the payment', taken: 'ok', change: -15_000_000, left: start - FUNDS },
    { what: 'a refund of 5 USD, with nothing left of the payment', taken: 'ok', change: 0, left: start - FUNDS },
  ];

  it("as it is: no tool refunds a client's top-up, for a Sub-account that stands, one in the trash or a purged one; the provider's own refund lowers the Sub-account Wallet by what was refunded, once, never by more than is left of the payment, and a forged event by nothing, for all three alike", () => {
    const refused = { legal: 'invalid_input at paymentId: No top-up of this Account was paid by <payment>', payments: 'invalid_input: payments.refunds.create runs in a Sub-account; choose one.' };
    const start = pick(['standing', 'trashed', 'gone'] as const, (target) => (facts.refunds.by[target].dashboard[0]?.left ?? 0) >= FUNDS);
    expect({ tools: [...facts.refunds.tools].sort(), request: codeOf(facts.refunds.request), by: facts.refunds.by, start, live: facts.refunds.live, weAsked: facts.refunds.weAsked }).toEqual({
      tools: ['payments.refunds.create', 'payments.refunds.look', 'wallet.refunds.legal', 'wallet.refunds.request'],
      request: 'forbidden',
      by: pick(['standing', 'trashed', 'gone'] as const, (target) => ({ ...refused, dashboard: taken(facts.refunds.by[target].dashboard[0]?.left ?? 0) })),
      start: { standing: true, trashed: true, gone: true },
      live: [
        { what: 'the whole 20 USD of the first top-up', taken: 'ok', change: -FUNDS, left: FUNDS - REBILLED_DRAFT },
        { what: 'the whole 20 USD of the automatic top-up, 10,500 of the 40 spent', taken: 'ok', change: -FUNDS, left: -REBILLED_DRAFT },
      ],
      weAsked: 0,
    });
  });

  it("regression: the provider's refund of a top-up whose money was partly spent takes a purged Sub-account's Wallet to zero and no lower, and its event is taken", () => {
    expect({ refund: facts.refunds.spent, errors: facts.refunds.spentErrors }).toEqual({
      refund: [{ what: 'the whole 20 USD of the top-up, 10,500 of it spent', taken: 'ok', change: -(FUNDS - REBILLED_DRAFT), left: 0 }],
      errors: [],
    });
  });
});

describe("the in-app assistant's panel in Auto", () => {
  it("regression: in Auto the in-app assistant's top-up of a client's Sub-account Wallet waits on a card, and the client's card is charged only at the person's click", () => {
    const seen = facts.panel.auto.standing;
    expect({ ran: seen.ran, cards: seen.cards, chargedBeforeClick: seen.chargedBeforeClick, click: seen.click, charged: seen.charged }).toEqual({ ran: [], cards: ['open'], chargedBeforeClick: [], click: 'ok', charged: [TOP_UP] });
  });
});
