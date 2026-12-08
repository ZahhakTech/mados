// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fileURLToPath } from 'node:url';
import { newId, type Principal, type TenantContext } from '@mados/shared';
import pg from 'pg';
import { databaseUrls } from '../src/urls.ts';

export const urls = databaseUrls(process.env, fileURLToPath(new URL('..', import.meta.url)));

export function migratorPool(): pg.Pool {
  return new pg.Pool({ connectionString: urls.migrator, max: 2 });
}

export function appPool(max = 2): pg.Pool {
  return new pg.Pool({ connectionString: urls.app, max });
}

export interface World {
  harbor: string;
  juniper: string;
  harborDigital: string;
  juniperBrand: string;
  acme: string;
  birch: string;
  cedar: string;
  juniperSub: string;
  ownerOfHarbor: string;
  sam: string;
  lee: string;
  nia: string;
  departed: string;
  ownerOfJuniper: string;
  contactIn: Record<string, string>;
}

export async function makeWorld(db: pg.Pool): Promise<World> {
  const w: World = {
    harbor: newId(),
    juniper: newId(),
    harborDigital: newId(),
    juniperBrand: newId(),
    acme: newId(),
    birch: newId(),
    cedar: newId(),
    juniperSub: newId(),
    ownerOfHarbor: newId(),
    sam: newId(),
    lee: newId(),
    nia: newId(),
    departed: newId(),
    ownerOfJuniper: newId(),
    contactIn: {},
  };
  const q = (text: string, values: unknown[]) => db.query(text, values);
  await q(`INSERT INTO accounts (id, name, kind) VALUES ($1, 'Harbor', 'agency'), ($2, 'Juniper', 'single-business')`, [
    w.harbor,
    w.juniper,
  ]);
  await q(`INSERT INTO brands (account_id, id, name, is_default) VALUES ($1, $2, 'Harbor Digital', true), ($3, $4, 'Juniper', true)`, [
    w.harbor,
    w.harborDigital,
    w.juniper,
    w.juniperBrand,
  ]);
  await q(
    `INSERT INTO sub_accounts (id, account_id, brand_id, name) VALUES
       ($1, $5, $6, 'Acme'), ($2, $5, $6, 'Birch'), ($3, $5, $6, 'Cedar'), ($4, $7, $8, 'Juniper')`,
    [w.acme, w.birch, w.cedar, w.juniperSub, w.harbor, w.harborDigital, w.juniper, w.juniperBrand],
  );
  await q(
    `INSERT INTO users (account_id, id, email, name, reach, deactivated_at) VALUES
       ($1, $2, 'owner@harbor.example', 'Owner of Harbor', 'all', NULL),
       ($1, $3, 'sam@harbor.example', 'Sam', 'chosen', NULL),
       ($1, $4, 'lee@harbor.example', 'Lee', 'chosen', NULL),
       ($1, $5, 'nia@harbor.example', 'Nia', 'none', NULL),
       ($1, $6, 'gone@harbor.example', 'Gone', 'all', now()),
       ($7, $8, 'owner@harbor.example', 'Owner of Juniper', 'all', NULL)`,
    [w.harbor, w.ownerOfHarbor, w.sam, w.lee, w.nia, w.departed, w.juniper, w.ownerOfJuniper],
  );
  await q(
    `INSERT INTO user_reach (sub_account_id, account_id, user_id) VALUES ($1, $4, $5), ($2, $4, $6), ($3, $4, $6)`,
    [w.acme, w.birch, w.cedar, w.harbor, w.sam, w.lee],
  );
  for (const [sub, account] of [
    [w.acme, w.harbor],
    [w.birch, w.harbor],
    [w.cedar, w.harbor],
    [w.juniperSub, w.juniper],
  ] as const) {
    const id = newId();
    w.contactIn[sub] = id;
    await q(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, 'contact', $3)`, [sub, account, id]);
  }
  return w;
}

export function asUser(accountId: string, subAccountId: string | null, userId: string): TenantContext {
  return { accountId, subAccountId, principal: { kind: 'user', id: userId }, permissionVersion: 1 };
}

export function as(accountId: string, subAccountId: string | null, principal: Principal): TenantContext {
  return { accountId, subAccountId, principal, permissionVersion: 1 };
}

export function contact(w: World, sub: string): string {
  const id = w.contactIn[sub];
  if (!id) throw new Error(`no contact in ${sub}`);
  return id;
}

export async function sqlState(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) {
      const code = (e as { code?: unknown }).code;
      if (typeof code === 'string') return code;
    }
    throw err;
  }
  throw new Error('expected the statement to fail, but it succeeded');
}
