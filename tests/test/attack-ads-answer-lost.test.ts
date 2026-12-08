// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({});
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SAM = 'Sam';
const ADMIN = 'Acme Admin';
const DAY = 86_400_000;
let n = 0;

interface AdOut {
  id: string;
  name: string;
  delivery: string;
}

async function adAccount(): Promise<{ id: string; ref: string }> {
  const { code, refs } = h.fakes.marketing.ads.code({ accounts: 1 });
  const out = ok<{ adAccount: { id: string } | null }>(await rest(h, ADMIN).call('ad-accounts.connect', { network: 'fake-ads', code }), 'connecting an ad account');
  const ref = refs[0];
  if (!out.adAccount || ref === undefined) throw new Error('the connect answered no ad account');
  return { id: out.adAccount.id, ref };
}

async function draft(adAccountId: string): Promise<AdOut> {
  const start = h.clock.now() + DAY;
  return ok<AdOut>(
    await rest(h, SAM).call('ads.create', {
      adAccountId,
      name: `Spring offer ${h.clock.now().toString(36)}${++n}`,
      objective: 'traffic',
      budget: { kind: 'daily', amountMicros: 20_000_000 },
      startsAt: new Date(start).toISOString(),
      endsAt: new Date(start + 7 * DAY).toISOString(),
      creatives: { feed: { headline: 'Spring offer', text: '20% off all week.' }, stories: { headline: 'Spring offer', text: '20% off, this week only.' } },
    }),
    'drafting an ad',
  );
}

const publish = (id: string, extra: Record<string, unknown> = {}): Promise<Outcome> => rest(h, SAM).call('ads.publish', { id, ...extra });

const atNetwork = (ref: string, id: string) => h.fakes.marketing.ads.ads(ref).filter((a) => a.key === id);

async function attentionNaming(words: string, ms = 20_000): Promise<string> {
  const until = Date.now() + ms;
  for (;;) {
    const text = JSON.stringify(ok(await rest(h, ADMIN).call('needs-attention.list', {}), 'reading Needs attention'));
    if (text.includes(words) || Date.now() > until) return text;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe("ads.publish when the network's answer is lost", () => {
  it('regression: a publish again while the network does not show the lost ad yet makes no second ad, and Needs attention asks a person to check', async () => {
    const account = await adAccount();
    const ad = await draft(account.id);
    h.fakes.marketing.ads.loseNext({ lagReads: 50 });
    const first = await publish(ad.id);
    expect(first.ok, 'the lost answer is no success').toBe(false);
    expect(atNetwork(account.ref, ad.id).length, 'the network made the ad all the same').toBe(1);
    const again = await publish(ad.id);
    expect(again.ok, `a publish again is refused while the ad may be there: ${JSON.stringify(again)}`).toBe(false);
    if (!again.ok) expect(again.error.message).toContain('notAtNetwork');
    expect(atNetwork(account.ref, ad.id).length, 'and the network still holds one ad of ours').toBe(1);
    const read = ok<AdOut>(await rest(h, SAM).call('ads.get', { id: ad.id }), 'reading the ad');
    expect(read.delivery).toBe('draft');
    const attention = await attentionNaming(ad.name);
    expect(attention, 'Needs attention asks a person to check the network for it').toContain(`holds the ad \\"${ad.name}\\"`);
  }, 120_000);

  it("regression: a publish again reads the network again a little later and takes the lost ad as made once it shows, making none", async () => {
    const account = await adAccount();
    const ad = await draft(account.id);
    h.fakes.marketing.ads.loseNext({ lagReads: 2 });
    expect((await publish(ad.id)).ok).toBe(false);
    const lost = atNetwork(account.ref, ad.id);
    expect(lost.length).toBe(1);
    const again = ok<AdOut>(await publish(ad.id), 'publishing again');
    expect(again.delivery, 'taken as made, as the network holds it').not.toBe('draft');
    expect(atNetwork(account.ref, ad.id).map((a) => a.ref), 'the one ad the lost publish made, and no other').toEqual(lost.map((a) => a.ref));
  }, 120_000);

  it('a person who checked the network says the ad is not there: the publish goes on and makes it once', async () => {
    const account = await adAccount();
    const ad = await draft(account.id);
    h.fakes.marketing.ads.loseNext({ made: false });
    expect((await publish(ad.id)).ok).toBe(false);
    expect((await publish(ad.id)).ok, 'not found, so not made again on its own').toBe(false);
    expect(atNetwork(account.ref, ad.id).length).toBe(0);
    const told = ok<AdOut>(await publish(ad.id, { notAtNetwork: true }), 'publishing, saying the network holds none');
    expect(told.delivery).not.toBe('draft');
    expect(atNetwork(account.ref, ad.id).length).toBe(1);
    ok(await publish(ad.id), 'publishing once more');
    expect(atNetwork(account.ref, ad.id).length).toBe(1);
  }, 120_000);
});
