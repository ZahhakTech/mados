// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { databaseNow } from '@mados/db';
import { findRecords, holdRecords, json, notFound, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { isMember, memberRow } from './members.ts';

export const ENTITLEMENT_LINE = 'membership-entitlement';

export const ITEM_KINDS = ['course', 'community', 'channel', 'page', 'event', 'file'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export const Item = z.object({ kind: z.enum(ITEM_KINDS), id: z.uuid() });
export type OfferItem = z.output<typeof Item>;

export const SOURCES = ['hand', 'purchase', 'workflow', 'import', 'store', 'level', 'app'] as const;
export type Source = (typeof SOURCES)[number];
export type EndReason = 'revoked' | 'expired' | 'refunded' | 'removed' | 'deleted' | 'cancelled';

export interface EntitlementRow {
  id: string;
  contact_id: string;
  offer_id: string | null;
  item_kind: ItemKind | null;
  item_id: string | null;
  source: Source;
  source_ref: string | null;
  plan_id: string | null;
  granted_by: unknown;
  starts_at: Date;
  ends_at: Date | null;
  ended_at: Date | null;
  ended_reason: EndReason | null;
  surfaces: Record<string, unknown>;
  version: string;
  created_at: Date;
}

const COLUMNS = 'e.id, e.contact_id, e.offer_id, e.item_kind, e.item_id, e.source, e.source_ref, e.plan_id, e.granted_by, e.starts_at, e.ends_at, e.ended_at, e.ended_reason, e.surfaces, e.version, e.created_at';

export function opensAt(e: Pick<EntitlementRow, 'starts_at' | 'ends_at' | 'ended_at'>, at: number): boolean {
  return e.ended_at === null && e.starts_at.getTime() <= at && (e.ends_at === null || e.ends_at.getTime() > at);
}

export function entitlementStatus(e: EntitlementRow, at: number): 'active' | 'scheduled' | 'expired' | EndReason {
  if (e.ended_reason !== null) return e.ended_reason;
  if (e.ends_at !== null && e.ends_at.getTime() <= at) return 'expired';
  if (e.starts_at.getTime() > at) return 'scheduled';
  return 'active';
}

export async function entitlementById(db: ClientBase, place: Place, id: string, lock = false): Promise<EntitlementRow | null> {
  const row = await one<EntitlementRow>(db, `SELECT ${COLUMNS} FROM membership_entitlements e WHERE e.sub_account_id = $1 AND e.account_id = $2 AND e.id = $3 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  return row ?? null;
}

export async function unendedEntitlement(db: ClientBase, place: Place, contactId: string, target: { offerId?: string; itemId?: string }, lock = false): Promise<EntitlementRow | null> {
  const id = target.offerId ?? target.itemId;
  const row = await one<EntitlementRow>(
    db,
    `SELECT ${COLUMNS} FROM membership_entitlements e
      WHERE e.sub_account_id = $1 AND e.account_id = $2 AND e.contact_id = $3 AND coalesce(e.offer_id, e.item_id) = $4 AND e.ended_at IS NULL
      ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, contactId, id],
  );
  return row ?? null;
}

export async function entitlementsOf(
  db: ClientBase,
  place: Place,
  filter: { contactIds?: readonly string[]; offerId?: string; sourceRef?: string; subscriptionId?: string; unendedOnly?: boolean },
): Promise<EntitlementRow[]> {
  const values: unknown[] = [place.subAccountId, place.accountId];
  const where: string[] = [];
  if (filter.sourceRef !== undefined) {
    values.push(filter.sourceRef);
    where.push(`e.source_ref = $${values.length}`);
  }
  if (filter.subscriptionId !== undefined) {
    values.push(filter.subscriptionId);
    where.push(`e.surfaces ->> 'subscriptionId' = $${values.length}`);
  }
  if (filter.contactIds !== undefined) {
    values.push(filter.contactIds);
    where.push(`e.contact_id = ANY ($${values.length}::uuid[])`);
  }
  if (filter.offerId !== undefined) {
    values.push(filter.offerId);
    where.push(`e.offer_id = $${values.length}`);
  }
  if (filter.unendedOnly === true) where.push('e.ended_at IS NULL');
  return rows<EntitlementRow>(
    db,
    `SELECT ${COLUMNS} FROM membership_entitlements e WHERE e.sub_account_id = $1 AND e.account_id = $2 ${where.map((w) => `AND ${w}`).join(' ')} ORDER BY e.created_at DESC, e.id`,
    values,
  );
}

export interface NewEntitlement {
  contactId: string;
  offerId?: string;
  item?: OfferItem;
  source: Source;
  sourceRef?: string | null;
  planId?: string | null;
  grantedBy: unknown;
  startsAt: Date;
  endsAt: Date | null;
  surfaces?: Record<string, unknown>;
}

export async function insertEntitlement(db: ClientBase, place: Place, at: number, e: NewEntitlement): Promise<EntitlementRow> {
  const row = await one<EntitlementRow>(
    db,
    `INSERT INTO membership_entitlements AS e (sub_account_id, account_id, id, contact_id, offer_id, item_kind, item_id, source, source_ref, plan_id, granted_by, starts_at, ends_at, surfaces, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14::jsonb, $15) RETURNING ${COLUMNS}`,
    [
      place.subAccountId,
      place.accountId,
      uuidv7(),
      e.contactId,
      e.offerId ?? null,
      e.item?.kind ?? null,
      e.item?.id ?? null,
      e.source,
      e.sourceRef ?? null,
      e.planId ?? null,
      JSON.stringify(e.grantedBy ?? {}),
      e.startsAt,
      e.endsAt,
      JSON.stringify(e.surfaces ?? {}),
      new Date(at),
    ],
  );
  if (!row) throw new Error('a new entitlement came back empty');
  return row;
}

export async function endEntitlement(db: ClientBase, place: Place, id: string, at: Date, reason: EndReason): Promise<EntitlementRow> {
  const row = await one<EntitlementRow>(
    db,
    `UPDATE membership_entitlements e SET ended_at = $4, ended_reason = $5, version = e.version + 1
      WHERE e.sub_account_id = $1 AND e.account_id = $2 AND e.id = $3 RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, id, at, reason],
  );
  if (!row) throw notFound();
  return row;
}

export async function keepPaidUntil(db: ClientBase, place: Place, id: string, until: Date): Promise<EntitlementRow> {
  const row = await one<EntitlementRow>(
    db,
    `UPDATE membership_entitlements e SET ends_at = $4, surfaces = e.surfaces || jsonb_build_object('paidUntil', $5::text), version = e.version + 1
      WHERE e.sub_account_id = $1 AND e.account_id = $2 AND e.id = $3 RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, id, until, until.toISOString()],
  );
  if (!row) throw notFound();
  return row;
}

