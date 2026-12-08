// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, mcpDriver, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = <T>(name: string) => attackCheck<T>('rebilling-levels.ts', name, { h, expect: acceptanceExpect });

type Held = { rebill: boolean | null; markupBps: number | null };
type Line = { rebilled: boolean; markupBps: number | null; from: string };
const NOT_SET: Held = { rebill: null, markupBps: null };

describe("what a Brand or a Client plan itself holds", () => {
  it('a Client plan holds nothing, then its markup, then a no with no markup, and every surface answers all five kinds alike', async () => {
    const out = await check<{ target: unknown; first: Held; rebilled: Held; surfaces: Record<string, { target: unknown; lines: ({ item: string } & Held)[] }> }>("a Client plan's default through its settings");
    expect(out.first).toEqual(NOT_SET);
    expect(out.rebilled).toEqual({ rebill: true, markupBps: 20_000 });
    const answer = {
      target: out.target,
      lines: [
        { item: 'texts', ...NOT_SET },
        { item: 'calls', ...NOT_SET },
        { item: 'email', rebill: false, markupBps: null },
        { item: 'ai', ...NOT_SET },
        { item: 'numbers', ...NOT_SET },
      ],
    };
    expect(Object.keys(out.surfaces).length).toBeGreaterThan(1);
    for (const [surface, seen] of Object.entries(out.surfaces)) expect(seen, surface).toEqual(answer);
  });

  it("a Client plan with nothing set answers not set under a Brand that rebills, though its client follows the Brand", async () => {
    const out = await check<{ plan: Held; brand: Held; client: Line }>('a Client plan with nothing set under a Brand that rebills');
    expect(out).toEqual({ plan: NOT_SET, brand: { rebill: true, markupBps: 20_000 }, client: { rebilled: true, markupBps: 20_000, from: 'brand' } });
  });

  it("a session inside a Sub-account is refused the Brand's default, the Owner's too, on every surface", async () => {
    const out = await check<Record<string, string | null>>("the Owner inside Acme reads the Brand's default");
    expect(Object.keys(out).length).toBeGreaterThan(1);
    for (const [surface, code] of Object.entries(out)) expect(code, surface).toBe('forbidden');
  });
});

describe('a rebilling setting undone leaves its target as before', () => {
  it("a Client plan's second setting undone shows the first again", async () => {
    expect(await check<Held>("a Client plan's second setting, undone")).toEqual({ rebill: true, markupBps: 20_000 });
  });

  it("regression: a Client plan's first setting for a kind, undone, leaves it holding nothing for that kind, not a setting not to rebill", async () => {
    const out = await check<{ before: Held; set: Held; after: Held }>("a Client plan's first setting, undone");
    expect(out).toEqual({ before: NOT_SET, set: { rebill: true, markupBps: 20_000 }, after: NOT_SET });
  });

  it("regression: a Brand's first setting for a kind, undone, leaves it holding nothing for that kind, not a setting not to rebill", async () => {
    const out = await check<{ before: Held; after: Held }>("a Brand's first setting, undone");
    expect(out).toEqual({ before: NOT_SET, after: NOT_SET });
  });

  it("regression: a Sub-account's first setting, undone, follows its Brand's again: rebilled at the Brand's markup, not held back by a setting of its own", async () => {
    const out = await check<{ before: Line; own: Line; after: Line }>("a Sub-account's first setting under a Brand that rebills, undone");
    const brands = { rebilled: true, markupBps: 20_000, from: 'brand' };
    expect(out).toEqual({ before: brands, own: { rebilled: true, markupBps: 30_000, from: 'sub-account' }, after: brands });
  });
});

describe("the list of every client's rebilling for one kind", () => {
  it("each row is exactly that kind's line of the Sub-account's price list, at every level and for every kind, in the client list's order, alike on every surface", async () => {
    const out = await check<{ differ: unknown[]; levels: string[]; inClientOrder: boolean; surfacesAgree: boolean; birchPlan: boolean }>("the list against each Sub-account's price list, at every level");
    expect(out.differ).toEqual([]);
    expect(out).toMatchObject({ levels: ['brand', 'client-plan', 'none', 'sub-account'], inClientOrder: true, surfacesAgree: true, birchPlan: true });
  });

  it("a client's own no under a Brand that rebills is listed as not rebilled, from its own setting, with no price", async () => {
    const out = await check<{ before: unknown; after: unknown }>("a client's own no in the list");
    expect(out).toEqual({ before: { rebilled: true, markupBps: 20_000, from: 'brand', priced: true }, after: { rebilled: false, markupBps: null, from: 'sub-account', priced: false } });
  });

  it("Lee lists only the Sub-accounts Lee reaches, and so does a Connected assistant on Lee's Grant", async () => {
    const out = await check<Record<string, unknown>>("Lee's list, and an assistant's on Lee's Grant");
    const reach = { names: ['Birch', 'Cedar'], count: 2 };
    expect(out).toEqual({ Lee: reach, "Lee's assistant": reach });
  });
});

