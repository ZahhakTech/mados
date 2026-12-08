// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { BRAND, type Shop, buy, newAddress, ok, product, rowsOf, send, settings, shop } from './attack-payments-product-reviews.ts';

const TAG = randomUUID().slice(0, 6);
let made = 0;
const mail = (who: string) => `${who}.${TAG}.${++made}@baysidedental.example`;

let h: Harness;
let s: Shop;
beforeAll(async () => {
  h = await boot();
  s = shop(h);
  await settings(s, { on: true, publish: 'manual', openReviews: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-payments-product-reviews-limits.${++tests}`;
});

function said(outcome: Outcome): { code: string; message?: string; wait?: number } {
  if (outcome.ok) return { code: 'ok' };
  const error = outcome.error as { code: string; message: string; retryAfterSeconds?: number };
  return { code: error.code, message: error.message, ...(error.retryAfterSeconds === undefined ? {} : { wait: error.retryAfterSeconds }) };
}

const pageSend = (productId: string, address?: string, extra: Record<string, unknown> = {}) =>
  send(s, { productId, rating: 4, title: 'Good', name: 'Pat Page', email: mail('pat'), ...extra }, address);

describe('one address', () => {
  it("every send from an address counts, from an order's link or a product's page: the eleventh in 15 minutes is refused, another address goes on, and the address goes again once its pause is over", async () => {
    const mixer = await product(s, 'Stand mixer');
    const bowl = await product(s, 'Mixing bowl');
    const order = await buy(s, [mixer, bowl], { email: mail('ivy'), firstName: 'Ivy', lastName: 'Shaw' });
    const here = newAddress();
    const outcomes: string[] = [];
    for (let i = 0; i < 8; i++) outcomes.push(said(await pageSend(mixer.id, here)).code);
    outcomes.push(said(await send(s, { link: order.link, productId: mixer.id, rating: 5, title: 'Mine', name: 'Ivy Shaw' }, here)).code);
    outcomes.push(said(await send(s, { link: order.link, productId: bowl.id, rating: 5, title: 'Mine too', name: 'Ivy Shaw' }, here)).code);
    expect(outcomes, 'ten sends from one address go').toEqual(Array.from({ length: 10 }, () => 'ok'));
    const page = said(await pageSend(mixer.id, here));
    const link = said(await send(s, { link: order.link, productId: mixer.id, rating: 4, title: 'Mine, changed', name: 'Ivy Shaw' }, here));
    expect({ page, link }, 'the eleventh is refused, through the link too, for about 15 minutes').toEqual({
      page: { code: 'quota_exceeded', message: 'Too many reviews came from here at once; try again in a few minutes.', wait: expect.any(Number) as unknown },
      link: { code: 'quota_exceeded', message: 'Too many reviews came from here at once; try again in a few minutes.', wait: expect.any(Number) as unknown },
    });
    expect((page.wait ?? 0) > 14 * 60 && (page.wait ?? 0) <= 15 * 60, `the wait (${String(page.wait)} s) is the 15-minute pause`).toBe(true);
    expect(said(await pageSend(mixer.id, newAddress())).code, 'another address goes on').toBe('ok');
    await h.clock.advance(15 * 60_000 + 1_000);
    expect(said(await send(s, { link: order.link, productId: mixer.id, rating: 4, title: 'Mine, changed', name: 'Ivy Shaw' }, here)).code, 'its pause over, the address goes again').toBe('ok');
  });
});

describe('calls naming no address', () => {
  it('share one stricter bucket: five go in 15 minutes from any such callers together, the sixth is refused, and a visitor with an address goes on', async () => {
    const whisk = await product(s, 'Balloon whisk');
    const nobody = () => h.anonymous(BRAND, 'Acme').driver('rest');
    const callers = [nobody(), nobody(), nobody()];
    const outcomes: string[] = [];
    for (let i = 0; i < 5; i++) outcomes.push(said(await (callers[i % 3] ?? nobody()).call('payments.product-reviews.submit', { productId: whisk.id, rating: 3, name: 'No One', email: mail('noone') })).code);
    expect(outcomes, 'five calls without an address go').toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
    const sixth = said(await nobody().call('payments.product-reviews.submit', { productId: whisk.id, rating: 3, name: 'No One', email: mail('noone') }));
    expect(sixth, 'the sixth, from a caller of its own, is refused in the shared bucket').toEqual({ code: 'quota_exceeded', message: 'Too many reviews came in at once; try again in a few minutes.', wait: expect.any(Number) as unknown });
    expect(said(await pageSend(whisk.id)).code, 'a visitor with an address is in no such bucket').toBe('ok');
    await h.clock.advance(15 * 60_000 + 1_000);
    expect(said(await nobody().call('payments.product-reviews.submit', { productId: whisk.id, rating: 3, name: 'No One', email: mail('noone') })).code, 'after the pause one goes again').toBe('ok');
  });
});

describe("a product's page", () => {
  it("three addresses at their own limit never close a product's form: a fourth address still reviews it", async () => {
    const sieve = await product(s, 'Fine sieve');
    for (const n of [1, 2, 3]) {
      const here = newAddress();
      const outcomes: string[] = [];
      for (let i = 0; i < 11; i++) outcomes.push(said(await pageSend(sieve.id, here)).code);
      expect(outcomes, `address ${n}: ten go, the eleventh is refused`).toEqual([...Array.from({ length: 10 }, () => 'ok'), 'quota_exceeded']);
    }
    expect((await rowsOf(s, sieve.id)).length).toBe(30);
    const fourth = said(await pageSend(sieve.id, newAddress()));
    expect(fourth, 'a fourth address reviews the product').toEqual({ code: 'ok' });
  });

  it('past 50 new reviews each next waits 30 seconds more, at most 3 minutes; a bot is never counted; after 3 quiet minutes the count starts again', async () => {
    const tin = await product(s, 'Cake tin');
    const outcomes: string[] = [];
    for (let i = 0; i < 50; i++) outcomes.push(said(await pageSend(tin.id)).code);
    expect(outcomes.filter((o) => o !== 'ok'), 'fifty new reviews go, each from an address of its own').toEqual([]);
    const fiftyFirst = said(await pageSend(tin.id));
    expect(fiftyFirst, 'the next waits 30 seconds').toEqual({ code: 'quota_exceeded', message: 'This product took many reviews in a short time; try again in a few minutes.', wait: expect.any(Number) as unknown });
    expect((fiftyFirst.wait ?? 0) <= 30 && (fiftyFirst.wait ?? 0) >= 28, `wait ${String(fiftyFirst.wait)} s`).toBe(true);

    const bot = await pageSend(tin.id, newAddress(), { website: 'https://spam.example.com' });
    expect({ ok: bot.ok, status: bot.ok ? (bot.data as { status: string }).status : null }, "a bot's send while the product waits").toEqual({ ok: true, status: 'pending' });

    const waits: number[] = [];
    let wait = fiftyFirst.wait ?? 30;
    for (let k = 0; k < 5; k++) {
      await h.clock.advance(wait * 1_000 + 1_000);
      expect(said(await pageSend(tin.id)).code, `after waiting ${wait} s one goes`).toBe('ok');
      const next = said(await pageSend(tin.id));
      expect(next.code, 'the one right after waits').toBe('quota_exceeded');
      wait = next.wait ?? 0;
      waits.push(Math.round(wait / 30) * 30);
    }
    expect(waits, 'each wait 30 seconds longer, up to 3 minutes').toEqual([60, 90, 120, 150, 180]);
    expect((await rowsOf(s, tin.id)).length, 'the bot left nothing: fifty and five').toBe(55);

    await h.clock.advance(wait * 1_000 + 1_000);
    const fresh = [said(await pageSend(tin.id)).code, said(await pageSend(tin.id)).code, said(await pageSend(tin.id)).code];
    expect(fresh, 'after the quiet spell new reviews go one after another').toEqual(['ok', 'ok', 'ok']);
  });

  it('three quiet minutes in the middle of a slowdown start the count again', async () => {
    const tray = await product(s, 'Muffin tray');
    for (let i = 0; i < 51; i++) await pageSend(tray.id);
    const waiting = said(await pageSend(tray.id));
    expect(waiting.code, 'past fifty, it waits').toBe('quota_exceeded');
    await h.clock.advance((waiting.wait ?? 0) * 1_000 + 1_000);
    expect(said(await pageSend(tray.id)).code).toBe('ok');
    expect(said(await pageSend(tray.id)).code, 'its wait served, the slowdown goes on').toBe('quota_exceeded');
    await h.clock.advance(3 * 60_000 + 1_000);
    expect([said(await pageSend(tray.id)).code, said(await pageSend(tray.id)).code], 'three quiet minutes: two at once go').toEqual(['ok', 'ok']);
  });
});

describe("a buyer's own review", () => {
  it("an order-link send never counts against the product's page", async () => {
    const jar = await product(s, 'Storage jar');
    const outcomes: string[] = [];
    for (let i = 0; i < 50; i++) outcomes.push(said(await pageSend(jar.id)).code);
    expect(outcomes.filter((o) => o !== 'ok')).toEqual([]);
    expect(said(await pageSend(jar.id)).code, 'the page waits now').toBe('quota_exceeded');
    const buyer = await buy(s, [jar], { email: mail('jules'), firstName: 'Jules', lastName: 'Marsh' });
    const own = await send(s, { link: buyer.link, productId: jar.id, rating: 5, title: 'Airtight', name: 'Jules Marsh' });
    expect(said(own), "the buyer's own review through their link goes").toEqual({ code: 'ok' });
    expect(ok<{ verified: boolean }>(own, 'the buyer').verified).toBe(true);
  });
});
