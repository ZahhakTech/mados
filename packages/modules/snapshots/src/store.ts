// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Exported } from '@mados/copying';
import { callReachOf, json, one, rowSnapshot, rows, withoutSecrets, type RecordUndoTarget } from '@mados/record-core';
import type { JsonObject } from '@mados/outbox';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { databaseNow } from '@mados/db';
import { readJob } from '@mados/engine';

export const SNAPSHOT_KIND = 'snapshot';
export const VERSION_KIND = 'snapshot-version';
export const JOB_KIND = 'snapshot-job';
export const APPLIED_KIND = 'snapshot-applied';
export const LINK_KIND = 'snapshot-share-link';
export const PURCHASE_KIND = 'snapshot-purchase';

const iso = (v: Date | string | null): string | null => (v === null ? null : new Date(v).toISOString());

export type Choice = { kind: string; id: string } | { kind: string; all: true };

export interface SnapshotItem {
  kind: string;
  sourceId: string;
  name: string;
  neededBy: string[];
}

export interface BindingItem {
  kind: string;
  name: string;
  neededBy: string[];
}

export interface Snap {
  id: string;
  name: string;
  latestVersion: number;
  sourceKind: 'own' | 'shared' | 'purchased' | 'starter';
  sourceName: string | null;
  protected: boolean;
  deletedAt: string | null;
  rowVersion: number;
}

export interface Version {
  id: string;
  snapshotId: string;
  version: number;
  fromSubAccountId: string | null;
  choice: Choice[];
  items: SnapshotItem[];
  bindings: BindingItem[];
  counts: Record<string, number>;
  content: Exported[];
  deletedAt: string | null;
  createdAt: string;
  rowVersion: number;
}

export interface Job {
  id: string;
  kind: 'apply' | 'update';
  snapshotId: string | null;
  starterId: string | null;
  version: number | null;
  status: 'running' | 'paused' | 'finished' | 'failed';
  attempt: number;
  retryOf: string | null;
  entryId: string | null;
  undoneAt: string | null;
  at: string;
  rowVersion: number;
}

export interface CopiedItem {
  kind: string;
  sourceId: string;
  newId: string;
  name: string;
  enabled: boolean;
}

export interface JobResult {
  subAccountId: string;
  status: 'pending' | 'done' | 'failed' | 'skipped';
  copied: CopiedItem[];
  kept: { kind: string; name: string }[];
  error: string | null;
  warnings?: string[];
}

export interface PlacedItem {
  kind: string;
  newId: string;
  name: string;
  fingerprint: string;
  enabled: boolean;
  unresolved?: string[];
  copyPrint?: string;
}

export interface Applied {
  id: string;
  subAccountId: string;
  sourceKey: string;
  snapshotId: string | null;
  version: number;
  items: Record<string, PlacedItem>;
  ids: Record<string, string>;
  removed: boolean;
  rowVersion: number;
}

export interface Link {
  id: string;
  snapshotId: string;
  version: number | null;
  token: string;
  expiresAt: string | null;
  protected: boolean;
  price: { amountMicros: number; currency: string } | null;
  status: 'active' | 'revoked';
  rowVersion: number;
}

export interface Purchase {
  id: string;
  linkToken: string;
  sellerAccountId: string;
  status: 'paid' | 'pending' | 'declined';
  paymentId: string | null;
  snapshotId: string | null;
  boughtBy: string | null;
  rowVersion: number;
}

interface SnapDb {
  id: string;
  name: string;
  latest_version: number;
  source_kind: Snap['sourceKind'];
  source_name: string | null;
  protected: boolean;
  deleted_at: Date | null;
  row_version: string;
}
const SNAP_COLUMNS = 'id, name, latest_version, source_kind, source_name, protected, deleted_at, row_version';
const toSnap = (r: SnapDb): Snap => ({
  id: r.id,
  name: r.name,
  latestVersion: r.latest_version,
  sourceKind: r.source_kind,
  sourceName: r.source_name,
  protected: r.protected,
  deletedAt: iso(r.deleted_at),
  rowVersion: Number(r.row_version),
});

