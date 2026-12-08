// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { RecordUndoTarget } from '@mados/record-core';
import type { ClientBase } from 'pg';
import type { PostalAddress, SendingBusiness } from './schemas.ts';
import { appendCopies, entriesToCarry } from './ledger.ts';
import { one, rows, type Scope } from './scope.ts';

export const BUSINESS_KIND = 'sending-business';
export const USE_KIND = 'sending-business-use';

interface BusinessRow {
  id: string;
  home_sub_account_id: string;
  name: string;
  set_up: boolean;
  company_number: string | null;
  tax_id: string | null;
  country: string | null;
  postal_address: PostalAddress | null;
  version: string;
}

export interface BusinessState {
  name: string;
  setUp: boolean;
  companyNumber: string | null;
  taxId: string | null;
  country: string | null;
  postalAddress: PostalAddress | null;
}

export interface Business extends BusinessState {
  id: string;
  homeSubAccountId: string;
  version: number;
  stored: boolean;
}

const COLUMNS = 'id, home_sub_account_id, name, set_up, company_number, tax_id, country, postal_address, version';

function fromRow(row: BusinessRow): Business {
  return {
    id: row.id,
    homeSubAccountId: row.home_sub_account_id,
    name: row.name,
    setUp: row.set_up,
    companyNumber: row.company_number,
    taxId: row.tax_id,
    country: row.country,
    postalAddress: row.postal_address,
    version: Number(row.version),
    stored: true,
  };
}

export function stateOfBusiness(b: BusinessState): BusinessState {
  return {
    name: b.name,
    setUp: b.setUp,
    companyNumber: b.companyNumber,
    taxId: b.taxId,
    country: b.country,
    postalAddress: b.postalAddress,
  };
}

export async function findBusiness(db: ClientBase, accountId: string, id: string, lock = false): Promise<Business | undefined> {
  const row = await one<BusinessRow>(db, `SELECT ${COLUMNS} FROM sending_businesses WHERE account_id = $1 AND id = $2 ${lock ? 'FOR UPDATE' : ''}`, [accountId, id]);
  return row ? fromRow(row) : undefined;
}

export async function businessIdOf(db: ClientBase, accountId: string, subAccountId: string): Promise<string> {
  const use = await one<{ sending_business_id: string }>(db, 'SELECT sending_business_id FROM sending_business_uses WHERE sub_account_id = $1 AND account_id = $2', [subAccountId, accountId]);
  return use?.sending_business_id ?? subAccountId;
}

async function subAccountName(db: ClientBase, accountId: string, subAccountId: string): Promise<string | null> {
  const row = await one<{ name: string }>(db, 'SELECT name FROM sub_accounts WHERE id = $1 AND account_id = $2', [subAccountId, accountId]);
  return row?.name ?? null;
}

export async function businessOf(db: ClientBase, accountId: string, subAccountId: string): Promise<Business> {
  const id = await businessIdOf(db, accountId, subAccountId);
  const stored = await findBusiness(db, accountId, id);
  if (stored) return stored;
  return draft(id, (await subAccountName(db, accountId, subAccountId)) ?? 'Sending business');
}

export function draft(subAccountId: string, name: string): Business {
  return {
    id: subAccountId,
    homeSubAccountId: subAccountId,
    name,
    setUp: false,
    companyNumber: null,
    taxId: null,
    country: null,
    postalAddress: null,
    version: 1,
    stored: false,
  };
}

export async function ensureBusiness(db: ClientBase, id: string): Promise<boolean> {
  const row = await one<{ ok: boolean }>(db, 'SELECT consent_draft_business($1) AS ok', [id]);
  return row?.ok === true;
}

export async function storedBusinessOf(db: ClientBase, accountId: string, subAccountId: string): Promise<Business> {
  const id = await businessIdOf(db, accountId, subAccountId);
  await ensureBusiness(db, id);
  const found = await findBusiness(db, accountId, id, true);
  if (!found) throw new Error(`the Sending business ${id} could not be made`);
  return found;
}

