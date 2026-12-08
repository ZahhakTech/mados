// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { code, ok, rest } from './attack-payments.ts';
import { DAY, HOUR, bootLifecycle, person, saveCard, type Person } from './attack-payments-lifecycle.ts';

let h: Harness;
const owner = () => rest(h);
const LONG = 8 * 60_000;
const TITLE = "An erased Contact's saved card is still at the payment provider";

interface Queued {
  token: string | null;
  tries: number;
  providerToken: string;
  removed: boolean;
}

async function queued(cardId: string): Promise<Queued> {
  const row = (
    await h.pools.admin.query<{ detach_token: string | null; detach_tries: number; provider_token: string; removed_at: Date | null }>(
      'SELECT detach_token, detach_tries, provider_token, removed_at FROM payments.cards WHERE id = $1',
      [cardId],
    )
  ).rows[0];
  if (!row) throw new Error(`no card ${cardId}`);
  return { token: row.detach_token, tries: row.detach_tries, providerToken: row.provider_token, removed: row.removed_at !== null };
}

async function itemsAbout(cardId: string): Promise<{ raised: number; listed: number }> {
  const raised = await h.pools.admin.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM outbox_events WHERE event_type = 'payments.needs-attention' AND data->'attention'->>'key' = $1`,
    [`card-not-removed:${cardId}`],
  );
  const listed = ok<{ items: { title: string }[] }>(await owner().call('needs-attention.list', {}), 'listing Needs attention').items.filter((i) => i.title === TITLE).length;
  return { raised: raised.rows[0]?.n ?? 0, listed };
}

async function erasureCompleted(id: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const e = ok<{ completedAt: string | null }>(await owner().call('contacts.erasures.get', { id }), 'reading the erasure');
    if (e.completedAt !== null) return;
    await h.engine?.settle();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`the erasure of ${id} never completed`);
}

const silent = new Set<string>();

const seen = {
  silent: {
    erase: '',
    afterErase: null as Queued | null,
    firstAsk: null as Queued | null,
    firstItems: { raised: -1, listed: -1 },
    sixDays: null as Queued | null,
    sixDaysItems: { raised: -1, listed: -1 },
    givenUp: null as Queued | null,
    givenUpItems: { raised: -1, listed: -1 },
    later: { raised: -1, listed: -1 },
    removedAtProvider: -1,
    charged: -1,
  },
  answered: { erase: '', after: null as Queued | null, removedAtProvider: -1, items: { raised: -1, listed: -1 } },
};

beforeAll(async () => {
  h = await bootLifecycle();
  const detached = h.fakes.payments.detachedCards;
  const record = detached.push.bind(detached);
  Object.defineProperty(detached, 'push', {
    configurable: true,
    value: (...entries: { provider: string; providerAccountId: string; card: string }[]) => {
      if (entries.some((e) => silent.has(e.card))) throw new Error('The payment provider gave no answer in time.');
      return record(...entries);
    },
  });

  const rosalind: Person = await person(h, 'Rosalind', 'Achebe');
  const card = await saveCard(h, rosalind.id);
  const charges = h.fakes.payments.sent.length;
  const token = (await h.pools.admin.query<{ t: string }>('SELECT provider_token AS t FROM payments.cards WHERE id = $1', [card.id])).rows[0]?.t ?? '';
  silent.add(token);
  seen.silent.erase = code(await owner().call('contacts.erase', { id: rosalind.id }));
  await erasureCompleted(rosalind.id);
  seen.silent.afterErase = await queued(card.id);
  await h.clock.advance(5 * 60_000);
  seen.silent.firstAsk = await queued(card.id);
  seen.silent.firstItems = await itemsAbout(card.id);
  for (let d = 0; d < 6; d++) await h.clock.advance(DAY);
  seen.silent.sixDays = await queued(card.id);
  seen.silent.sixDaysItems = await itemsAbout(card.id);
  for (let d = 0; d < 2; d++) await h.clock.advance(DAY);
  await h.clock.advance(HOUR);
  seen.silent.givenUp = await queued(card.id);
  seen.silent.givenUpItems = await itemsAbout(card.id);
  await h.clock.advance(3 * DAY);
  seen.silent.later = await itemsAbout(card.id);
  seen.silent.removedAtProvider = detached.filter((d) => d.card === token).length;
  seen.silent.charged = h.fakes.payments.sent.slice(charges).filter((c) => c.customer === rosalind.id).length;

  silent.clear();
  const listedBefore = (await itemsAbout(card.id)).listed;
  const ignatius = await person(h, 'Ignatius', 'Farrow');
  const his = await saveCard(h, ignatius.id);
  const histoken = (await h.pools.admin.query<{ t: string }>('SELECT provider_token AS t FROM payments.cards WHERE id = $1', [his.id])).rows[0]?.t ?? '';
  seen.answered.erase = code(await owner().call('contacts.erase', { id: ignatius.id }));
  await erasureCompleted(ignatius.id);
  await h.clock.advance(5 * 60_000);
  seen.answered.after = await queued(his.id);
  seen.answered.removedAtProvider = detached.filter((d) => d.card === histoken).length;
  const after = await itemsAbout(his.id);
  seen.answered.items = { raised: after.raised, listed: after.listed - listedBefore };
}, LONG);

afterAll(async () => {
  await h?.close();
});

describe("an erased Contact's saved card the provider does not answer for", () => {
  it('the scene: the erasure answered ok and queued the card: removed, its provider token moved off it onto the queue', () => {
    const q = seen.silent.afterErase;
    expect({ erase: seen.silent.erase, removed: q?.removed, providerToken: q?.providerToken, queued: q?.token !== null && q?.token !== '' }).toEqual({ erase: 'ok', removed: true, providerToken: '', queued: true });
  });

  it('the first asks that get no answer are counted and the token kept for the next one, with no Needs attention item yet', () => {
    expect({ asked: (seen.silent.firstAsk?.tries ?? 0) >= 1, held: seen.silent.firstAsk?.token !== null, items: seen.silent.firstItems }).toEqual({ asked: true, held: true, items: { raised: 0, listed: 0 } });
  });

  it('it is asked again over the following days, still holding the token and raising nothing before 7 days', () => {
    const q = seen.silent.sixDays;
    expect({ askedAgain: (q?.tries ?? 0) > 1, held: q?.token !== null, items: seen.silent.sixDaysItems }).toEqual({ askedAgain: true, held: true, items: { raised: 0, listed: 0 } });
  });

  it('past 7 days it is given up: the token is cleared and kept nowhere, and one Needs attention item says to remove the card in the Payment account', () => {
    const q = seen.silent.givenUp;
    expect({ token: q?.token ?? null, providerToken: q?.providerToken, items: seen.silent.givenUpItems }).toEqual({ token: null, providerToken: '', items: { raised: 1, listed: 1 } });
  });

  it('nothing more is asked or raised after it was given up, nothing was charged to the card, and the provider never removed it', () => {
    expect({ later: seen.silent.later, charged: seen.silent.charged, removedAtProvider: seen.silent.removedAtProvider }).toEqual({ later: { raised: 1, listed: 1 }, charged: 0, removedAtProvider: 0 });
  });
});

describe("an erased Contact's saved card the provider removes", () => {
  it('the removal is asked once, answered, and the token cleared at once with no Needs attention item', () => {
    const q = seen.answered.after;
    expect({ erase: seen.answered.erase, token: q?.token ?? null, providerToken: q?.providerToken, removedAtProvider: seen.answered.removedAtProvider, items: seen.answered.items }).toEqual({
      erase: 'ok',
      token: null,
      providerToken: '',
      removedAtProvider: 1,
      items: { raised: 0, listed: 0 },
    });
  });
});

