// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { actingUser, one, type Place } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { ConversationFilter } from './schemas.ts';
import { conversationSightFrom, messageSightSql, syncedUnreadFrom, unreadSqlFrom, visibleSql } from './store.ts';
import { DUE_SOON_MINUTES_SQL, OVERDUE_MINUTES_SQL, WAITING_SINCE_SQL } from './waiting.ts';

export async function filterSql(filter: ConversationFilter, context: ToolContext, place: Place, params: unknown[], trash = false): Promise<string> {
  const where = [
    'c.sub_account_id = $1',
    'c.account_id = $2',
    trash ? 'c.deleted_at IS NOT NULL' : 'c.deleted_at IS NULL',
    visibleSql('c.contact_id', context.visibility, params),
  ];
  const sight = await messageSightSql(context, place, params);
  where.push(conversationSightFrom(sight));
  const add = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (filter.contactId !== undefined) where.push(`c.contact_id = ${add(filter.contactId)}`);
  if (filter.unread !== undefined) where.push(filter.unread ? unreadSqlFrom(sight) : `NOT ${unreadSqlFrom(sight)}`);
  if (filter.channel !== undefined) where.push(`c.channel = ${add(filter.channel)}`);
  if (filter.channelAccountId !== undefined) where.push(`c.channel_account_id = ${add(filter.channelAccountId)}`);
  if (filter.assignee !== undefined) {
    if (filter.assignee === 'nobody') where.push('c.assignee_id IS NULL');
    else {
      const who = filter.assignee === 'me' ? actingUser(context.tenant) : filter.assignee;
      where.push(who !== null && z.uuid().safeParse(who).success ? `c.assignee_id = ${add(who)}` : 'FALSE');
    }
  }
  where.push(filter.status !== undefined ? `c.status = ${add(filter.status)}` : "c.status <> 'spam'");
  if (filter.starred !== undefined) where.push(`c.starred = ${add(filter.starred)}`);
  if (filter.openTicket !== undefined) {
    const open = `EXISTS (SELECT 1 FROM tickets t JOIN records tr ON tr.sub_account_id = t.sub_account_id AND tr.account_id = t.account_id AND tr.id = t.id
      WHERE t.sub_account_id = c.sub_account_id AND t.account_id = c.account_id AND t.conversation_id = c.id AND t.status IN ('open', 'waiting') AND tr.deleted_at IS NULL)`;
    where.push(filter.openTicket ? open : `NOT ${open}`);
  }
  for (const tag of filter.tags ?? []) {
    where.push(`EXISTS (SELECT 1 FROM record_tags rt JOIN tags tg ON tg.sub_account_id = rt.sub_account_id AND tg.account_id = rt.account_id AND tg.id = rt.tag_id
      WHERE rt.sub_account_id = c.sub_account_id AND rt.account_id = c.account_id AND rt.record_id = c.contact_id AND lower(tg.name) = lower(${add(tag)}) AND tg.deleted_at IS NULL)`);
  }
  if (filter.followed !== undefined) {
    const me = actingUser(context.tenant);
    const follows = me === null ? 'FALSE' : `EXISTS (SELECT 1 FROM record_followers ff WHERE ff.sub_account_id = c.sub_account_id AND ff.account_id = c.account_id AND ff.record_id = c.contact_id AND ff.user_id = ${add(me)})`;
    where.push(filter.followed ? follows : `NOT ${follows}`);
  }
  if (filter.sla !== undefined) {
    const waiting = `(${WAITING_SINCE_SQL})`;
    if (filter.sla === 'waiting') where.push(`${waiting} IS NOT NULL`);
    else {
      const now = `${add(new Date(context.now()).toISOString())}::timestamptz`;
      const overdue = `${waiting} <= ${now} - make_interval(mins => ${OVERDUE_MINUTES_SQL})`;
      where.push(filter.sla === 'overdue' ? overdue : `${waiting} <= ${now} - make_interval(mins => ${DUE_SOON_MINUTES_SQL}) AND NOT coalesce(${overdue}, false)`);
    }
  }
  if (filter.lastDirection !== undefined) {
    where.push(`(SELECT m.direction FROM messages m WHERE m.sub_account_id = c.sub_account_id AND m.account_id = c.account_id AND m.conversation_id = c.id
      AND m.direction <> 'internal' AND m.status NOT IN ('scheduled', 'cancelled', 'blocked', 'failed') AND coalesce(m.author_kind, '') <> 'live-chat' AND NOT (m.mailbox_id IS NOT NULL AND m.author_kind IS NULL) ORDER BY m.at DESC, m.id DESC LIMIT 1) = ${add(filter.lastDirection)}`);
  }
  if (filter.lastActivityAfter !== undefined) where.push(`c.last_activity_at > ${add(filter.lastActivityAfter)}`);
  if (filter.lastActivityBefore !== undefined) where.push(`c.last_activity_at < ${add(filter.lastActivityBefore)}`);
  return where.join(' AND ');
}