export const paidThrough = (e: Pick<EntitlementRow, 'ends_at' | 'surfaces'>): boolean => e.ends_at !== null && e.surfaces['paidUntil'] === e.ends_at.toISOString();

const iso = (d: Date | null) => (d === null ? null : d.toISOString());
const entitlementState = (e: EntitlementRow) => ({
  contactId: e.contact_id,
  offerId: e.offer_id,
  itemKind: e.item_kind,
  itemId: e.item_id,
  source: e.source,
  sourceRef: e.source_ref,
  planId: e.plan_id,
  grantedBy: (e.granted_by ?? null) as never,
  startsAt: e.starts_at.toISOString(),
  endsAt: iso(e.ends_at),
  endedAt: iso(e.ended_at),
  endedReason: e.ended_reason,
});

export function logEntitlement(context: ToolContext, before: EntitlementRow | null, after: EntitlementRow): void {
  context.activity.change({
    recordKind: ENTITLEMENT_LINE,
    recordId: after.id,
    before: before === null ? null : json(entitlementState(before)),
    after: json(entitlementState(after)),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

export const entitlementUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM membership_entitlements WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [
      place.subAccountId,
      place.accountId,
      id,
    ]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const current = await entitlementById(db, place, id);
    if (!current) throw notFound();
    const s = state as { endsAt?: string | null; endedAt?: string | null; endedReason?: EndReason | null } | null;
    const endedAt = s === null ? (current.ended_at ?? (await databaseNow(db))) : s.endedAt ? new Date(s.endedAt) : null;
    const reason = s === null ? (current.ended_reason ?? 'revoked') : (s.endedReason ?? null);
    if (endedAt === null) {
      const other = await unendedEntitlement(db, place, current.contact_id, current.offer_id !== null ? { offerId: current.offer_id } : { itemId: current.item_id ?? '' });
      if (other && other.id !== id) throw notFound();
    }
    const row = await one<{ version: string }>(
      db,
      `UPDATE membership_entitlements SET ended_at = $4, ended_reason = $5, ends_at = $6, version = version + 1
        WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
      [place.subAccountId, place.accountId, id, endedAt, endedAt === null ? null : reason, s === null ? current.ends_at : s.endsAt ? new Date(s.endsAt) : null],
    );
    if (!row) throw notFound();
    return { version: Number(row.version) };
  },
};

export interface OfferData {
  description: string;
  items: OfferItem[];
  opensAt: string | null;
  closesAt: string | null;
  accessDays: number | null;
  hidden: boolean;
  paymentAccountId: string | null;
  upsellOfferId: string | null;
  physical: boolean;
  inAppProducts: { ios: string | null; android: string | null };
  mature: boolean;
}

export interface Opened {
  offers: Set<string>;
  items: Map<ItemKind, Set<string>>;
  since: Map<string, number>;
}

export function opens(opened: Opened, kind: ItemKind, id: string): boolean {
  return opened.items.get(kind)?.has(id) ?? false;
}

export async function openedFor(db: ClientBase, place: Place, contactId: string, at: number): Promise<Opened> {
  return (await openedForEach(db, place, [contactId], at)).get(contactId) ?? emptyOpened();
}

const emptyOpened = (): Opened => ({ offers: new Set(), items: new Map(), since: new Map() });

export async function openedForEach(db: ClientBase, place: Place, contactIds: readonly string[], at: number): Promise<Map<string, Opened>> {
  const out = new Map(contactIds.map((id) => [id, emptyOpened()]));
  if (contactIds.length === 0) return out;
  const live = (await entitlementsOf(db, place, { contactIds, unendedOnly: true })).filter((e) => opensAt(e, at));
  const offerIds = [...new Set(live.flatMap((e) => (e.offer_id === null ? [] : [e.offer_id])))];
  const offers = offerIds.length
    ? await rows<{ id: string; data: OfferData; trashed: boolean }>(
        db,
        "SELECT id, data, deleted_at IS NOT NULL AS trashed FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = 'offer' AND id = ANY ($3::uuid[])",
        [place.subAccountId, place.accountId, offerIds],
      )
    : [];
  const byId = new Map(offers.map((o) => [o.id, o]));
  for (const e of live) {
    const opened = out.get(e.contact_id);
    if (opened === undefined) continue;
    const add = (item: OfferItem, from: number) => {
      const set = opened.items.get(item.kind) ?? new Set<string>();
      set.add(item.id);
      opened.items.set(item.kind, set);
      const was = opened.since.get(item.id);
      if (was === undefined || from < was) opened.since.set(item.id, from);
    };
    const from = e.starts_at.getTime();
    if (e.offer_id !== null) {
      const offer = byId.get(e.offer_id);
      if (!offer || (offer.trashed && !paidThrough(e))) continue;
      opened.offers.add(e.offer_id);
      for (const item of offer.data.items ?? []) add(item, from);
    } else if (e.item_kind !== null && e.item_id !== null) {
      add({ kind: e.item_kind, id: e.item_id }, from);
    }
  }
  return out;
}

export async function memberHere(context: ToolContext, db: ClientBase, place: Place): Promise<string> {
  if (context.tenant.principal.kind !== 'member') throw notFound();
  const id = context.tenant.principal.id;
  const record = (await findRecords(db, place, [id])).get(id);
  if (!record || record.kind !== 'contact' || record.deletedAt !== null) throw notFound();
  const row = await memberRow(db, place, id);
  if (row !== null && !isMember(row)) throw notFound();
  return id;
}

export async function heldMemberHere(context: ToolContext, db: ClientBase, place: Place, others: readonly string[] = []): Promise<string> {
  if (context.tenant.principal.kind !== 'member') throw notFound();
  await holdRecords(db, place, [context.tenant.principal.id, ...others]);
  return memberHere(context, db, place);
}
