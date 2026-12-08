// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, invalid, mayDoIn, notFound, rows, type Place } from '@mados/record-core';
import { seesNothing, type RecordVisibility, type ToolContext } from '@mados/tools';
import { MODULE, isReportingAdmin, me } from './common.ts';
import { REPORT, SCHEDULE, load, loadWhere, type Stored } from './store.ts';
import type * as z from 'zod';
import { accessOf, type Access } from './tools/dashboards.ts';
import type { Share } from './schemas.ts';

type Shares = z.infer<typeof Share>[];

export const SCHEDULE_STATUSES = ['active', 'paused', 'needs-owner', 'awaiting-approval'] as const;
export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[number];

export interface ScheduleAcross {
  stored: Stored;
  access: Access;
  place: Place;
  clientName: string;
  clientPaused: boolean;
  reportName: string;
  sections: string[];
  recipientEmails: string[];
}

interface StoredSectionLike {
  kind: string;
  title: string | null;
  widget: { title?: string | null; metricName?: string | null; metric?: string | null } | null;
}

function sectionTitle(s: StoredSectionLike): string {
  return s.title ?? s.widget?.title ?? s.widget?.metricName ?? s.widget?.metric ?? s.kind;
}

export async function adminEmails(context: ToolContext, subAccountIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (subAccountIds.length === 0) return out;
  const found = await rows<{ sub_account_id: string; email: string }>(
    dbOf(context),
    `SELECT r.sub_account_id, u.email FROM sub_account_user_roles r JOIN users u ON u.account_id = r.account_id AND u.id = r.user_id
      WHERE r.account_id = $1 AND r.sub_account_id = ANY ($2::uuid[]) AND r.built_in IN ('owner', 'admin') AND u.deactivated_at IS NULL
      ORDER BY u.email`,
    [context.tenant.accountId, [...subAccountIds]],
  );
  for (const row of found) out.set(row.sub_account_id, [...(out.get(row.sub_account_id) ?? []), row.email.trim().toLowerCase()]);
  return out;
}

interface SubAccountSeen {
  id: string;
  name: string;
  paused: boolean;
}

async function subAccountsSeen(context: ToolContext, ids?: readonly string[]): Promise<SubAccountSeen[]> {
  const accountId = context.tenant.accountId;
  let subs = await rows<SubAccountSeen>(
    dbOf(context),
    `SELECT id, name, paused_at IS NOT NULL AS paused FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL AND purged_at IS NULL${ids === undefined ? '' : ' AND id = ANY ($2::uuid[])'} ORDER BY id`,
    ids === undefined ? [accountId] : [accountId, [...ids]],
  );
  const only = context.visibility.subAccounts;
  if (only !== undefined) subs = subs.filter((s) => only.includes(s.id));
  const found = subs.map((s) => s.id);
  const sight = context.visibilityAcross ? await context.visibilityAcross(found) : new Map<string, RecordVisibility>();
  if (!context.visibilityAcross) for (const id of found) sight.set(id, await context.visibilityIn(id));
  return subs.filter((s) => {
    const seen = sight.get(s.id);
    return seen !== undefined && !seesNothing(seen);
  });
}

async function accessThere(context: ToolContext, place: Place, report: Stored, admin: boolean): Promise<Access | null> {
  const user = me(context);
  const ownerId = (report.state['ownerId'] as string | null) ?? null;
  if (user !== null && ownerId === user) return 'owner';
  if (admin) return 'edit';
  return accessOf(context, place, { ownerId, shares: report.state['shares'] as Shares });
}

export async function scheduleAcross(context: ToolContext, clientId: string, id: string): Promise<{ stored: Stored; access: Access; place: Place }> {
  const db = dbOf(context);
  const accountId = context.tenant.accountId;
  const stored = await load(db, SCHEDULE, accountId, id);
  if (!stored || stored.subAccountId !== clientId || stored.state['deletedAt'] !== null) throw notFound();
  if ((await subAccountsSeen(context, [clientId])).length === 0) throw notFound();
  const report = await load(db, REPORT, accountId, String(stored.state['reportId']));
  if (!report || report.subAccountId !== clientId || report.state['deletedAt'] !== null) throw notFound();
  const place = { subAccountId: clientId, accountId };
  const access = await accessThere(context, place, report, await isReportingAdmin(context, place));
  if (access === null) throw notFound();
  return { stored, access, place };
}

