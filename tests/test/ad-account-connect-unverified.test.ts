// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { rest } from './attack-account.ts';

let h: Harness;

beforeAll(async () => {
  h = await boot({});
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const ADMIN = 'Acme Admin';

type Connected = { adAccount: { id: string; status: string; makesAds: string } | null };

async function connectWith(rights: readonly string[], refs?: readonly string[]) {
  const { code, refs: made } = h.fakes.marketing.ads.code({ ...(refs ? { refs: [...refs] } : { accounts: 1 }), rights: [...rights] });
  return { outcome: await rest(h, ADMIN, 'Acme').call('ad-accounts.connect', { network: 'fake-ads', code }), refs: made };
}

const shown = (outcome: Awaited<ReturnType<typeof connectWith>>['outcome']) =>
  outcome.ok ? { ok: true, status: (outcome.data as Connected).adAccount?.status, makesAds: (outcome.data as Connected).adAccount?.makesAds } : { ok: false, code: outcome.error.code, names: /manage ads/.test(outcome.error.message) };

it('connects a sign-in with the right to make ads as before', async () => {
  expect(shown((await connectWith(['ads', 'ads-read'])).outcome)).toEqual({ ok: true, status: 'connected', makesAds: 'yes' });
});

it('connects a sign-in that may only read ads to read them', async () => {
  expect(shown((await connectWith(['ads-read'])).outcome)).toEqual({ ok: true, status: 'connected', makesAds: 'no' });
});

it('connects a sign-in whose right to make ads is unverified, says so on the ad account, and says yes once a sign-in shows the right', async () => {
  const first = await connectWith(['ads-read', 'ads-unverified']);
  expect(shown(first.outcome)).toEqual({ ok: true, status: 'connected', makesAds: 'unverified' });
  const again = await connectWith(['ads', 'ads-read'], first.refs);
  expect(shown(again.outcome)).toEqual({ ok: true, status: 'connected', makesAds: 'yes' });
});
