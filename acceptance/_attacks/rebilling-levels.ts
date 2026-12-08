// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { actionEntries, brandId, harborPay, lastAction, plan, pro, subscribe } from '../_support/account.ts';
import { OWNER, accountScope } from '../_support/money.ts';
import { agencyLedger, code, standIn, type StandIn } from '../_support/wallet.ts';
import { freshClient as newClient, textCharge } from './rebilling.ts';

type Item = 'texts' | 'calls' | 'email' | 'ai' | 'numbers';
type Target = { brandId: string } | { clientPlanId: string } | { subAccountId: string };
type Held = { rebill: boolean | null; markupBps: number | null };
type Line = { rebilled: boolean; markupBps: number | null; from: string };

const tag = (): string => Math.random().toString(36).slice(2, 7);

async function heldBy(h: Harness, expect: Expect, target: Target, item: Item, d: Driver = accountScope(h, OWNER)): Promise<Held | null> {
  const list = expect.done<{ lines: ({ item: string } & Held)[] }>(await d.call('rebilling.defaults.get', { target }), 'the rebilling default');
  const line = list.lines.find((l) => l.item === item);
  return line ? { rebill: line.rebill, markupBps: line.markupBps } : null;
}

async function lineOf(h: Harness, expect: Expect, subAccountId: string, item: Item): Promise<Line | null> {
  const list = expect.done<{ lines: ({ item: string } & Line)[] }>(await accountScope(h, OWNER).call('rebilling.get', { subAccountId }), 'the price list');
  const line = list.lines.find((l) => l.item === item);
  return line ? { rebilled: line.rebilled, markupBps: line.markupBps, from: line.from } : null;
}

async function set(h: Harness, expect: Expect, target: Target, item: Item, markupBps: number | null, what: string): Promise<void> {
  expect.done(await accountScope(h, OWNER).call('rebilling.set', markupBps === null ? { target, item, rebill: false } : { target, item, rebill: true, markupBps }), what);
}

async function undoLastSet(h: Harness, expect: Expect): Promise<void> {
  const entry = await lastAction(h, 'rebilling.set');
  expect.done(await accountScope(h, OWNER).call('activity-log.undo', { entryId: entry.id }), 'undoing the setting');
}

async function freshPlan(h: Harness, expect: Expect): Promise<{ clientPlanId: string }> {
  return { clientPlanId: (await plan(h, expect, `Growth ${tag()}`)).id };
}

const freshClient = async (h: Harness, expect: Expect): Promise<string> => (await newClient(h, expect)).id;

async function clear(h: Harness, expect: Expect, subAccountId: string, item: Item): Promise<Line | null> {
  const out = expect.done<{ line: Line }>(await accountScope(h, OWNER).call('rebilling.clear', { subAccountId, item }), 'clearing its own setting');
  return { rebilled: out.line.rebilled, markupBps: out.line.markupBps, from: out.line.from };
}

async function chargeOf(h: Harness, expect: Expect, s: StandIn, name: string): Promise<{ refused: boolean; charged: number }> {
  await s.set(code.cw(s.accountId, s.sub(name)), 5_000_000n, agencyLedger(s.accountId, 'USD'));
  return textCharge(h, expect, s, name);
}

const entriesOf = async (h: Harness, action: string): Promise<number> => (await actionEntries(h, action, 'Harbor')).length;