export async function countFilter(db: ClientBase, place: Place, context: ToolContext, filter: ConversationFilter, trash = false): Promise<{ count: number; unread: number }> {
  await noJit(db);
  const params: unknown[] = [place.subAccountId, place.accountId];
  const where = await filterSql(filter, context, place, params, trash);
  const unread = unreadSqlFrom(await messageSightSql(context, place, params));
  const row = await one<{ count: string; unread: string }>(db, `SELECT count(*) AS count, count(*) FILTER (WHERE ${unread}) AS unread FROM conversations c WHERE ${where}`, params);
  return { count: Number(row?.count ?? 0), unread: Number(row?.unread ?? 0) };
}

export async function unreadCount(db: ClientBase, place: Place, context: ToolContext, filter: ConversationFilter): Promise<number> {
  if (filter.unread === false) return 0;
  const rest: ConversationFilter = { ...filter };
  delete rest.unread;
  if (filterIsEmpty(rest)) return (await inboxTotals(db, place, context)).unread;
  await noJit(db);
  const params: unknown[] = [place.subAccountId, place.accountId];
  const where = await filterSql(rest, context, place, params);
  const synced = syncedUnreadFrom(await messageSightSql(context, place, params));
  const row = await one<{ n: string }>(
    db,
    `SELECT ((SELECT count(*) FROM conversations c WHERE ${where} AND c.unread_count > 0)
           + (SELECT count(*) FROM conversations c WHERE ${where} AND c.unread_count = 0 AND c.id IN (${synced})))::text AS n`,
    params,
  );
  return Number(row?.n ?? 0);
}

export function filterIsEmpty(filter: ConversationFilter): boolean {
  return Object.values(filter).every((value) => value === undefined || (Array.isArray(value) && value.length === 0));
}

export async function inboxTotals(db: ClientBase, place: Place, context: ToolContext): Promise<{ count: number; unread: number }> {
  if (context.visibility.onlyAssigned) return countFilter(db, place, context, {});
  await noJit(db);
  const params: unknown[] = [place.subAccountId, place.accountId];
  const where = await filterSql({}, context, place, params);
  const sight = await messageSightSql(context, place, params);
  const live = visibleSql('c.contact_id', context.visibility, params);
  const shown = "c.deleted_at IS NULL AND c.status <> 'spam' AND c.last_message_id IS NOT NULL";
  const row = await one<{ count: string; unread: string }>(
    db,
    `WITH kept AS (
       SELECT coalesce(sum(n.shown), 0) AS shown, coalesce(sum(n.unread), 0) AS unread FROM conversation_counts n WHERE n.sub_account_id = $1 AND n.account_id = $2
     ), trashed AS (
       SELECT count(*) AS shown, count(*) FILTER (WHERE c.unread_count > 0) AS unread
       FROM records vr JOIN conversations c ON c.sub_account_id = vr.sub_account_id AND c.account_id = vr.account_id AND c.contact_id = vr.id
       WHERE vr.sub_account_id = $1 AND vr.account_id = $2 AND vr.deleted_at IS NOT NULL AND ${shown}
     ), synced AS (
       SELECT count(*) AS unread
       FROM (SELECT DISTINCT s0.conversation_id FROM (${syncedUnreadFrom(sight)}) s0) s
       JOIN conversations c ON c.sub_account_id = $1 AND c.account_id = $2 AND c.id = s.conversation_id
       WHERE ${shown} AND c.unread_count = 0 AND ${live}
     ), rest AS (
       SELECT count(*) AS shown, count(*) FILTER (WHERE ${unreadSqlFrom(sight)}) AS unread FROM conversations c WHERE ${where} AND c.last_message_id IS NULL
     )
     SELECT (k.shown - t.shown + r.shown)::text AS count, (k.unread - t.unread + s.unread + r.unread)::text AS unread FROM kept k, trashed t, synced s, rest r`,
    params,
  );
  return { count: Number(row?.count ?? 0), unread: Number(row?.unread ?? 0) };
}

export async function noJit(db: ClientBase): Promise<void> {
  await db.query('SET LOCAL jit = off');
}