export async function schedulesAcross(context: ToolContext, filter: { status?: ScheduleStatus | undefined; search?: string | undefined } = {}): Promise<ScheduleAcross[]> {
  if (context.tenant.subAccountId !== null) throw invalid('wholeAccount', "From a Sub-account only its own schedules are listed: leave wholeAccount out, or list every Sub-account's from the Account.");
  const db = dbOf(context);
  const accountId = context.tenant.accountId;
  const places = await subAccountsSeen(context);
  if (places.length === 0) return [];
  const byId = new Map(places.map((p) => [p.id, p]));
  const placeIds = [...byId.keys()];
  const schedules = await loadWhere(
    db,
    SCHEDULE,
    accountId,
    `sub_account_id = ANY ($2::uuid[]) AND deleted_at IS NULL${filter.status === undefined ? '' : ' AND status = $3'}`,
    filter.status === undefined ? [placeIds] : [placeIds, filter.status],
  );
  if (schedules.length === 0) return [];
  const reportIds = [...new Set(schedules.map((s) => String(s.state['reportId'])))];
  const reports = new Map((await loadWhere(db, REPORT, accountId, 'id = ANY ($2::uuid[]) AND deleted_at IS NULL', [reportIds])).map((r) => [r.id, r]));
  const asPlaces = placeIds.map((subAccountId) => ({ subAccountId, accountId }));
  const admins = await mayDoIn(context, asPlaces, MODULE, 'manage-settings');
  const userIds = [...new Set(schedules.flatMap((s) => ((s.state['recipients'] as { userIds?: string[] } | null)?.userIds ?? [])))];
  const users = new Map(
    (await rows<{ id: string; email: string }>(db, 'SELECT id, email FROM users WHERE account_id = $1 AND id = ANY ($2::uuid[]) AND deactivated_at IS NULL', [accountId, userIds])).map((u) => [u.id, u.email.trim().toLowerCase()]),
  );
  const withAdmins = [...new Set(schedules.filter((s) => (s.state['recipients'] as { admins?: boolean } | null)?.admins === true).map((s) => s.subAccountId ?? ''))];
  const owners = await adminEmails(context, withAdmins.filter((id) => id !== ''));
  const search = filter.search?.trim().toLowerCase() ?? '';
  const out: ScheduleAcross[] = [];
  for (const stored of schedules) {
    const sub = stored.subAccountId === null ? undefined : byId.get(stored.subAccountId);
    const report = reports.get(String(stored.state['reportId']));
    if (!sub || !report || report.subAccountId !== sub.id) continue;
    const place = { subAccountId: sub.id, accountId };
    const access = await accessThere(context, place, report, admins.has(sub.id));
    if (access === null) continue;
    const recipients = (stored.state['recipients'] as { userIds?: string[]; emails?: string[]; admins?: boolean } | null) ?? {};
    const emails = [
      ...(recipients.userIds ?? []).flatMap((id) => users.get(id) ?? []),
      ...(recipients.emails ?? []).map((e) => e.trim().toLowerCase()),
      ...(recipients.admins === true ? (owners.get(sub.id) ?? []) : []),
    ];
    const recipientEmails = [...new Set(emails)];
    if (search !== '' && !sub.name.toLowerCase().includes(search) && !recipientEmails.some((e) => e.includes(search))) continue;
    out.push({
      stored,
      access,
      place,
      clientName: sub.name,
      clientPaused: sub.paused,
      reportName: String(report.state['name']),
      sections: ((report.state['sections'] as StoredSectionLike[] | null) ?? []).map(sectionTitle),
      recipientEmails,
    });
  }
  return out;
}
