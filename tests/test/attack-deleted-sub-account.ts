// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Driver, Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-records.ts';

export { OWNER, ok, rest };

export const CEDAR = 'Cedar';
export const CEDAR_ADMIN = 'Cedar Admin';
export const CEDAR_USER = 'Cedar User';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const usd = (units: number) => ({ amountMicros: units * 1_000_000, currency: 'USD' });
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const account = (h: Harness): Driver => rest(h, OWNER, null);
export const cedarId = (h: Harness): string => h.world.subAccount(CEDAR).id;

export async function inTrash(h: Harness): Promise<boolean> {
  const { rows } = await h.pools.admin.query<{ gone: boolean }>('SELECT deleted_at IS NOT NULL AS gone FROM sub_accounts WHERE id = $1', [cedarId(h)]);
  return rows[0]?.gone === true;
}

export async function trash(h: Harness): Promise<void> {
  ok(await account(h).call('clients.delete', { id: cedarId(h), confirmName: CEDAR }), "moving Cedar to the Account's trash");
}

export async function bringBack(h: Harness): Promise<void> {
  ok(await account(h).call('clients.restore', { id: cedarId(h) }), 'restoring Cedar');
  ok(await account(h).call('clients.resume', { id: cedarId(h) }), 'resuming Cedar');
}

export async function whileInTrash<T>(h: Harness, work: () => Promise<T>): Promise<T> {
  await trash(h);
  try {
    return await work();
  } finally {
    await bringBack(h);
  }
}

export async function until<T>(check: () => Promise<T | null> | T | null, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

export async function statusOf(h: Harness, url: string): Promise<number> {
  const response = await h.fetch(url, { method: 'GET', headers: {} });
  await response.arrayBuffer();
  return response.status;
}

export async function connect(d: Driver, provider: string, kind: 'calendar' | 'video', approve: (url: string, state: string) => Promise<{ code: string; state: string }>): Promise<string> {
  const asked = ok<{ url: string; state: string }>(await d.call('calendars.connections.approval', { provider, kind }), `opening ${provider}'s approval screen`);
  const { code, state } = await approve(asked.url, asked.state);
  return ok<{ id: string }>(await d.call('calendars.connections.connect', { provider, kind, code, state }), `connecting ${provider}`).id;
}

export const approvedAtOnce = (url: string, state: string) => Promise.resolve({ code: new URL(url).searchParams.get('code') ?? '', state });

export async function connectionRow(h: Harness, id: string): Promise<{ status: string; busy: string[] }> {
  const { rows } = await h.pools.admin.query<{ status: string; busy: { id: string }[] | null }>(`SELECT data->>'status' AS status, data->'busy' AS busy FROM calendar_objects WHERE id = $1`, [id]);
  const row = rows[0];
  if (!row) throw new Error(`no calendar connection ${id}`);
  return { status: row.status, busy: (row.busy ?? []).map((e) => e.id).sort() };
}

export async function autoRuns(h: Harness): Promise<{ key: string; state: string }[]> {
  const { rows } = await h.pools.admin.query<{ key: string; state: string }>(`SELECT op_key AS key, state FROM wallet.topup WHERE sub_account_id = $1 AND op_key LIKE 'auto:%' ORDER BY created_at, op_key`, [cedarId(h)]);
  return rows;
}

export async function subWallet(h: Harness): Promise<number> {
  const { rows } = await h.pools.admin.query<{ held: string }>(`SELECT (available + reserved)::text AS held FROM wallet.balance_row WHERE kind = 'sub_wallet' AND sub_account_id = $1`, [cedarId(h)]);
  return Number(rows[0]?.held ?? '0');
}
