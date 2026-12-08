// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { databaseNow } from '@mados/db';
import type { MemberLookup } from '@mados/identity';
import type { MemberAccess, Source } from '@mados/roles';
import { dbOf, findRecords, json, kindSpec, notFound, one, recordNames, rows, standardValues, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { TenantContext, ToolContext } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';

export const MEMBER_LINE = 'membership-member';

export type MemberStatus = 'invited' | 'active' | 'removed' | 'deleted';

export interface MemberRow {
  contact_id: string;
  status: MemberStatus;
  invited_at: Date | null;
  invited_by: unknown;
  joined_at: Date | null;
  removed_at: Date | null;
  subject: string | null;
  invited_email: string | null;
  profile: Record<string, unknown>;
  permission_version: string;
  version: string;
  created_at: Date;
}

const COLUMNS = 'm.contact_id, m.status, m.invited_at, m.invited_by, m.joined_at, m.removed_at, m.subject, m.invited_email, m.profile, m.permission_version, m.version, m.created_at';

export const isMember = (row: Pick<MemberRow, 'status'> | null | undefined): boolean => row?.status === 'invited' || row?.status === 'active';

export async function memberRow(db: ClientBase, place: Place, contactId: string, lock = false): Promise<MemberRow | null> {
  const row = await one<MemberRow>(db, `SELECT ${COLUMNS} FROM membership_members m WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.contact_id = $3 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    contactId,
  ]);
  return row ?? null;
}

export async function emailHolder(db: ClientBase, place: Place, email: string, options: { except?: string; claimedOnly?: boolean } = {}): Promise<MemberRow | null> {
  const address = email.trim().toLowerCase();
  if (address === '') return null;
  const row = await one<MemberRow>(
    db,
    `SELECT ${COLUMNS} FROM membership_members m
       LEFT JOIN contacts c ON c.sub_account_id = m.sub_account_id AND c.account_id = m.account_id AND c.id = m.contact_id
      WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.status IN ('invited', 'active') AND ($4::uuid IS NULL OR m.contact_id <> $4::uuid)
        AND (m.sign_in_email = $3 OR (m.sign_in_email IS NULL AND lower(trim(c.email)) = $3 AND (m.subject IS NOT NULL OR ($5 = false AND m.invited_email = $3))))
      ORDER BY (m.sign_in_email IS NOT NULL OR m.subject IS NOT NULL) DESC, m.created_at, m.contact_id
      LIMIT 1`,
    [place.subAccountId, place.accountId, address, options.except ?? null, options.claimedOnly === true],
  );
  return row ?? null;
}

export async function keepInvitedEmail(db: ClientBase, place: Place, contactId: string): Promise<void> {
  const stored = (await standardValues(db, place, 'contact', [contactId], ['email'])).get(contactId)?.['email'];
  const email = typeof stored === 'string' && stored.trim() !== '' ? stored.trim().toLowerCase() : null;
  await db.query('UPDATE membership_members SET invited_email = $4 WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3', [place.subAccountId, place.accountId, contactId, email]);
}

export async function signsInAs(db: ClientBase, place: Place, contactId: string): Promise<string> {
  if (isMember(await memberRow(db, place, contactId))) return contactId;
  const email = (await standardValues(db, place, 'contact', [contactId], ['email'])).get(contactId)?.['email'];
  const holder = typeof email === 'string' ? await emailHolder(db, place, email, { except: contactId }) : null;
  return holder?.contact_id ?? contactId;
}

export async function liveMember(db: ClientBase, place: Place, contactId: string, lock = false): Promise<MemberRow> {
  const row = await memberRow(db, place, contactId, lock);
  if (!isMember(row) || row === null) throw notFound();
  return row;
}

export interface MemberWrite {
  status: MemberStatus;
  invitedAt: Date | null;
  invitedBy: unknown;
  joinedAt: Date | null;
  removedAt: Date | null;
  profile: Record<string, unknown>;
}

export async function putMember(db: ClientBase, place: Place, contactId: string, at: number, next: MemberWrite): Promise<MemberRow> {
  const row = await one<MemberRow>(
    db,
    `INSERT INTO membership_members AS m (sub_account_id, account_id, contact_id, status, invited_at, invited_by, joined_at, removed_at, profile, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10, $10)
     ON CONFLICT (sub_account_id, account_id, contact_id) DO UPDATE SET
       status = EXCLUDED.status, invited_at = EXCLUDED.invited_at, invited_by = EXCLUDED.invited_by, joined_at = EXCLUDED.joined_at,
       removed_at = EXCLUDED.removed_at, profile = EXCLUDED.profile, updated_at = EXCLUDED.updated_at, version = m.version + 1
     RETURNING ${COLUMNS}`,
    [
      place.subAccountId,
      place.accountId,
      contactId,
      next.status,
      next.invitedAt,
      JSON.stringify(next.invitedBy ?? null),
      next.joinedAt,
      next.removedAt,
      JSON.stringify(next.profile),
      new Date(at),
    ],
  );
  if (!row) throw new Error('a Member row came back empty');
  return row;
}

const memberState = (m: MemberRow) => ({
  status: m.status,
  invitedAt: m.invited_at === null ? null : m.invited_at.toISOString(),
  invitedBy: (m.invited_by ?? null) as never,
  joinedAt: m.joined_at === null ? null : m.joined_at.toISOString(),
  removedAt: m.removed_at === null ? null : m.removed_at.toISOString(),
  profile: m.profile,
});

export function logMember(context: ToolContext, before: MemberRow | null, after: MemberRow): void {
  context.activity.change({
    recordKind: MEMBER_LINE,
    recordId: after.contact_id,
    before: before === null ? null : json(memberState(before)),
    after: json(memberState(after)),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

export function memberOut(m: MemberRow, name: string | null) {
  return {
    contactId: m.contact_id,
    name,
    status: m.status,
    invitedAt: m.invited_at === null ? null : m.invited_at.toISOString(),
    joinedAt: m.joined_at === null ? null : m.joined_at.toISOString(),
    removedAt: m.removed_at === null ? null : m.removed_at.toISOString(),
  };
}

export const memberUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM membership_members WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 FOR UPDATE', [
      place.subAccountId,
      place.accountId,
      id,
    ]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const current = await memberRow(db, place, id);
    if (!current) throw notFound();
    const s = (state ?? { status: 'removed', invitedAt: null, invitedBy: null, joinedAt: null, removedAt: null, profile: current.profile }) as Partial<Record<string, unknown>>;
    const status = (['invited', 'active', 'removed', 'deleted'] as const).find((v) => v === s['status']) ?? 'removed';
    const date = (v: unknown) => (typeof v === 'string' ? new Date(v) : null);
    const leaving = status === 'removed' || status === 'deleted';
    const row = await one<{ version: string }>(
      db,
      `UPDATE membership_members SET status = $4, invited_at = $5, invited_by = $6::jsonb, joined_at = $7, removed_at = $8, profile = $9::jsonb, updated_at = now(),
         version = version + 1
        WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 RETURNING version`,
      [
        place.subAccountId,
        place.accountId,
        id,
        status,
        date(s['invitedAt']),
        JSON.stringify(s['invitedBy'] ?? null),
        date(s['joinedAt']),
        leaving ? (date(s['removedAt']) ?? (await databaseNow(db))) : date(s['removedAt']),
        JSON.stringify(typeof s['profile'] === 'object' && s['profile'] !== null ? s['profile'] : {}),
      ],
    );
    if (!row) throw notFound();
    return { version: Number(row.version) };
  },
  async describe(db, place, id) {
    const row = await memberRow(db, place, id);
    return row ? `the Member is now ${row.status}` : '';
  },
};

export async function contactName(context: ToolContext, place: Place, contactId: string): Promise<string | null> {
  const db = dbOf(context);
  const record = (await findRecords(db, place, [contactId])).get(contactId);
  if (!record || record.kind !== 'contact' || record.deletedAt !== null) return null;
  const name = (await recordNames(db, place.subAccountId, [contactId], context.visibility)).get(contactId);
  return name === undefined || name === `this ${kindSpec('contact').word}` ? null : name;
}

export async function memberName(db: ClientBase, place: Place, contactId: string): Promise<string | null> {
  return (await shownNames(db, place, [{ kind: 'member', id: contactId }])).get(shownKey({ kind: 'member', id: contactId })) ?? null;
}

export interface Shown {
  kind: 'member' | 'user';
  id: string;
}

export const shownKey = (p: Shown): string => `${p.kind}:${p.id}`;

export async function shownNames(db: ClientBase, place: Place, people: readonly Shown[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const contactIds = [...new Set(people.filter((p) => p.kind === 'member').map((p) => p.id))];
  const userIds = [...new Set(people.filter((p) => p.kind === 'user').map((p) => p.id))];
  if (contactIds.length > 0) {
    const live = await findRecords(db, place, contactIds);
    const found = await rows<{ id: string; first_name: string | null; last_name: string | null }>(
      db,
      'SELECT id, first_name, last_name FROM contacts WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])',
      [place.subAccountId, place.accountId, contactIds],
    );
    const names = new Map(found.map((c) => [c.id, [c.first_name, c.last_name].map((v) => v?.trim() ?? '').filter((v) => v !== '').join(' ')]));
    for (const id of contactIds) {
      const record = live.get(id);
      const name = record && record.kind === 'contact' && record.deletedAt === null ? (names.get(id) ?? '') : '';
      out.set(shownKey({ kind: 'member', id }), name === '' ? null : name);
    }
  }
  if (userIds.length > 0) {
    const found = await rows<{ id: string; name: string }>(db, 'SELECT id, name FROM users WHERE account_id = $1 AND id = ANY ($2::uuid[])', [place.accountId, userIds]);
    const names = new Map(found.map((u) => [u.id, u.name]));
    for (const id of userIds) out.set(shownKey({ kind: 'user', id }), names.get(id) ?? null);
  }
  return out;
}

export function memberSubjects(pool: Pool): MemberLookup {
  return {
    async find(query) {
      const { rows } = await pool.query<{ account_id: string; brand_id: string; sub_account_id: string; contact_id: string; permission_version: string; sessions_ended_at: Date | null }>(
        'SELECT account_id, brand_id, sub_account_id, contact_id, permission_version, sessions_ended_at FROM memberships_member_subject($1, $2)',
        [query.host, query.subject],
      );
      const found = rows.filter((r) => r.account_id === query.accountId && r.brand_id === query.brandId);
      const row = found[0];
      if (!row || found.length !== 1) return null;
      return {
        subAccountId: row.sub_account_id,
        contactId: row.contact_id,
        permissionVersion: Number(row.permission_version),
        ...(row.sessions_ended_at === null ? {} : { sessionsFrom: row.sessions_ended_at.getTime() }),
      };
    },
  };
}

export function memberSource(migrator: Pool): Source<MemberAccess> {
  return {
    async find(tenant: TenantContext) {
      if (tenant.principal.kind !== 'member') return null;
      const { rows } = await migrator.query<{ sub_account_id: string; status: MemberStatus; permission_version: string }>(
        'SELECT sub_account_id, status, permission_version FROM membership_members WHERE account_id = $1 AND contact_id::text = $2',
        [tenant.accountId, tenant.principal.id],
      );
      const row = rows[0];
      if (!row) return null;
      return { subAccountId: row.sub_account_id, active: isMember(row), permissionVersion: Number(row.permission_version) };
    },
  };
}