export async function loadSnap(db: ClientBase, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<Snap | null> {
  const row = await one<SnapDb>(db, `SELECT ${SNAP_COLUMNS} FROM snapshots WHERE account_id = tenancy.account_id() AND id = $1 ${options.lock ? 'FOR UPDATE' : ''}`, [id]);
  if (!row) return null;
  const snap = toSnap(row);
  return snap.deletedAt !== null && !options.trash ? null : snap;
}

export async function listSnaps(db: ClientBase): Promise<Snap[]> {
  return (await rows<SnapDb>(db, `SELECT ${SNAP_COLUMNS} FROM snapshots WHERE account_id = tenancy.account_id() AND deleted_at IS NULL ORDER BY created_at, id`)).map(toSnap);
}

export async function saveSnap(db: ClientBase, s: Omit<Snap, 'rowVersion'>): Promise<Snap> {
  const row = await one<SnapDb>(
    db,
    `INSERT INTO snapshots (account_id, id, name, latest_version, source_kind, source_name, protected, deleted_at)
     VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (account_id, id) DO UPDATE SET name = EXCLUDED.name, latest_version = EXCLUDED.latest_version, source_kind = EXCLUDED.source_kind,
       source_name = EXCLUDED.source_name, protected = EXCLUDED.protected, deleted_at = EXCLUDED.deleted_at, row_version = snapshots.row_version + 1
     RETURNING ${SNAP_COLUMNS}`,
    [s.id, s.name, s.latestVersion, s.sourceKind, s.sourceName, s.protected, s.deletedAt],
  );
  if (!row) throw new Error('a Snapshot write returned nothing');
  return toSnap(row);
}

interface VersionDb {
  id: string;
  snapshot_id: string;
  version: number;
  from_sub_account_id: string | null;
  choice: Choice[];
  items: SnapshotItem[];
  bindings: BindingItem[];
  counts: Record<string, number>;
  content: Exported[];
  deleted_at: Date | null;
  created_at: Date;
  row_version: string;
}
const VERSION_COLUMNS = 'id, snapshot_id, version, from_sub_account_id, choice, items, bindings, counts, content, deleted_at, created_at, row_version';
const toVersion = (r: VersionDb): Version => ({
  id: r.id,
  snapshotId: r.snapshot_id,
  version: r.version,
  fromSubAccountId: r.from_sub_account_id,
  choice: r.choice,
  items: r.items,
  bindings: r.bindings,
  counts: r.counts,
  content: r.content,
  deletedAt: iso(r.deleted_at),
  createdAt: new Date(r.created_at).toISOString(),
  rowVersion: Number(r.row_version),
});

export async function loadVersions(db: ClientBase, snapshotId: string, trash = false): Promise<Version[]> {
  const found = await rows<VersionDb>(
    db,
    `SELECT ${VERSION_COLUMNS} FROM snapshot_versions WHERE account_id = tenancy.account_id() AND snapshot_id = $1 ${trash ? '' : 'AND deleted_at IS NULL'} ORDER BY version`,
    [snapshotId],
  );
  return found.map(toVersion);
}

export async function loadVersion(db: ClientBase, snapshotId: string, version: number, lock = false): Promise<Version | null> {
  const row = await one<VersionDb>(
    db,
    `SELECT ${VERSION_COLUMNS} FROM snapshot_versions WHERE account_id = tenancy.account_id() AND snapshot_id = $1 AND version = $2 ${lock ? 'FOR UPDATE' : ''}`,
    [snapshotId, version],
  );
  return row ? toVersion(row) : null;
}

async function versionById(db: ClientBase, id: string): Promise<Version | null> {
  const row = await one<VersionDb>(db, `SELECT ${VERSION_COLUMNS} FROM snapshot_versions WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE`, [id]);
  return row ? toVersion(row) : null;
}

export async function saveVersion(db: ClientBase, v: Omit<Version, 'rowVersion' | 'createdAt'>): Promise<Version> {
  const row = await one<VersionDb>(
    db,
    `INSERT INTO snapshot_versions (account_id, snapshot_id, version, id, from_sub_account_id, choice, items, bindings, counts, content, deleted_at)
     VALUES (tenancy.account_id(), $1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10)
     ON CONFLICT (account_id, snapshot_id, version) DO UPDATE SET id = EXCLUDED.id, from_sub_account_id = EXCLUDED.from_sub_account_id,
       choice = EXCLUDED.choice, items = EXCLUDED.items, bindings = EXCLUDED.bindings, counts = EXCLUDED.counts, content = EXCLUDED.content,
       deleted_at = EXCLUDED.deleted_at, row_version = snapshot_versions.row_version + 1
     RETURNING ${VERSION_COLUMNS}`,
    [v.snapshotId, v.version, v.id, v.fromSubAccountId, JSON.stringify(v.choice), JSON.stringify(v.items), JSON.stringify(v.bindings), JSON.stringify(v.counts), JSON.stringify(v.content), v.deletedAt],
  );
  if (!row) throw new Error('a Snapshot version write returned nothing');
  return toVersion(row);
}

interface JobDb {
  id: string;
  kind: Job['kind'];
  snapshot_id: string | null;
  starter_id: string | null;
  version: number | null;
  status: Job['status'];
  attempt: number;
  retry_of: string | null;
  entry_id: string | null;
  undone_at: Date | null;
  at: Date;
  row_version: string;
}
const JOB_COLUMNS = 'id, kind, snapshot_id, starter_id, version, status, attempt, retry_of, entry_id, undone_at, at, row_version';
const toJob = (r: JobDb): Job => ({
  id: r.id,
  kind: r.kind,
  snapshotId: r.snapshot_id,
  starterId: r.starter_id,
  version: r.version,
  status: r.status,
  attempt: r.attempt,
  retryOf: r.retry_of,
  entryId: r.entry_id,
  undoneAt: iso(r.undone_at),
  at: new Date(r.at).toISOString(),
  rowVersion: Number(r.row_version),
});

export async function loadJob(db: ClientBase, id: string, lock = false): Promise<Job | null> {
  const row = await one<JobDb>(db, `SELECT ${JOB_COLUMNS} FROM snapshot_jobs WHERE account_id = tenancy.account_id() AND id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  return row ? toJob(row) : null;
}

export async function findJobs(db: ClientBase, filter: { jobId?: string; snapshotId?: string; subAccountId?: string }): Promise<Job[]> {
  const where: string[] = ['j.account_id = tenancy.account_id()'];
  const values: unknown[] = [];
  if (filter.jobId) where.push(`j.id = $${values.push(filter.jobId)}`);
  if (filter.snapshotId) where.push(`j.snapshot_id = $${values.push(filter.snapshotId)}`);
  if (filter.subAccountId) {
    where.push(`EXISTS (SELECT 1 FROM snapshot_job_results r WHERE r.sub_account_id = $${values.push(filter.subAccountId)} AND r.account_id = j.account_id AND r.job_id = j.id)`);
  }
  return (await rows<JobDb>(db, `SELECT ${JOB_COLUMNS.split(', ').map((c) => `j.${c}`).join(', ')} FROM snapshot_jobs j WHERE ${where.join(' AND ')} ORDER BY j.at DESC, j.id DESC LIMIT 200`, values)).map(toJob);
}

export async function saveJob(db: ClientBase, j: Omit<Job, 'rowVersion'>): Promise<Job> {
  const row = await one<JobDb>(
    db,
    `INSERT INTO snapshot_jobs (account_id, id, kind, snapshot_id, starter_id, version, status, attempt, retry_of, entry_id, undone_at, at)
     VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (account_id, id) DO UPDATE SET status = EXCLUDED.status, entry_id = EXCLUDED.entry_id, undone_at = EXCLUDED.undone_at,
       row_version = snapshot_jobs.row_version + 1
     RETURNING ${JOB_COLUMNS}`,
    [j.id, j.kind, j.snapshotId, j.starterId, j.version, j.status, j.attempt, j.retryOf, j.entryId, j.undoneAt, j.at],
  );
  if (!row) throw new Error('a job write returned nothing');
  return toJob(row);
}

export async function loadResults(db: ClientBase, jobId: string): Promise<JobResult[]> {
  const found = await rows<{ sub_account_id: string; status: JobResult['status']; copied: CopiedItem[]; kept: JobResult['kept']; error: string | null; warnings: string[] }>(
    db,
    'SELECT sub_account_id, status, copied, kept, error, warnings FROM snapshot_job_results WHERE account_id = tenancy.account_id() AND job_id = $1 ORDER BY sub_account_id',
    [jobId],
  );
  return found.map((r) => ({ subAccountId: r.sub_account_id, status: r.status, copied: r.copied, kept: r.kept, error: r.error, warnings: r.warnings }));
}

export async function saveResult(db: ClientBase, jobId: string, r: JobResult): Promise<void> {
  await db.query(
    `INSERT INTO snapshot_job_results (sub_account_id, account_id, job_id, status, copied, kept, error, warnings) VALUES ($1, tenancy.account_id(), $2, $3, $4::jsonb, $5::jsonb, $6, $7::jsonb)
     ON CONFLICT (sub_account_id, account_id, job_id) DO UPDATE SET status = EXCLUDED.status, copied = EXCLUDED.copied, kept = EXCLUDED.kept, error = EXCLUDED.error, warnings = EXCLUDED.warnings`,
    [r.subAccountId, jobId, r.status, JSON.stringify(r.copied), JSON.stringify(r.kept), r.error, JSON.stringify(r.warnings ?? [])],
  );
}

interface AppliedDb {
  id: string;
  sub_account_id: string;
  source_key: string;
  snapshot_id: string | null;
  version: number;
  items: Record<string, PlacedItem>;
  ids: Record<string, string>;
  removed: boolean;
  row_version: string;
}
const APPLIED_COLUMNS = 'id, sub_account_id, source_key, snapshot_id, version, items, ids, removed, row_version';
const toApplied = (r: AppliedDb): Applied => ({
  id: r.id,
  subAccountId: r.sub_account_id,
  sourceKey: r.source_key,
  snapshotId: r.snapshot_id,
  version: r.version,
  items: r.items,
  ids: r.ids,
  removed: r.removed,
  rowVersion: Number(r.row_version),
});

export async function loadApplied(db: ClientBase, subAccountId: string, sourceKey: string, lock = false): Promise<Applied | null> {
  const row = await one<AppliedDb>(
    db,
    `SELECT ${APPLIED_COLUMNS} FROM snapshot_applied WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND source_key = $2 ${lock ? 'FOR UPDATE' : ''}`,
    [subAccountId, sourceKey],
  );
  return row ? toApplied(row) : null;
}

export async function protectedPlaced(db: ClientBase, subAccountId: string): Promise<Set<string>> {
  const found = await rows<{ items: Record<string, PlacedItem> }>(
    db,
    `SELECT a.items FROM snapshot_applied a JOIN snapshots s ON s.account_id = a.account_id AND s.id = a.snapshot_id
     WHERE a.sub_account_id = $1 AND a.account_id = tenancy.account_id() AND NOT a.removed AND s.protected`,
    [subAccountId],
  );
  return new Set(found.flatMap((r) => Object.values(r.items).map((p) => p.newId)));
}

export async function protectedPlacements(db: ClientBase): Promise<{ subAccountId: string; item: PlacedItem }[]> {
  const found = await rows<{ sub_account_id: string; items: Record<string, PlacedItem> }>(
    db,
    `SELECT a.sub_account_id, a.items FROM snapshot_applied a JOIN snapshots s ON s.account_id = a.account_id AND s.id = a.snapshot_id
     WHERE a.account_id = tenancy.account_id() AND s.protected`,
  );
  return found.flatMap((r) => Object.values(r.items).map((item) => ({ subAccountId: r.sub_account_id, item })));
}

export async function appliedOf(db: ClientBase, sourceKey: string): Promise<Applied[]> {
  return (
    await rows<AppliedDb>(
      db,
      `SELECT ${APPLIED_COLUMNS} FROM snapshot_applied WHERE account_id = tenancy.account_id() AND source_key = $1 AND NOT removed
         AND tenancy.sub_account_live(account_id, sub_account_id) ORDER BY sub_account_id`,
      [sourceKey],
    )
  ).map(toApplied);
}

export async function saveApplied(db: ClientBase, a: Omit<Applied, 'rowVersion'>): Promise<Applied> {
  const row = await one<AppliedDb>(
    db,
    `INSERT INTO snapshot_applied (sub_account_id, account_id, id, source_key, snapshot_id, version, items, ids, removed)
     VALUES ($1, tenancy.account_id(), $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
     ON CONFLICT (sub_account_id, account_id, source_key) DO UPDATE SET id = EXCLUDED.id, version = EXCLUDED.version, items = EXCLUDED.items,
       ids = EXCLUDED.ids, removed = EXCLUDED.removed, row_version = snapshot_applied.row_version + 1
     RETURNING ${APPLIED_COLUMNS}`,
    [a.subAccountId, a.id, a.sourceKey, a.snapshotId, a.version, JSON.stringify(a.items), JSON.stringify(a.ids), a.removed],
  );
  if (!row) throw new Error('an applied write returned nothing');
  return toApplied(row);
}

interface LinkDb {
  id: string;
  snapshot_id: string;
  version: number | null;
  token: string;
  expires_at: Date | null;
  protected: boolean;
  price: Link['price'];
  status: Link['status'];
  row_version: string;
}
const LINK_COLUMNS = 'id, snapshot_id, version, token, expires_at, protected, price, status, row_version';
const toLink = (r: LinkDb): Link => ({
  id: r.id,
  snapshotId: r.snapshot_id,
  version: r.version,
  token: r.token,
  expiresAt: iso(r.expires_at),
  protected: r.protected,
  price: r.price,
  status: r.status,
  rowVersion: Number(r.row_version),
});

export async function loadLink(db: ClientBase, id: string, lock = false): Promise<Link | null> {
  const row = await one<LinkDb>(db, `SELECT ${LINK_COLUMNS} FROM snapshot_share_links WHERE account_id = tenancy.account_id() AND id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  return row ? toLink(row) : null;
}

export async function linksOf(db: ClientBase, snapshotId: string): Promise<(Link & { createdAt: string })[]> {
  const found = await rows<LinkDb & { created_at: Date }>(
    db,
    `SELECT ${LINK_COLUMNS}, created_at FROM snapshot_share_links WHERE account_id = tenancy.account_id() AND snapshot_id = $1 AND status <> 'revoked' ORDER BY created_at DESC, id DESC`,
    [snapshotId],
  );
  return found.map((r) => ({ ...toLink(r), createdAt: iso(r.created_at) ?? '' }));
}

export async function saveLink(db: ClientBase, l: Omit<Link, 'rowVersion'>): Promise<Link> {
  const row = await one<LinkDb>(
    db,
    `INSERT INTO snapshot_share_links (account_id, id, snapshot_id, version, token, expires_at, protected, price, status)
     VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     ON CONFLICT (account_id, id) DO UPDATE SET status = EXCLUDED.status, expires_at = EXCLUDED.expires_at, protected = EXCLUDED.protected,
       price = EXCLUDED.price, row_version = snapshot_share_links.row_version + 1
     RETURNING ${LINK_COLUMNS}`,
    [l.id, l.snapshotId, l.version, l.token, l.expiresAt, l.protected, l.price === null ? null : JSON.stringify(l.price), l.status],
  );
  if (!row) throw new Error('a share link write returned nothing');
  return toLink(row);
}

export interface Shared {
  linkId: string;
  accountId: string;
  accountName: string;
  snapshotName: string;
  version: number;
  expiresAt: string | null;
  protected: boolean;
  price: Link['price'];
  status: Link['status'];
  gone: boolean;
  items: SnapshotItem[] | null;
  bindings: BindingItem[] | null;
  counts: Record<string, number> | null;
  content: Exported[] | null;
  failedPayments: string[];
}

export async function sharedByToken(db: ClientBase, token: string): Promise<Shared | null> {
  const row = await one<{ shared: Shared | null }>(db, 'SELECT public.snapshot_shared_by_token($1) AS shared', [token]);
  return row?.shared ? { ...row.shared, failedPayments: row.shared.failedPayments ?? [] } : null;
}

export async function savePurchase(db: ClientBase, p: Omit<Purchase, 'rowVersion' | 'boughtBy'>): Promise<Purchase> {
  const row = await one<{ row_version: string; bought_by: string | null }>(
    db,
    `INSERT INTO snapshot_purchases (account_id, id, link_token, seller_account_id, status, payment_id, snapshot_id)
     VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6)
     ON CONFLICT (account_id, id) DO UPDATE SET status = EXCLUDED.status, payment_id = EXCLUDED.payment_id, snapshot_id = EXCLUDED.snapshot_id,
       row_version = snapshot_purchases.row_version + 1
     RETURNING row_version, bought_by`,
    [p.id, p.linkToken, p.sellerAccountId, p.status, p.paymentId, p.snapshotId],
  );
  return { id: p.id, linkToken: p.linkToken, sellerAccountId: p.sellerAccountId, status: p.status, paymentId: p.paymentId, snapshotId: p.snapshotId, boughtBy: row?.bought_by ?? null, rowVersion: Number(row?.row_version ?? 1) };
}

export const paymentFailed = (purchase: Pick<Purchase, 'status' | 'paymentId'>, shared: Pick<Shared, 'failedPayments'>): boolean =>
  purchase.status === 'pending' && purchase.paymentId !== null && shared.failedPayments.includes(purchase.paymentId);

export async function purchaseStatus(db: ClientBase, token: string, shared: Pick<Shared, 'failedPayments'>): Promise<Purchase['status'] | null> {
  const row = await one<{ status: Purchase['status']; payment_id: string | null }>(
    db,
    `SELECT status, payment_id FROM snapshot_purchases WHERE account_id = tenancy.account_id() AND link_token = $1 AND status <> 'declined' ORDER BY created_at DESC, id DESC LIMIT 1`,
    [token],
  );
  if (!row || paymentFailed({ status: row.status, paymentId: row.payment_id }, shared)) return null;
  return row.status;
}

export async function lockedPurchase(db: ClientBase, by: { token: string } | { sellerAccountId: string; paymentId: string }): Promise<Purchase | null> {
  const [where, values] = 'token' in by ? ['link_token = $1', [by.token]] : ['seller_account_id = $1 AND payment_id = $2', [by.sellerAccountId, by.paymentId]];
  const row = await one<{ id: string; link_token: string; seller_account_id: string; status: Purchase['status']; payment_id: string | null; snapshot_id: string | null; bought_by: string | null; row_version: string }>(
    db,
    `SELECT id, link_token, seller_account_id, status, payment_id, snapshot_id, bought_by, row_version::text FROM snapshot_purchases
      WHERE account_id = tenancy.account_id() AND ${where} AND status <> 'declined' ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`,
    values,
  );
  return row
    ? { id: row.id, linkToken: row.link_token, sellerAccountId: row.seller_account_id, status: row.status, paymentId: row.payment_id, snapshotId: row.snapshot_id, boughtBy: row.bought_by, rowVersion: Number(row.row_version) }
    : null;
}

const RELATIONS: Readonly<Record<string, string>> = {
  [SNAPSHOT_KIND]: 'public.snapshots',
  [VERSION_KIND]: 'public.snapshot_versions',
  [JOB_KIND]: 'public.snapshot_jobs',
  [APPLIED_KIND]: 'public.snapshot_applied',
  [LINK_KIND]: 'public.snapshot_share_links',
  [PURCHASE_KIND]: 'public.snapshot_purchases',
};

const valueOf = (kind: string, row: { rowVersion: number }): JsonObject => {
  const relation = RELATIONS[kind];
  if (relation === undefined) throw new Error(`no table for ${kind} lines`);
  return rowSnapshot(relation, json({ ...row, rowVersion: undefined }));
};

export function logRow<T extends { id: string; rowVersion: number }>(context: ToolContext, kind: string, before: T | null, after: T, subAccountId: string | null = null): void {
  context.activity.change({
    recordKind: kind,
    recordId: after.id,
    subAccountId,
    before: before && valueOf(kind, before),
    after: valueOf(kind, after),
    versionBefore: before?.rowVersion ?? null,
    versionAfter: after.rowVersion,
  });
}

export async function versionLoggedAs(context: ToolContext, snapshot: unknown): Promise<unknown> {
  if (snapshot === null || typeof snapshot !== 'object' || !('content' in snapshot)) return snapshot;
  const from = (snapshot as { fromSubAccountId?: unknown }).fromSubAccountId;
  if (typeof from === 'string' && (await callReachOf(context)).has(from)) return snapshot;
  return { ...snapshot, content: null };
}

const ACCOUNT_UNDO = { module: 'snapshots', action: 'edit' } as const;

async function appliedById(db: ClientBase, id: string): Promise<Applied | null> {
  const row = await one<AppliedDb>(db, `SELECT ${APPLIED_COLUMNS} FROM snapshot_applied WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE`, [id]);
  return row ? toApplied(row) : null;
}

export const snapshotUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  [SNAPSHOT_KIND]: {
    account: ACCOUNT_UNDO,
    async lockVersion(db, _place, id) {
      return (await loadSnap(db, id, { lock: true, trash: true }))?.rowVersion ?? null;
    },
    async restore(db, _place, id, state) {
      const now = await loadSnap(db, id, { lock: true, trash: true });
      if (!now) throw new Error(`no Snapshot ${id}`);
      const next = state === null ? { ...now, deletedAt: (await databaseNow(db)).toISOString() } : (state as Omit<Snap, 'rowVersion'>);
      return { version: (await saveSnap(db, next)).rowVersion };
    },
  },
  [VERSION_KIND]: {
    account: ACCOUNT_UNDO,
    async lockVersion(db, _place, id) {
      return (await versionById(db, id))?.rowVersion ?? null;
    },
    async restore(db, _place, id, state) {
      const now = await versionById(db, id);
      if (!now) throw new Error(`no Snapshot version ${id}`);
      const next = state === null ? { ...now, deletedAt: (await databaseNow(db)).toISOString() } : (state as Omit<Version, 'rowVersion' | 'createdAt'>);
      return { version: (await saveVersion(db, next)).rowVersion };
    },
  },
  [JOB_KIND]: {
    account: ACCOUNT_UNDO,
    async lockVersion(db, _place, id) {
      return (await loadJob(db, id, true))?.rowVersion ?? null;
    },
    async restore(db, _place, id, state) {
      const now = await loadJob(db, id, true);
      if (!now) throw new Error(`no job ${id}`);
      const next = state === null ? { ...now, undoneAt: (await databaseNow(db)).toISOString() } : (state as Omit<Job, 'rowVersion'>);
      if (state !== null && next.status !== now.status && (next.status === 'running' || next.status === 'paused') && (await readJob(db, id))) {
        await db.query('SELECT was, became FROM engine.job_control($1, $2)', [id, next.status === 'paused' ? 'pause' : 'resume']);
      }
      return { version: (await saveJob(db, next)).rowVersion };
    },
  },
  [APPLIED_KIND]: {
    account: ACCOUNT_UNDO,
    async lockVersion(db, _place, id) {
      return (await appliedById(db, id))?.rowVersion ?? null;
    },
    async restore(db, _place, id, state) {
      const now = await appliedById(db, id);
      if (!now) throw new Error(`no placement ${id}`);
      const next = state === null ? { ...now, removed: true } : (state as Omit<Applied, 'rowVersion'>);
      return { version: (await saveApplied(db, next)).rowVersion };
    },
  },
  [LINK_KIND]: {
    account: ACCOUNT_UNDO,
    async lockVersion(db, _place, id) {
      return (await loadLink(db, id, true))?.rowVersion ?? null;
    },
    async restore(db, _place, id, state) {
      const now = await loadLink(db, id, true);
      if (!now) throw new Error(`no share link ${id}`);
      const next = state === null ? { ...now, status: 'revoked' as const } : { ...now, ...withoutSecrets(state as Omit<Link, 'rowVersion'>) };
      return { version: (await saveLink(db, next)).rowVersion };
    },
  },
};
