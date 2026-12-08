// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { USER } from '../_support/messaging.ts';
import * as V from '../contracts/conversations.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { P, fund, rang, spareNumber } from '../_support/phone.ts';
import { ADMIN, BIRCH_ADMIN, call, done, forbidden, ident, mentions, poll, refused, rest, userId } from '../_support/steps.ts';
import { withEmptyWallet } from '../_support/wallet.ts';

export const uses: BindingFile['uses'] = {
  'phone.number-pool.ac1': ['wallet.topups.create', 'number-pools.show', 'calls.list'],
  'phone.number-pool.ac2': ['wallet.topups.create', 'number-pools.show', 'calls.list'],
  'phone.number-pool.ac5': ['wallet.topups.create'],
  'phone.number-pool.ac3': ['wallet.topups.create', 'channel-accounts.list'],
};

export const pending: BindingFile['pending'] = {};

async function pool(h: Harness, expect: Expect, size: number) {
  await fund(h, expect);
  for (let i = 0; i < size; i++) spareNumber(h, ['voice']);
  return done(expect, rest(h, ADMIN), P.PoolCreate, { name: 'Ads', size, areaCode: '202', ring: { kind: 'user', userId: userId(h, USER) } }, `creating a pool of ${size}`);
}

async function shown(h: Harness, expect: Expect, poolId: string, visitor: string, source: string, page: string) {
  return expect.done<{ numberId: string; number: string; uncertain: boolean }>(
    await call(h.anonymous('Harbor Digital', null).driver('rest'), P.PoolShow, { poolId, visitor, source, page }),
    `the pool's script showing ${visitor} a number`,
  );
}

async function callsIn(h: Harness, expect: Expect, from: string, number: string) {
  const rung = await fake(h, 'voice').ring({ from, to: number });
  expect.ok(rung.status >= 200 && rung.status < 300, `the API took the call to ${number} (status ${rung.status})`);
  const found = await poll(async () => {
    const out = await done(expect, rest(h, ADMIN), P.CallList, { direction: 'inbound', limit: 50 }, 'listing calls');
    return out.calls.find((c) => c.from === from && c.to === number) ?? null;
  }, 'the call in Acme', 20_000);
  return { carrierId: rung.externalId, call: found };
}

export default {
  'phone.number-pool.ac1': async ({ h, expect }) => {
    const p = await pool(h, expect, 4);
    const page = 'https://acme.example/pricing';
    const seen = await shown(h, expect, p.id, `visitor-${Date.now()}-ads`, 'ads', page);
    expect.ok(p.numberIds.includes(seen.numberId), 'the visitor sees one of the pool numbers');
    expect.equal(seen.uncertain, false, 'a number nobody else holds');
    const { carrierId, call: c } = await callsIn(h, expect, ident(h, '+12025550181'), seen.number);
    expect.equal(rang(h, carrierId), [userId(h, USER)], "Sam's softphone rings");
    expect.ok(c.contactId !== null, 'the call is on a new Contact');
    expect.equal(c.source, { poolId: p.id, source: 'ads', page, uncertain: false }, "the new Contact's call shows the source ads and the page");
  },
  'phone.number-pool.ac2': async ({ h, expect }) => {
    const p = await pool(h, expect, 4);
    const first: string[] = [];
    for (let i = 0; i < 4; i++) first.push((await shown(h, expect, p.id, `visitor-${Date.now()}-${i}`, `source-${i}`, `https://acme.example/${i}`)).numberId);
    expect.equal(new Set(first).size, 4, 'four visitors are shown the four numbers');
    const fifth = await shown(h, expect, p.id, `visitor-${Date.now()}-5th`, 'search', 'https://acme.example/5');
    expect.equal(fifth.numberId, first[0], 'the fifth visitor gets the least recently used number');
    expect.equal(fifth.uncertain, true, 'shown again, so uncertain');
    const { call: c } = await callsIn(h, expect, ident(h, '+12025550182'), fifth.number);
    expect.equal(c.source?.uncertain, true, "the call's source is marked uncertain");
  },
  'phone.number-pool.ac4': async ({ h, expect }) => {
    forbidden(expect, await call(rest(h, USER), P.PoolCreate, { name: 'Ads', size: 4, areaCode: '202', ring: { kind: 'user', userId: userId(h, USER) } }), 'a User creates a pool');
  },
  'phone.number-pool.ac3': async ({ h, expect }) => {
    await fund(h, expect);
    for (let i = 0; i < 10; i++) spareNumber(h, ['voice']);
    const numbers = async () => (await done(expect, rest(h, ADMIN), V.ChannelAccountList, { includeDisconnected: true }, "listing Acme's Channel accounts")).channelAccounts.length;
    const before = await numbers();
    await withEmptyWallet(h, async () => {
      const outcome = await call(rest(h, ADMIN), P.PoolCreate, { name: 'Ads', size: 10, areaCode: '202', ring: { kind: 'user', userId: userId(h, USER) } });
      mentions(expect, refused(expect, outcome, 'quota_exceeded', "creating a pool of 10 Acme's Wallet cannot cover"), ['wallet'], 'the error says the Wallet is short');
    });
    expect.equal(await numbers(), before, 'nothing is bought');
  },
  'phone.number-pool.ac5': async ({ h, expect }) => {
    await fund(h, expect);
    spareNumber(h, ['voice']);
    spareNumber(h, ['voice']);
    const pool = await done(expect, rest(h, ADMIN), P.PoolCreate, { name: 'Ads', size: 2, areaCode: '202', ring: { kind: 'user', userId: userId(h, USER) } }, 'creating a pool of 2');
    expect.equal(pool.numberIds.length, 2, 'the pool holds 2 numbers');
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), P.PoolGet, { id: pool.id }), 'not_found', "the Admin of Birch reads Acme's pool by id");
  },
} satisfies Bindings;