describe("a Sub-account's own setting cleared", () => {
  const brands = { rebilled: true, markupBps: 20_000, from: 'brand' };

  it("a client's own 3x cleared under a Brand at 2x follows the Brand in the answer, its price list and the list, and its next text is charged the Brand's 2x (20_000), where the one before was charged its own 3x (30_000)", async () => {
    const out = await check<Record<string, unknown>>("a client's own 3x cleared under a Brand at 2x: its lines and its next charge");
    expect(out).toEqual({ own: { rebilled: true, markupBps: 30_000, from: 'sub-account' }, ownCharge: { refused: false, charged: 30_000 }, answered: brands, priceList: brands, listed: brands, refused: false, charged: 20_000 });
  });

  it('a clear sent again is kept and logs nothing, and the kind beside it keeps its own setting', async () => {
    const out = await check<{ before: Line; first: Line; second: Line; logged: number[]; calls: Line }>('a clear sent twice, and the kind beside it');
    expect(out.before.from).not.toBe('sub-account');
    expect(out).toEqual({ before: out.before, first: out.before, second: out.before, logged: [1, 0], calls: { rebilled: true, markupBps: 30_000, from: 'sub-account' } });
  });

  it("a cleared Sub-account set not to rebill holds that no as its own, a change that is logged, and takes a markup again as one never set", async () => {
    const out = await check<{ first: Line; cleared: Line; no: Line; logged: number; again: Line }>('settings on a cleared Sub-account');
    expect(out.first.from).not.toBe('sub-account');
    expect(out).toEqual({
      first: out.first,
      cleared: out.first,
      no: { rebilled: false, markupBps: null, from: 'sub-account' },
      logged: 1,
      again: { rebilled: true, markupBps: 40_000, from: 'sub-account' },
    });
  });

  it("a clear undone puts the own setting back at its markup, and that undo undone clears it again", async () => {
    const out = await check<{ cleared: Line; undone: Line; redone: Line }>('a clear undone, and done again');
    expect(out).toEqual({ cleared: { rebilled: true, markupBps: 20_000, from: 'brand' }, undone: { rebilled: true, markupBps: 30_000, from: 'sub-account' }, redone: { rebilled: true, markupBps: 20_000, from: 'brand' } });
  });

  it("a session inside the Sub-account is refused a clear, and another agency's Owner is told it is not found; its setting stays", async () => {
    const out = await check<{ inside: string | null; kestrel: string | null; after: Line }>("who is refused a clear of Acme's texts");
    expect(out).toEqual({ inside: 'forbidden', kestrel: 'not_found', after: { rebilled: true, markupBps: 30_000, from: 'sub-account' } });
  });
});

describe('the list and a clear, further', () => {
  it("a client's own 3x cleared under a Brand set not to rebill is not rebilled, and its next text charges its client nothing, where the one before was charged its own 3x (30_000)", async () => {
    const out = await check<Record<string, unknown>>("a client's own 3x cleared under a Brand's no: its line and its next charge");
    expect(out).toEqual({ ownCharge: { refused: false, charged: 30_000 }, answered: { rebilled: false, markupBps: null, from: 'brand' }, refused: false, charged: 0 });
  });

  it('the list asked with no page size answers 25 rows with the count of every client, and its cursor leads to the next ones in order', async () => {
    const out = await check<{ clients: number; firstRows: number; counts: (number | null)[]; inOrder: boolean; lastCursor: string | null }>('the list with no page size');
    expect(out.clients).toBeGreaterThanOrEqual(26);
    expect(out).toEqual({ clients: out.clients, firstRows: 25, counts: [out.clients, out.clients], inOrder: true, lastCursor: out.lastCursor });
    expect(out.lastCursor === null, 'the second page is the last unless more than 50 clients').toBe(out.clients <= 50);
  });

  it("a Connected assistant on a Grant for Acme alone is refused the list of every client's rebilling", async () => {
    const owner = h.as('Owner of Harbor', { subAccount: null }).driver('rest');
    const host = h.world.brand('Harbor Digital').host;
    const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
    const granted = await owner.call('grants.create', { clientId, subAccountIds: [h.world.subAccount('Acme').id] });
    expect(granted.ok, JSON.stringify(granted)).toBe(true);
    const subject = h.world.user('Owner of Harbor').subject;
    const token = async () => (await h.provider.issue({ host, clientId, subject, audience: ['shared-dcr-project'] })).accessToken;
    const assistant = mcpDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host, subAccountId: null, token });
    const listed = await assistant.call('rebilling.list', { item: 'texts', limit: 200 });
    expect(listed.ok ? 'answered' : listed.error.code).toBe('forbidden');
  });
});

describe('settings made, cleared and undone in turn', () => {
  it("a Client plan's setting made and undone, twice over, holds nothing after each undo and its markup after each setting", async () => {
    const seen = await check<Held[]>("a Client plan's setting made and undone twice");
    expect(seen).toEqual([NOT_SET, { rebill: true, markupBps: 20_000 }, NOT_SET, { rebill: true, markupBps: 30_000 }, NOT_SET]);
  });

  it("a clear undone puts the own setting back, a second clear follows the level above again, and a setting after it is the Sub-account's own", async () => {
    const out = await check<{ first: Line; cleared: Line; undone: Line; clearedAgain: Line; set: Line }>('a clear undone, a second clear, then a setting');
    expect(out.first.from).not.toBe('sub-account');
    expect(out).toEqual({
      first: out.first,
      cleared: out.first,
      undone: { rebilled: true, markupBps: 30_000, from: 'sub-account' },
      clearedAgain: out.first,
      set: { rebilled: true, markupBps: 40_000, from: 'sub-account' },
    });
  });
});
