// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterEach, describe, expect, it } from 'vitest';
import { NEUTRAL_HOST, SETUP_TOKEN, boot, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';

const MINUTE = 60_000;
const PASSWORD = 'correct horse battery staple 2026';
const STRANGER = { name: 'Not The Installer Digital', ownerEmail: 'stranger@elsewhere.example', password: PASSWORD };

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const stranger = (x: Harness): Driver =>
  restDriver({ registry: x.registry, client: x.client, fetch: (url, init) => x.fetch(url, { ...init, headers: { ...init.headers, 'x-forwarded-for': '203.0.113.66' } }), host: NEUTRAL_HOST, subAccountId: null, token: () => Promise.resolve(null) });

async function madeAccounts(x: Harness): Promise<{ id: string; name: string; hosts: string[] }[]> {
  const install = x.world.install?.accountId;
  if (install === undefined) throw new Error('the empty install holds no install Account');
  const { rows } = await x.pools.admin.query<{ id: string; name: string; hosts: string[] | null }>(
    `SELECT a.id::text, a.name, array_remove(array_agg(DISTINCT ih.host), NULL) AS hosts
       FROM accounts a LEFT JOIN identity.hosts ih ON ih.account_id = a.id AND ih.kind = 'app' AND ih.removed_at IS NULL
      WHERE a.id <> $1 GROUP BY a.id, a.name ORDER BY a.id`,
    [install],
  );
  return rows.map((r) => ({ id: r.id, name: r.name, hosts: r.hosts ?? [] }));
}

const said = (outcome: Outcome): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 400)}` : `${outcome.error.code}: ${outcome.error.message} ${JSON.stringify(outcome.error.fields ?? [])}`);

describe('accounts.first-run on a fresh install', () => {
  it('regression: on a fresh install a stranger with no setup token cannot create the first Agency through accounts.first-run', async () => {
    h = await boot({ empty: true });
    expect(await madeAccounts(h), 'the install holds no Account but its own').toEqual([]);
    const outcome = await stranger(h).call('accounts.first-run', STRANGER);
    const made = await madeAccounts(h);
    expect({ refused: !outcome.ok, made }, `a stranger's first run with no setup token: ${said(outcome)}`).toEqual({ refused: true, made: [] });
  }, 10 * MINUTE);

  it('regression: on a fresh install a stranger with a wrong setup token cannot create the first Agency through accounts.first-run', async () => {
    h = await boot({ empty: true });
    const outcome = await stranger(h).call('accounts.first-run', { ...STRANGER, setupToken: 'not-the-install-setup-token' });
    const made = await madeAccounts(h);
    const unknownField = !outcome.ok && outcome.error.code === 'invalid_input' && (outcome.error.fields ?? []).some((f) => f.path === 'setupToken' && /not a field it takes|unrecogni[sz]ed|unknown key/i.test(f.message));
    expect({ refused: !outcome.ok, unknownField, made }, `a stranger's first run with a wrong setup token: ${said(outcome)}`).toEqual({ refused: true, unknownField: false, made: [] });
  }, 10 * MINUTE);

  it("the installer with this install's setup token makes the first Agency, and the first run is then closed", async () => {
    h = await boot({ empty: true });
    const outcome = await stranger(h).call('accounts.first-run', { ...STRANGER, setupToken: SETUP_TOKEN });
    const made = await madeAccounts(h);
    const again = await stranger(h).call('accounts.first-run', { ...STRANGER, name: 'A Second Try', setupToken: SETUP_TOKEN });
    expect({ ok: outcome.ok, made: made.length, againRefused: !again.ok, stillOne: (await madeAccounts(h)).length }, said(outcome)).toEqual({ ok: true, made: 1, againRefused: true, stillOne: 1 });
  }, 10 * MINUTE);
});