const checks: AttackChecks = {
  async "a Client plan's default through its settings"({ h, expect }) {
    await harborPay(h, expect);
    const target = await freshPlan(h, expect);
    const first = await heldBy(h, expect, target, 'email');
    await set(h, expect, target, 'email', 20_000, 'email at 2x');
    const rebilled = await heldBy(h, expect, target, 'email');
    await set(h, expect, target, 'email', null, 'email not rebilled');
    const surfaces: Record<string, unknown> = {};
    for (const d of h.as(OWNER, { subAccount: null }).drivers) {
      const list = expect.done<{ target: unknown; lines: ({ item: string } & Held)[] }>(await d.call('rebilling.defaults.get', { target }), `over ${d.surface}`);
      surfaces[d.surface] = { target: list.target, lines: list.lines };
    }
    return { target, first, rebilled, surfaces };
  },

  async "a Client plan with nothing set under a Brand that rebills"({ h, expect }) {
    await harborPay(h, expect);
    await set(h, expect, { brandId: brandId(h) }, 'ai', 20_000, "'Harbor Digital' rebilling AI at 2x");
    const target = await freshPlan(h, expect);
    const client = await freshClient(h, expect);
    return { plan: await heldBy(h, expect, target, 'ai'), brand: await heldBy(h, expect, { brandId: brandId(h) }, 'ai'), client: await lineOf(h, expect, client, 'ai') };
  },

  async "the Owner inside Acme reads the Brand's default"({ h }) {
    const out: Record<string, string | null> = {};
    for (const d of h.as(OWNER, { subAccount: 'Acme' }).drivers) {
      const got = await d.call('rebilling.defaults.get', { target: { brandId: brandId(h) } });
      out[d.surface] = got.ok ? null : got.error.code;
    }
    return out;
  },

  async "a Client plan's first setting, undone"({ h, expect }) {
    await harborPay(h, expect);
    const target = await freshPlan(h, expect);
    const before = await heldBy(h, expect, target, 'numbers');
    await set(h, expect, target, 'numbers', 20_000, 'numbers at 2x');
    const set1 = await heldBy(h, expect, target, 'numbers');
    await undoLastSet(h, expect);
    return { before, set: set1, after: await heldBy(h, expect, target, 'numbers') };
  },

  async "a Brand's first setting, undone"({ h, expect }) {
    await harborPay(h, expect);
    const target = { brandId: brandId(h) };
    const before = await heldBy(h, expect, target, 'numbers');
    await set(h, expect, target, 'numbers', 20_000, 'numbers at 2x');
    await undoLastSet(h, expect);
    return { before, after: await heldBy(h, expect, target, 'numbers') };
  },

  async "a Sub-account's first setting under a Brand that rebills, undone"({ h, expect }) {
    await harborPay(h, expect);
    await set(h, expect, { brandId: brandId(h) }, 'calls', 20_000, "'Harbor Digital' rebilling calls at 2x");
    const client = await freshClient(h, expect);
    const before = await lineOf(h, expect, client, 'calls');
    await set(h, expect, { subAccountId: client }, 'calls', 30_000, "the client's calls at 3x");
    const own = await lineOf(h, expect, client, 'calls');
    await undoLastSet(h, expect);
    return { before, own, after: await lineOf(h, expect, client, 'calls') };
  },

  async "a Client plan's second setting, undone"({ h, expect }) {
    await harborPay(h, expect);
    const target = await freshPlan(h, expect);
    await set(h, expect, target, 'email', 20_000, 'email at 2x');
    await set(h, expect, target, 'email', 30_000, 'email at 3x');
    await undoLastSet(h, expect);
    return heldBy(h, expect, target, 'email');
  },

  async "the list against each Sub-account's price list, at every level"({ h, expect }) {
    await harborPay(h, expect);
    const d = accountScope(h, OWNER);
    const p = await pro(h, expect);
    await subscribe(h, expect, 'Birch', p.id);
    await set(h, expect, { subAccountId: h.world.subAccount('Acme').id }, 'ai', 25_000, "Acme's AI at 2.5x");
    await set(h, expect, { clientPlanId: p.id }, 'numbers', 30_000, "'Pro' numbers at 3x");
    await set(h, expect, { brandId: brandId(h) }, 'calls', 20_000, "'Harbor Digital' calls at 2x");
    type Row = Record<string, unknown> & { subAccountId: string; name: string; brandId: string; clientPlanId: string | null; item: string; from: string };
    const clients = expect.done<{ clients: { id: string; name: string; brandId: string; clientPlanId: string | null }[] }>(await d.call('clients.list', { limit: 200 }), 'the client list').clients;
    const differ: unknown[] = [];
    const levels = new Set<string>();
    const orders: boolean[] = [];
    const surfaces: boolean[] = [];
    for (const item of ['texts', 'calls', 'email', 'ai', 'numbers'] as const) {
      const list = expect.done<{ rows: Row[]; count: number; cursor: string | null }>(await d.call('rebilling.list', { item, limit: 200 }), `the rebilling of ${item}`);
      orders.push(JSON.stringify(list.rows.map((r) => r.subAccountId)) === JSON.stringify(clients.map((c) => c.id)) && list.count === clients.length && list.cursor === null);
      for (const row of list.rows) {
        const own = expect.done<{ lines: Record<string, unknown>[] }>(await d.call('rebilling.get', { subAccountId: row.subAccountId }), `${row.name}'s price list`).lines.find((l) => l['item'] === item);
        const c = clients.find((x) => x.id === row.subAccountId);
        const { subAccountId: _id, name, brandId: brand, clientPlanId, ...line } = row;
        levels.add(row.from);
        if (JSON.stringify(Object.entries(line).sort()) !== JSON.stringify(Object.entries(own ?? {}).sort()) || name !== c?.name || brand !== c?.brandId || clientPlanId !== c?.clientPlanId) differ.push({ item, row, own, client: c });
      }
      for (const other of h.as(OWNER, { subAccount: null }).drivers) {
        const seen = expect.done<{ rows: Row[]; count: number }>(await other.call('rebilling.list', { item, limit: 200 }), `the rebilling of ${item} over ${other.surface}`);
        surfaces.push(JSON.stringify(seen.rows) === JSON.stringify(list.rows) && seen.count === list.count);
      }
    }
    return { differ, levels: [...levels].sort(), inClientOrder: orders.every(Boolean), surfacesAgree: surfaces.every(Boolean), birchPlan: clients.find((c) => c.name === 'Birch')?.clientPlanId === p.id };
  },

  async "a client's own no in the list"({ h, expect }) {
    await harborPay(h, expect);
    await set(h, expect, { brandId: brandId(h) }, 'texts', 20_000, "'Harbor Digital' rebilling texts at 2x");
    const client = await freshClient(h, expect);
    const rowOf = async () => {
      const list = expect.done<{ rows: ({ subAccountId: string; price: unknown } & Line)[] }>(await accountScope(h, OWNER).call('rebilling.list', { item: 'texts', limit: 200 }), 'the rebilling of texts');
      const row = list.rows.find((r) => r.subAccountId === client);
      return row ? { rebilled: row.rebilled, markupBps: row.markupBps, from: row.from, priced: row.price !== null } : null;
    };
    const before = await rowOf();
    await set(h, expect, { subAccountId: client }, 'texts', null, "the client's texts not rebilled");
    return { before, after: await rowOf() };
  },

  async "Lee's list, and an assistant's on Lee's Grant"({ h, expect }) {
    const out: Record<string, unknown> = {};
    const sessions: [string, Driver][] = [
      ['Lee', accountScope(h, 'Lee')],
      ["Lee's assistant", h.assistant('Lee', { subAccount: null }).driver('mcp')],
    ];
    for (const [who, d] of sessions) {
      const list = expect.done<{ rows: { name: string }[]; count: number }>(await d.call('rebilling.list', { item: 'texts', limit: 200 }), `${who} lists the rebilling of texts`);
      out[who] = { names: list.rows.map((r) => r.name), count: list.count };
    }
    return out;
  },

  async "a client's own 3x cleared under a Brand at 2x: its lines and its next charge"({ h, expect }) {
    await harborPay(h, expect);
    await set(h, expect, { brandId: brandId(h) }, 'texts', 20_000, "'Harbor Digital' rebilling texts at 2x");
    const c = await newClient(h, expect);
    await set(h, expect, { subAccountId: c.id }, 'texts', 30_000, "the client's texts at 3x");
    const own = await lineOf(h, expect, c.id, 'texts');
    const s = await standIn(h, { accountId: h.world.account('Harbor').id });
    try {
      const ownCharge = await chargeOf(h, expect, s, c.name);
      const answered = await clear(h, expect, c.id, 'texts');
      const list = expect.done<{ rows: ({ subAccountId: string } & Line)[] }>(await accountScope(h, OWNER).call('rebilling.list', { item: 'texts', limit: 200 }), 'the rebilling of texts');
      const row = list.rows.find((r) => r.subAccountId === c.id);
      return { own, ownCharge, answered, priceList: await lineOf(h, expect, c.id, 'texts'), listed: row ? { rebilled: row.rebilled, markupBps: row.markupBps, from: row.from } : null, ...(await chargeOf(h, expect, s, c.name)) };
    } finally {
      await s.close();
    }
  },

  async "a clear sent twice, and the kind beside it"({ h, expect }) {
    await harborPay(h, expect);
    const client = await freshClient(h, expect);
    const before = await lineOf(h, expect, client, 'texts');
    for (const item of ['texts', 'calls'] as const) await set(h, expect, { subAccountId: client }, item, 30_000, `the client's ${item} at 3x`);
    const start = await entriesOf(h, 'rebilling.clear');
    const first = await clear(h, expect, client, 'texts');
    const afterFirst = await entriesOf(h, 'rebilling.clear');
    const second = await clear(h, expect, client, 'texts');
    const afterSecond = await entriesOf(h, 'rebilling.clear');
    return { before, first, second, logged: [afterFirst - start, afterSecond - afterFirst], calls: await lineOf(h, expect, client, 'calls') };
  },

  async "settings on a cleared Sub-account"({ h, expect }) {
    await harborPay(h, expect);
    const client = await freshClient(h, expect);
    const first = await lineOf(h, expect, client, 'ai');
    await set(h, expect, { subAccountId: client }, 'ai', 30_000, "the client's AI at 3x");
    const cleared = await clear(h, expect, client, 'ai');
    const before = await entriesOf(h, 'rebilling.set');
    await set(h, expect, { subAccountId: client }, 'ai', null, "the client's AI not rebilled");
    const no = await lineOf(h, expect, client, 'ai');
    const logged = (await entriesOf(h, 'rebilling.set')) - before;
    await set(h, expect, { subAccountId: client }, 'ai', 40_000, "the client's AI at 4x");
    return { first, cleared, no, logged, again: await lineOf(h, expect, client, 'ai') };
  },

  async "a clear undone, and done again"({ h, expect }) {
    await harborPay(h, expect);
    await set(h, expect, { brandId: brandId(h) }, 'email', 20_000, "'Harbor Digital' rebilling email at 2x");
    const client = await freshClient(h, expect);
    await set(h, expect, { subAccountId: client }, 'email', 30_000, "the client's email at 3x");
    const cleared = await clear(h, expect, client, 'email');
    const entry = await lastAction(h, 'rebilling.clear');
    const undo = expect.done<{ entryId: string }>(await accountScope(h, OWNER).call('activity-log.undo', { entryId: entry.id }), 'undoing the clear');
    const undone = await lineOf(h, expect, client, 'email');
    expect.done(await accountScope(h, OWNER).call('activity-log.undo', { entryId: undo.entryId }), 'undoing the undo');
    return { cleared, undone, redone: await lineOf(h, expect, client, 'email') };
  },

  async "who is refused a clear of Acme's texts"({ h, expect }) {
    await harborPay(h, expect);
    const acme = h.world.subAccount('Acme').id;
    await set(h, expect, { subAccountId: acme }, 'texts', 30_000, "Acme's texts at 3x");
    const refusal = async (d: Driver) => {
      const got = await d.call('rebilling.clear', { subAccountId: acme, item: 'texts' });
      return got.ok ? null : got.error.code;
    };
    return { inside: await refusal(h.as(OWNER, { subAccount: 'Acme' }).driver('rest')), kestrel: await refusal(accountScope(h, 'Owner of Kestrel')), after: await lineOf(h, expect, acme, 'texts') };
  },

  async "a client's own 3x cleared under a Brand's no: its line and its next charge"({ h, expect }) {
    await harborPay(h, expect);
    await set(h, expect, { brandId: brandId(h) }, 'texts', null, "'Harbor Digital' not rebilling texts");
    const c = await newClient(h, expect);
    await set(h, expect, { subAccountId: c.id }, 'texts', 30_000, "the client's texts at 3x");
    const s = await standIn(h, { accountId: h.world.account('Harbor').id });
    try {
      const ownCharge = await chargeOf(h, expect, s, c.name);
      const answered = await clear(h, expect, c.id, 'texts');
      return { ownCharge, answered, ...(await chargeOf(h, expect, s, c.name)) };
    } finally {
      await s.close();
    }
  },

  async 'the list with no page size'({ h, expect }) {
    const d = accountScope(h, OWNER);
    type Page = { rows: { subAccountId: string }[]; count: number; cursor: string | null };
    const page = async (input: Record<string, unknown>, what: string) => expect.done<Page>(await d.call('rebilling.list', { item: 'texts', ...input }), what);
    for (let have = (await page({ limit: 1 }, 'counting the clients')).count; have < 26; have++) await newClient(h, expect);
    const all = await page({ limit: 200 }, 'the whole list');
    const first = await page({}, 'the list with no page size');
    const next = first.cursor === null ? null : await page({ cursor: first.cursor }, 'the page its cursor leads to');
    const ids = (p: Page | null) => (p ? p.rows.map((r) => r.subAccountId) : []);
    return {
      clients: all.count,
      firstRows: first.rows.length,
      counts: [first.count, next?.count ?? null],
      inOrder: JSON.stringify([...ids(first), ...ids(next)]) === JSON.stringify(ids(all).slice(0, 50)),
      lastCursor: next?.cursor ?? null,
    };
  },

  async "a Client plan's setting made and undone twice"({ h, expect }) {
    await harborPay(h, expect);
    const target = await freshPlan(h, expect);
    const seen: (Held | null)[] = [await heldBy(h, expect, target, 'numbers')];
    for (const markupBps of [20_000, 30_000]) {
      await set(h, expect, target, 'numbers', markupBps, `numbers at ${markupBps / 10_000}x`);
      seen.push(await heldBy(h, expect, target, 'numbers'));
      await undoLastSet(h, expect);
      seen.push(await heldBy(h, expect, target, 'numbers'));
    }
    return seen;
  },

  async "a clear undone, a second clear, then a setting"({ h, expect }) {
    await harborPay(h, expect);
    const client = await freshClient(h, expect);
    const first = await lineOf(h, expect, client, 'email');
    await set(h, expect, { subAccountId: client }, 'email', 30_000, "the client's email at 3x");
    const cleared = await clear(h, expect, client, 'email');
    const entry = await lastAction(h, 'rebilling.clear');
    expect.done(await accountScope(h, OWNER).call('activity-log.undo', { entryId: entry.id }), 'undoing the clear');
    const undone = await lineOf(h, expect, client, 'email');
    const clearedAgain = await clear(h, expect, client, 'email');
    await set(h, expect, { subAccountId: client }, 'email', 40_000, "the client's email at 4x");
    return { first, cleared, undone, clearedAgain, set: await lineOf(h, expect, client, 'email') };
  },
};

export default checks;
