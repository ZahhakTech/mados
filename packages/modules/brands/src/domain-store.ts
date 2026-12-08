// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { ACCOUNT_PLAN_LIMIT, dbOf, invalid, json, one, requireAccountPlanFeature, rowSnapshot, rows, type RecordUndoTarget } from '@mados/record-core';
import { uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { BrandDomainOut } from './shapes.ts';
import { DOMAIN_KIND } from './store.ts';

export interface DomainRow {
  id: string;
  brand_id: string;
  host: string;
  purpose: BrandDomainOut['purpose'];
  status: BrandDomainOut['status'];
  token: string;
  certificate: BrandDomainOut['certificate'];
  removed_at: Date | null;
  version: string;
}

export interface DomainState {
  brandId: string;
  host: string;
  purpose: BrandDomainOut['purpose'];
  status: BrandDomainOut['status'];
  token: string;
  certificate: BrandDomainOut['certificate'];
  removed: boolean;
}

export const stateOfDomain = (d: DomainRow): DomainState => ({
  brandId: d.brand_id,
  host: d.host,
  purpose: d.purpose,
  status: d.status,
  token: d.token,
  certificate: d.certificate,
  removed: d.removed_at !== null,
});

const COLUMNS = 'id, brand_id, host, purpose, status, token, certificate, removed_at, version::text AS version';

const TAKEN = (host: string) => `${host} is already taken by a Brand; a domain can belong to one Brand only.`;

export async function liveDomain(db: ClientBase, host: string): Promise<DomainRow | undefined> {
  return one<DomainRow>(db, `SELECT ${COLUMNS} FROM brand_domains WHERE account_id = tenancy.account_id() AND host = $1 AND removed_at IS NULL FOR UPDATE`, [host]);
}

export async function liveDomainsOf(db: ClientBase, brandId: string): Promise<DomainRow[]> {
  return rows<DomainRow>(db, `SELECT ${COLUMNS} FROM brand_domains WHERE account_id = tenancy.account_id() AND brand_id = $1 AND removed_at IS NULL ORDER BY created_at, id FOR UPDATE`, [brandId]);
}

async function requireFree(db: ClientBase, host: string, path: string): Promise<void> {
  const held = await one<{ held: boolean }>(db, 'SELECT public.brand_host_proven_elsewhere($1) AS held', [host]);
  if (held?.held) throw invalid(path, TAKEN(host));
}

async function holding<T>(db: ClientBase, path: string, message: string, write: () => Promise<T>): Promise<T> {
  await db.query('SAVEPOINT brand_domain_hold');
  try {
    const out = await write();
    await db.query('RELEASE SAVEPOINT brand_domain_hold');
    return out;
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT brand_domain_hold');
    if ((error as { code?: string }).code === '23505') throw invalid(path, message);
    throw error;
  }
}

export async function writeDomain(db: ClientBase, id: string, s: DomainState, path = 'host'): Promise<number> {
  if (!s.removed && s.status === 'verified') await requireFree(db, s.host, path);
  const row = await holding(db, path, TAKEN(s.host), () =>
    one<{ version: string }>(
      db,
      `UPDATE brand_domains SET status = $2, certificate = $3, removed_at = CASE WHEN $4 THEN coalesce(removed_at, now()) ELSE NULL END, version = version + 1
        WHERE account_id = tenancy.account_id() AND id = $1 RETURNING version::text AS version`,
      [id, s.status, s.certificate, s.removed],
    ),
  );
  return Number(row?.version ?? 0);
}

export function logDomain(context: ToolContext, id: string, before: { state: DomainState; version: number } | null, after: { state: DomainState; version: number }): void {
  context.activity.change({
    recordKind: DOMAIN_KIND,
    recordId: id,
    subAccountId: null,
    before: before ? rowSnapshot('public.brand_domains', json(before.state)) : null,
    after: rowSnapshot('public.brand_domains', json(after.state)),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export async function holdDomain(context: ToolContext, db: ClientBase, brandId: string, host: string, purpose: BrandDomainOut['purpose'], path = 'host'): Promise<DomainState> {
  await requireFree(db, host, path);
  const id = uuidv7();
  const token = `brand-verify=${randomBytes(18).toString('base64url')}`;
  const made = await holding(db, path, TAKEN(host), () =>
    db.query(
      `INSERT INTO brand_domains (account_id, id, brand_id, host, purpose, token, status) VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, 'pending')
       ON CONFLICT (account_id, host) WHERE removed_at IS NULL DO NOTHING`,
      [id, brandId, host, purpose, token],
    ),
  );
  if (made.rowCount === 0) throw invalid(path, TAKEN(host));
  const state: DomainState = { brandId, host, purpose, status: 'pending', token, certificate: 'none', removed: false };
  logDomain(context, id, null, { state, version: 1 });
  return state;
}

export async function dropDomain(context: ToolContext, db: ClientBase, domain: DomainRow): Promise<DomainState> {
  const before = stateOfDomain(domain);
  const next: DomainState = { ...before, removed: true };
  const version = await writeDomain(db, domain.id, next);
  logDomain(context, domain.id, { state: before, version: Number(domain.version) }, { state: next, version });
  context.activity.event({ type: 'brands.domain.removed', schemaVersion: 1, data: { domainId: domain.id, brandId: before.brandId, host: before.host } });
  return before;
}

export async function dropDomainsOf(context: ToolContext, db: ClientBase, brandId: string): Promise<void> {
  for (const domain of await liveDomainsOf(db, brandId)) await dropDomain(context, db, domain);
}

export const domainUndoTarget: RecordUndoTarget = {
  account: { module: 'brands', action: 'manage-settings' },
  includes: [ACCOUNT_PLAN_LIMIT],
  async afterUndo(context, _place, items) {
    const ids = items.filter((i) => (i.was as DomainState | null)?.removed !== false).map((i) => i.recordId);
    if (ids.length && await one(dbOf(context), 'SELECT 1 FROM brand_domains WHERE account_id = tenancy.account_id() AND id = ANY($1::uuid[]) AND removed_at IS NULL', [ids])) {
      await requireAccountPlanFeature(context, 'brand-domains', 'entryId');
    }
  },
  async lockVersion(db: ClientBase, _place: unknown, id: string): Promise<number | null> {
    const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM brand_domains WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE', [id]);
    return row ? Number(row.version) : null;
  },
  async restore(db: ClientBase, _place: unknown, id: string, state: unknown): Promise<{ version: number }> {
    if (state === null) return { version: await writeDomain(db, id, { brandId: '', host: '', purpose: 'app', status: 'pending', token: '', certificate: 'none', removed: true }, 'entryId') };
    const s = state as DomainState;
    return { version: await writeDomain(db, id, s, 'entryId') };
  },
};
