// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { bootPhone, buy, code, ok, rest } from './attack-phone.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootPhone();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const ADMIN = 'Acme Admin';
const HOLD_MS = 30 * 60_000;
let stock = 0;

interface Shown {
  numberId: string;
  number: string;
  uncertain: boolean;
}

async function pool(size: number, subAccount = 'Acme', who = ADMIN): Promise<{ id: string; numberIds: string[] }> {
  h.fakes.carrier.offer(Array.from({ length: size }, () => ({ number: `+1213556${String(1000 + ++stock).slice(-4)}`, country: 'US', type: 'local' as const, abilities: ['voice' as const] })));
  const ring = { kind: 'user', userId: h.world.user('Sam').id };
  return ok(await rest(h, who, subAccount).call('number-pools.create', { name: `Ads ${stock}`, size, areaCode: '213', ring }), `creating a pool of ${size} in ${subAccount}`);
}

function show(poolId: string, visitor: string, source = 'ads', page = 'https://acme.example/pricing'): Promise<Outcome> {
  return h.anonymous('Harbor Digital', null).driver('rest').call('number-pools.show', { poolId, visitor, source, page });
}
const shown = async (poolId: string, visitor: string, source?: string): Promise<Shown> => ok<Shown>(await show(poolId, visitor, source), `showing ${visitor} a number`);
const visitor = (name: string) => `${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

describe('number pools', () => {
  it("a visitor's held number is shown to no one else while a number is free, and the same visitor keeps it", async () => {
    const p = await pool(3);
    const ada = visitor('ada');
    const first = await shown(p.id, ada);
    const others = [await shown(p.id, visitor('bob')), await shown(p.id, visitor('cy'))];
    expect(others.map((o) => o.numberId), "the other visitors' numbers").not.toContain(first.numberId);
    expect(new Set(others.map((o) => o.numberId)).size, 'the other two visitors share no number').toBe(2);
    await h.clock.advance(HOLD_MS - 60_000);
    const again = await shown(p.id, ada);
    expect({ numberId: again.numberId, uncertain: again.uncertain }, 'Ada again within 30 minutes').toEqual({ numberId: first.numberId, uncertain: false });
  });

  it('visitors arriving at once are each shown a different number', async () => {
    const p = await pool(4);
    const at = await Promise.all(Array.from({ length: 4 }, (_, i) => show(p.id, visitor(`v${i}`))));
    const numbers = at.map((o) => (o.ok ? (o.data as Shown).numberId : `refused ${code(o)}`));
    expect(new Set(numbers).size, `four visitors at once were shown ${JSON.stringify(numbers)}`).toBe(4);
    expect(at.every((o) => o.ok && !(o.data as Shown).uncertain), 'none of them uncertain').toBe(true);
  });

  it('the hold ends after 30 minutes: the number is free again for another visitor, and certain', async () => {
    const p = await pool(1);
    const ada = await shown(p.id, visitor('ada'));
    const meanwhile = await shown(p.id, visitor('bob'));
    expect(meanwhile.uncertain, 'a second visitor within the hold is shown it as uncertain').toBe(true);
    await h.clock.advance(HOLD_MS + 60_000);
    const later = await shown(p.id, visitor('cy'));
    expect({ numberId: later.numberId, uncertain: later.uncertain }, 'a visitor after the hold ended').toEqual({ numberId: ada.numberId, uncertain: false });
  });

  it("a call to a shown number carries that visitor's source and page", async () => {
    const p = await pool(2);
    const seen = await shown(p.id, visitor('ada'), 'newsletter');
    const from = `+1202555${String(7000 + stock).slice(-4)}`;
    const rung = await h.fakes.voice.ring({ from, to: seen.number });
    expect(rung.status, 'the API took the call').toBeLessThan(300);
    let source: unknown = undefined;
    for (let i = 0; i < 40 && source === undefined; i++) {
      const calls = ok<{ calls: { from: string; to: string; source: unknown }[] }>(await rest(h, ADMIN).call('calls.list', { direction: 'inbound', limit: 50 }), 'listing calls').calls;
      source = calls.find((c) => c.from === from && c.to === seen.number)?.source;
      if (source === undefined) await new Promise((r) => setTimeout(r, 250));
    }
    expect(source, "the call's source").toEqual({ poolId: p.id, source: 'newsletter', page: 'https://acme.example/pricing', uncertain: false });
  });

  it("a pool is shown only for its own id: Birch's session naming Acme's pool, and an id of something else, answer as a missing pool", async () => {
    const p = await pool(1);
    await buy(h, 'Birch');
    const missing = await rest(h, 'Owner of Harbor', 'Birch').call('number-pools.show', { poolId: '01a1b72d-0000-7000-8000-000000000000', visitor: visitor('x') });
    expect(code(missing), 'a pool id no Sub-account has, from Birch').toBe('not_found');
    const fromBirch = await rest(h, 'Owner of Harbor', 'Birch').call('number-pools.show', { poolId: p.id, visitor: visitor('x') });
    expect(fromBirch.ok ? 'ok' : { code: fromBirch.error.code, message: fromBirch.error.message }, "Birch's session naming Acme's pool").toEqual(
      missing.ok ? 'ok' : { code: missing.error.code, message: missing.error.message },
    );
    const answer = (o: Outcome) => (o.ok ? 'ok' : { code: o.error.code, message: o.error.message });
    const random = answer(await show('01a1b72d-0000-7000-8000-000000000001', visitor('r')));
    expect(random, 'a random id as the pool token is refused').not.toBe('ok');
    expect(answer(await show(p.numberIds[0] ?? '', visitor('y'))), "a pool number's own id as the pool token").toEqual(random);
    const contact = ok<{ id: string }>(await rest(h, ADMIN).call('contacts.create', { firstName: 'Token' }), 'adding a Contact');
    expect(answer(await show(contact.id, visitor('z'))), "a Contact's id as the pool token").toEqual(random);
    const { rows } = await h.pools.admin.query<{ shown: unknown }>("SELECT data->'shown' AS shown FROM phone.objects WHERE id = $1", [p.id]);
    expect(rows[0]?.shown ?? {}, "Acme's pool shows no one after the refused calls").toEqual({});
  });
});
