// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { fresh } from './attack-phone.ts';
import { ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
const MINUTE = 60_000;
const ADDRESS = { lines: ['1 Main Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' };

async function opened(h: Harness): Promise<{ key: { id?: string; secretId?: string } | null; sealed: number }> {
  ok(await rest(h, 'Owner of Harbor', null).call('wallet.topups.create', { amount: { amountMicros: 100_000_000, currency: 'USD' } }, { operationId: randomUUID() }), "topping up Harbor's Wallet");
  const number = fresh();
  h.fakes.carrier.offer([{ number, country: 'US', type: 'local', abilities: ['sms', 'voice'] }]);
  ok(await rest(h, ADMIN).call('phone-numbers.buy', { number, name: `Line ${number}`, emergencyAddress: ADDRESS }), 'buying a number');
  const account = await h.pools.admin.query<{ key: { id?: string; secretId?: string } | null }>(
    "SELECT data->'softphoneKey' AS key FROM phone.objects WHERE kind = 'carrier-account' AND sub_account_id = $1 AND deleted_at IS NULL LIMIT 1",
    [h.world.subAccount('Acme').id],
  );
  const sealed = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM secrets.secrets WHERE purpose = 'phone.softphone-key'");
  return { key: account.rows[0]?.key ?? null, sealed: sealed.rows[0]?.n ?? 0 };
}
const token = (h: Harness): Promise<Outcome> => rest(h, ADMIN).call('calls.softphone-token', {});
const where = (o: Outcome): string => (o.ok ? String((o.data as { token: string | null }).token ?? 'no token').split(':').pop() ?? '' : `${o.error.code}: ${o.error.message}`);

describe('through the relay', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await boot({ relay: { phone: true, softphone: true } });
  }, 10 * MINUTE);
  afterAll(async () => {
    await h?.close();
  });

  it("the install keeps the softphone key's id alone, seals no secret for it, and its token is signed at the relay for that id", async () => {
    const kept = await opened(h);
    const answered = await token(h);
    expect(kept.key?.id ?? '').toMatch(/^SK/);
    expect({ key: Object.keys(kept.key ?? {}), sealed: kept.sealed, available: answered.ok ? (answered.data as { available: boolean }).available : said(answered), signed: where(answered) }).toEqual({
      key: ['id'],
      sealed: 0,
      available: true,
      signed: 'signed-at-the-relay',
    });
  }, 5 * MINUTE);
});

describe('directly', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await boot({ relay: { softphone: true } });
  }, 10 * MINUTE);
  afterAll(async () => {
    await h?.close();
  });

  it("the install seals the key's secret and signs its token itself, as before", async () => {
    const kept = await opened(h);
    const answered = await token(h);
    expect({ id: typeof kept.key?.id, secretId: typeof kept.key?.secretId, sealed: kept.sealed, signed: where(answered) }).toEqual({ id: 'string', secretId: 'string', sealed: 1, signed: 'signed-by-the-install' });
  }, 5 * MINUTE);
});

function said(o: Outcome): string {
  return o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`;
}