export async function writeBusiness(db: ClientBase, accountId: string, id: string, state: BusinessState): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE sending_businesses SET name = $3, set_up = $4, company_number = $5, tax_id = $6, country = $7, postal_address = $8, version = version + 1
     WHERE account_id = $1 AND id = $2 RETURNING version`,
    [
      accountId,
      id,
      state.name,
      state.setUp,
      state.companyNumber,
      state.taxId,
      state.country,
      state.postalAddress === null ? null : JSON.stringify(state.postalAddress),
    ],
  );
  if (!row) throw new Error(`no Sending business ${id}`);
  return Number(row.version);
}

export interface Users {
  subAccountIds: string[];
  trashedSubAccountIds: string[];
}

export async function usersOf(db: ClientBase, scope: Scope): Promise<Map<string, Users>> {
  const subs = await rows<{ id: string; business: string; trashed: boolean }>(
    db,
    `SELECT s.id, coalesce(u.sending_business_id, s.id) AS business, NOT tenancy.sub_account_live(s.account_id, s.id) AS trashed FROM sub_accounts s
     LEFT JOIN sending_business_uses u ON u.sub_account_id = s.id AND u.account_id = s.account_id
     WHERE s.account_id = $1 ${scope.subAccountId ? 'AND s.id = $2' : ''} ORDER BY s.created_at, s.id`,
    scope.subAccountId ? [scope.accountId, scope.subAccountId] : [scope.accountId],
  );
  const out = new Map<string, Users>();
  for (const s of subs) {
    const users = out.get(s.business) ?? { subAccountIds: [], trashedSubAccountIds: [] };
    users.subAccountIds.push(s.id);
    if (s.trashed) users.trashedSubAccountIds.push(s.id);
    out.set(s.business, users);
  }
  return out;
}

export function businessOut(b: Business, users: Users): SendingBusiness {
  return {
    id: b.id,
    name: b.name,
    setUp: b.setUp,
    companyNumber: b.companyNumber,
    taxId: b.taxId,
    country: b.country,
    postalAddress: b.postalAddress,
    subAccountIds: users.subAccountIds,
    trashedSubAccountIds: users.trashedSubAccountIds,
    version: b.version,
  };
}

function asState(value: unknown): BusinessState | null {
  if (value === null || typeof value !== 'object') return null;
  const s = value as Partial<BusinessState>;
  if (typeof s.name !== 'string' || typeof s.setUp !== 'boolean') return null;
  return {
    name: s.name,
    setUp: s.setUp,
    companyNumber: s.companyNumber ?? null,
    taxId: s.taxId ?? null,
    country: s.country ?? null,
    postalAddress: s.postalAddress ?? null,
  };
}

export const businessUndoTarget: RecordUndoTarget = {
  account: { module: 'conversations', action: 'manage-settings' },
  async lockVersion(db, place, id) {
    return (await findBusiness(db, place.accountId, id, true))?.version ?? null;
  },
  async restore(db, place, id, state) {
    const before = asState(state);
    if (!before) throw new Error('a Sending business line always holds what it was');
    return { version: await writeBusiness(db, place.accountId, id, before) };
  },
  async describe(db, place, id) {
    const b = await findBusiness(db, place.accountId, id);
    return b ? `it is now "${b.name}"${b.setUp ? '' : ' (a draft)'}` : '';
  },
};

export const useUndoTarget: RecordUndoTarget = {
  account: { module: 'conversations', action: 'manage-settings' },
  async lockVersion(db, place, subAccountId) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM sending_business_uses WHERE sub_account_id = $1 AND account_id = $2 FOR UPDATE', [subAccountId, place.accountId]);
    return row ? Number(row.version) : 0;
  },
  async restore(db, place, subAccountId, state) {
    const id = state !== null && typeof state === 'object' ? (state as { sendingBusinessId?: unknown }).sendingBusinessId : null;
    const businessId = typeof id === 'string' ? id : subAccountId;
    await ensureBusiness(db, businessId);
    return { version: await switchUse(db, place.accountId, subAccountId, businessId) };
  },
};

export async function switchUse(db: ClientBase, accountId: string, subAccountId: string, businessId: string): Promise<number> {
  const fromId = await businessIdOf(db, accountId, subAccountId);
  const carried = fromId === businessId ? [] : await entriesToCarry(db, accountId, subAccountId, fromId, businessId);
  const version = await setUse(db, accountId, subAccountId, businessId);
  await appendCopies(db, accountId, businessId, carried);
  return version;
}

async function setUse(db: ClientBase, accountId: string, subAccountId: string, businessId: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO sending_business_uses (sub_account_id, account_id, sending_business_id) VALUES ($1, $2, $3)
     ON CONFLICT (sub_account_id, account_id) DO UPDATE SET sending_business_id = EXCLUDED.sending_business_id, version = sending_business_uses.version + 1
     RETURNING version`,
    [subAccountId, accountId, businessId],
  );
  return Number(row?.version ?? 1);
}
