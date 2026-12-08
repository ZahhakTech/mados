// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { neutralPortalHost } from '@mados/shared';
import type pg from 'pg';

export interface AccountInfo {
  id: string;
  name: string;
  kind: 'agency' | 'single-business';
}

export interface BrandInfo {
  id: string;
  name: string;
  accountId: string;
  isDefault: boolean;
  host: string;
  clients: { web: string; cli: string };
  audience: string;
  portalHost: string | null;
}

export interface SubAccountInfo {
  id: string;
  name: string;
  accountId: string;
  brandId: string;
}

export interface UserInfo {
  id: string;
  name: string;
  accountId: string;
  email: string;
  reach: 'all' | 'chosen' | 'none';
  subject: string;
  reaches: string[];
}

export interface World {
  install: BrandInfo | null;
  accounts: AccountInfo[];
  brands: BrandInfo[];
  subAccounts: SubAccountInfo[];
  users: UserInfo[];
  account(name: string): AccountInfo;
  brand(name: string): BrandInfo;
  subAccount(name: string): SubAccountInfo;
  user(name: string): UserInfo;
  brandFor(user: UserInfo, subAccount: SubAccountInfo | null): BrandInfo;
}

function pick<T extends { name: string }>(list: readonly T[], name: string, what: string): T {
  const found = list.find((item) => item.name === name);
  if (!found) throw new Error(`No ${what} named "${name}" in the seed. Known: ${list.map((item) => item.name).join(', ')}`);
  return found;
}

const BRANDS_SQL = `SELECT * FROM (
       SELECT DISTINCT ON (b.id) b.id, b.name, b.account_id, b.is_default, h.host,
              w.client_id AS web, c.client_id AS cli, w.audience, s.neutral_host
       FROM brands b
       LEFT JOIN brand_settings s ON s.account_id = b.account_id AND s.brand_id = b.id AND s.deleted_at IS NULL
       JOIN identity.hosts h ON h.account_id = b.account_id AND h.brand_id = b.id AND h.kind = 'app' AND h.removed_at IS NULL
       JOIN identity.clients w ON w.account_id = b.account_id AND w.brand_id = b.id AND w.host = h.host AND w.surface = 'web'
       JOIN identity.clients c ON c.account_id = b.account_id AND c.brand_id = b.id AND c.host = h.host AND c.surface = 'cli'
       LEFT JOIN brand_domains d ON d.account_id = b.account_id AND d.brand_id = b.id AND d.host = h.host AND d.purpose = 'app' AND d.status = 'verified' AND d.removed_at IS NULL
       ORDER BY b.id, d.host IS NULL, h.created_at, h.host) b`;

type BrandRow = { id: string; name: string; account_id: string; is_default: boolean; host: string; web: string; cli: string; audience: string; neutral_host: string | null };

const brandOfRow = (row: BrandRow): BrandInfo => ({
  id: row.id,
  name: row.name,
  accountId: row.account_id,
  isDefault: row.is_default,
  host: row.host,
  clients: { web: row.web, cli: row.cli },
  audience: row.audience,
  portalHost: row.neutral_host === null ? null : neutralPortalHost(row.neutral_host),
});

export async function currentBrandOf(migrator: pg.Pool, subAccountId: string): Promise<BrandInfo | null> {
  const { rows } = await migrator.query<BrandRow>(`${BRANDS_SQL} WHERE b.id = (SELECT brand_id FROM sub_accounts WHERE id = $1) LIMIT 1`, [subAccountId]);
  return rows[0] ? brandOfRow(rows[0]) : null;
}

export async function defaultBrandOf(migrator: pg.Pool, accountId: string): Promise<BrandInfo | null> {
  const { rows } = await migrator.query<BrandRow>(`${BRANDS_SQL} WHERE b.account_id = $1 AND b.is_default ORDER BY b.host LIMIT 1`, [accountId]);
  return rows[0] ? brandOfRow(rows[0]) : null;
}

export async function readWorld(migrator: pg.Pool): Promise<World> {
  const accounts = (await migrator.query<AccountInfo>("SELECT id, name, kind FROM accounts WHERE kind <> 'install' ORDER BY name")).rows;
  const everyBrand = (
    await migrator.query<BrandRow>(
      `${BRANDS_SQL}
       ORDER BY b.name`,
    )
  ).rows.map(brandOfRow);
  const install = (await migrator.query<{ id: string }>("SELECT id FROM accounts WHERE kind = 'install'")).rows[0]?.id ?? null;
  const brands = everyBrand.filter((b) => b.accountId !== install);
  const subAccounts = (
    await migrator.query<{ id: string; name: string; account_id: string; brand_id: string }>(
      'SELECT id, name, account_id, brand_id FROM sub_accounts ORDER BY name',
    )
  ).rows.map((row): SubAccountInfo => ({ id: row.id, name: row.name, accountId: row.account_id, brandId: row.brand_id }));
  const users = (
    await migrator.query<{ id: string; name: string; account_id: string; email: string; reach: UserInfo['reach']; subject: string; reaches: string[] }>(
      `SELECT u.id, u.name, u.account_id, u.email, u.reach, s.subject,
              COALESCE((SELECT array_agg(sa.name ORDER BY sa.name) FROM sub_accounts sa
                        WHERE sa.account_id = u.account_id
                          AND (u.reach = 'all' OR EXISTS (SELECT 1 FROM user_reach r
                               WHERE r.account_id = u.account_id AND r.user_id = u.id AND r.sub_account_id = sa.id))),
                       '{}') AS reaches
       FROM users u JOIN identity.subjects s ON s.account_id = u.account_id AND s.user_id = u.id
       WHERE u.deactivated_at IS NULL AND u.account_id IN (SELECT id FROM accounts WHERE kind <> 'install')
       ORDER BY u.name`,
    )
  ).rows.map(
    (row): UserInfo => ({
      id: row.id,
      name: row.name,
      accountId: row.account_id,
      email: row.email,
      reach: row.reach,
      subject: row.subject,
      reaches: row.reaches,
    }),
  );

  const world: World = {
    install: everyBrand.find((b) => b.accountId === install && b.isDefault) ?? null,
    accounts,
    brands,
    subAccounts,
    users,
    account: (name) => pick(accounts, name, 'Account'),
    brand: (name) => pick(brands, name, 'Brand'),
    subAccount: (name) => pick(subAccounts, name, 'Sub-account'),
    user: (name) => pick(users, name, 'User'),
    brandFor(user, subAccount) {
      const brand = subAccount
        ? brands.find((b) => b.id === subAccount.brandId)
        : brands.find((b) => b.accountId === user.accountId && b.isDefault);
      if (!brand) throw new Error(`No Brand with an app host for ${user.name}`);
      return brand;
    },
  };
  return world;
}
