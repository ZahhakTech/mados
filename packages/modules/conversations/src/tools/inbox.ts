// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { WAITING_SINCE_SQL } from '../waiting.ts';
import {
  AGENT_BULK_LIMIT,
  EXAMPLE_ID,
  Id,
  actingUser,
  addOwnedFile,
  dbOf,
  findRecords,
  lockRecords,
  holdsJson,
  invalid,
  jsonParam,
  loadFields,
  mayDo,
  notFound,
  one,
  placeOf,
  recordLines,
  recordTool,
  requireStaff,
  roleOf,
  rows,
  saveStates,
  stateOf,
  kept,
  toCsv,
  type Place,
} from '@mados/record-core';
import { DueEvent, cancelEvents, scheduleEvent, takeDue } from '@mados/engine';
import { allows } from '@mados/roles';
import { SEARCHED_SQL, messageCandidates } from '../search.ts';
import { INTERNAL_AGENTS, NeedsPerson, notByAPerson, queryBoolean, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { hiddenAddresses } from '@mados/shared';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { callTool, contactsWith } from '../calls.ts';
import { exportPdf, type ExportedConversation } from '../export-pdf.ts';
import { SandboxRefusal } from '@mados/pages';
import type { Deps } from '../deps.ts';
import { CONVERSATION, changeObject, type Row, str } from '../objects.ts';
import { ChannelKind, Conversation, ConversationFilter, EntryChannel, Instant, LocalDate, View } from '../schemas.ts';
import { countFilter, filterIsEmpty, filterSql, inboxTotals, noJit } from '../filter.ts';
import { MODULE, conversationOut, conversationsOut, messageSightSql, messagesOut, newestHolder, syncedSeen, visibleConversation, visibleSql } from '../store.ts';
import { viewsFor } from './views.ts';
import { SPAM_DND, widgetOf } from '../widget.ts';

const MAX_PAGE = 100;
const TRASH_DAYS = 30;
const AGENT_DELETE_LIMIT = 100;

const SNOOZE_KEY = (id: string) => `conversation-snooze:${id}`;
const SNOOZE_EVENT = 'conversations.snooze-ended';
const SNOOZE_TOOL = 'conversations.snooze.end';

export async function keepSnooze(db: ClientBase, row: Row, now: number): Promise<void> {
  const until = row['snoozed_until'] as Date | string | null;
  if (row['status'] !== 'snoozed' || until === null) {
    await cancelEvents(db, SNOOZE_KEY(row.id));
    return;
  }
  const at = new Date(until);
  await scheduleEvent(db, { key: SNOOZE_KEY(row.id), type: SNOOZE_EVENT, data: { conversationId: row.id, until: at.toISOString() }, at, now, tool: SNOOZE_TOOL });
}

async function many(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[], options: { trash?: boolean } = {}): Promise<Row[]> {
  const out: Row[] = [];
  for (const id of [...new Set(ids)].sort()) out.push(await visibleConversation(context, db, place, id, { lock: true, trash: true }));
  const byId = new Map(out.map((r) => [r.id, r]));
  const ordered = ids.map((id) => byId.get(id) as Row);
  if (!options.trash) {
    ordered.forEach((row, i) => {
      if (row['deleted_at'] !== null) throw invalid(`ids.${i}`, 'This conversation is in the trash; restore it first.');
    });
  }
  return ordered;
}

async function setRead(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[], read: boolean, now: number): Promise<{ rows: Row[]; changed: boolean }> {
  const rowsIn = await many(context, db, place, ids, { trash: true });
  const synced = await syncedSeen(context, db, place, rowsIn.map((row) => row.id));
  const out: Row[] = [];
  let changes = 0;
  for (const row of rowsIn) {
    const unread = Number(row['unread_count']) + (synced.get(row.id)?.unread ?? 0);
    if (read ? unread === 0 : unread > 0) {
      out.push(row);
      continue;
    }
    out.push(await changeObject(context, db, place, CONVERSATION, row, read ? { unread_count: 0, read_at: new Date(now).toISOString() } : { unread_count: 1 }));
    changes++;
  }
  return { rows: out, changed: changes > 0 };
}

export function inboxTools(deps: Deps): AnyTool[] {
  const list = recordTool({
    name: 'conversations.list',
    title: 'Open the inbox',
    description:
      "Use this to see the inbox: the Sub-account's conversations on every Channel, newest activity first, each with its Contact, last message and unread count. Read one with conversations_messages_list.",
    input: z.object({
      filter: jsonParam(ConversationFilter).optional(),
      viewId: Id.optional(),
      trash: queryBoolean().optional(),
      sort: z.enum(['newest', 'oldest', 'waiting']).optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).optional(),
    }),
    output: z.object({ conversations: z.array(Conversation), count: z.number().int().nonnegative(), unreadTotal: z.number().int().nonnegative(), views: z.array(View), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    needs: [{ action: 'delete', for: 'the trash', when: (input) => input.trash === true }],
    examples: [{}, { filter: { unread: true, channel: 'sms' }, limit: 20 }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const limit = input.limit ?? 50;
      if (limit > MAX_PAGE) throw invalid('limit', `A page holds at most ${MAX_PAGE} conversations; ask for ${MAX_PAGE} or fewer and follow the cursor.`);
      const trash = input.trash === true;
      let filter: ConversationFilter = input.filter ?? {};
      if (filter.channelAccountId !== undefined) {
        const found = await one(db, 'SELECT 1 FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [
          place.subAccountId,
          place.accountId,
          filter.channelAccountId,
        ]);
        if (!found) throw invalid('filter.channelAccountId', 'That Channel account was not found in this Sub-account.');
      }
      const views = await viewsFor(context, db, place);
      if (input.viewId !== undefined) {
        const view = views.find((v) => v.id === input.viewId);
        if (!view) throw notFound();
        filter = { ...view.filter, ...filter };
      }
      const offset = input.cursor === undefined ? 0 : Number.parseInt(input.cursor, 10);
      if (!Number.isInteger(offset) || offset < 0) throw invalid('cursor', 'This cursor is not valid; ask for the first page again.');
      const params: unknown[] = [place.subAccountId, place.accountId];
      const where = await filterSql(filter, context, place, params, trash);
      await noJit(db);
      const me = actingUser(context.tenant);
      const whole = await inboxTotals(db, place, context);
      const plain = filterIsEmpty(filter);
      let found: Row[];
      let count: number;
      if (input.sort === 'waiting') {
        const waiting = await rows<Row & { total: string }>(
          db,
          `SELECT c.*, count(*) OVER () AS total FROM conversations c WHERE ${where} ORDER BY ${WAITING_SINCE_SQL} ASC NULLS LAST, c.last_activity_at DESC, c.id DESC LIMIT ${limit} OFFSET ${offset}`,
          params,
        );
        found = waiting;
        count = waiting[0] ? Number(waiting[0].total) : offset === 0 ? 0 : (await countFilter(db, place, context, filter, trash)).count;
      } else if (input.sort === 'oldest') {
        let at = 'c.last_activity_at';
        let own = '';
        if (me !== null) {
          params.push(me);
          own = `LEFT JOIN conversation_private_activity v ON v.sub_account_id = c.sub_account_id AND v.account_id = c.account_id AND v.conversation_id = c.id AND v.user_id = $${params.length}`;
          at = 'greatest(c.last_activity_at, coalesce(v.at, c.last_activity_at))';
        }
        const oldest = await rows<Row & { total: string }>(db, `SELECT c.*, count(*) OVER () AS total FROM conversations c ${own} WHERE ${where} ORDER BY ${at} ASC, c.id ASC LIMIT ${limit} OFFSET ${offset}`, params);
        found = oldest;
        count = oldest[0] ? Number(oldest[0].total) : offset === 0 ? 0 : (await countFilter(db, place, context, filter, trash)).count;
      } else if (me === null && plain && !trash) {
        found = await rows<Row>(db, `SELECT c.* FROM conversations c WHERE ${where} ORDER BY c.last_activity_at DESC, c.id DESC LIMIT ${limit} OFFSET ${offset}`, params);
        count = whole.count;
      } else if (me === null) {
        const shared = await rows<Row & { total: string }>(
          db,
          `SELECT c.*, count(*) OVER () AS total FROM conversations c WHERE ${where} ORDER BY c.last_activity_at DESC, c.id DESC LIMIT ${limit} OFFSET ${offset}`,
          params,
        );
        found = shared;
        count = shared[0] ? Number(shared[0].total) : offset === 0 ? 0 : (await countFilter(db, place, context, filter, trash)).count;
      } else {
        params.push(me);
        const mine = `$${params.length}`;
        const top = offset + limit;
        found = await rows<Row>(
          db,
          `WITH shared AS (
             SELECT c.id, c.last_activity_at AS at FROM conversations c WHERE ${where} ORDER BY c.last_activity_at DESC, c.id DESC LIMIT ${top}
           ), own AS (
             SELECT c.id, greatest(c.last_activity_at, v.at) AS at
             FROM (SELECT conversation_id, at FROM conversation_private_activity WHERE sub_account_id = $1 AND account_id = $2 AND user_id = ${mine}
                   ORDER BY at DESC, conversation_id DESC) v
             -- One lookup per row in that order, stopping at the top: LIMIT 1 keeps it a lookup.
             CROSS JOIN LATERAL (SELECT c.id, c.last_activity_at FROM conversations c WHERE c.id = v.conversation_id AND ${where} LIMIT 1) c
             ORDER BY v.at DESC, v.conversation_id DESC LIMIT ${top}
           ), page AS (
             SELECT id, max(at) AS at FROM (SELECT id, at FROM shared UNION ALL SELECT id, at FROM own) x GROUP BY id ORDER BY max(at) DESC, id DESC LIMIT ${limit} OFFSET ${offset}
           )
           SELECT c.* FROM page JOIN conversations c ON c.sub_account_id = $1 AND c.account_id = $2 AND c.id = page.id ORDER BY page.at DESC, c.id DESC`,
          params,
        );
        count = plain && !trash ? whole.count : (await countFilter(db, place, context, filter, trash)).count;
      }
      const unreadTotal = whole.unread;
      return {
        conversations: await conversationsOut(context, db, place, found),
        count,
        unreadTotal,
        views,
        cursor: offset + found.length < count && found.length > 0 ? str(offset + found.length) : null,
      };
    },
  });

  const get = recordTool({
    name: 'conversations.get',
    title: 'Open a conversation',
    description: 'Use this to open one conversation (id from conversations_list): its Contact, Channel, last message and open Ticket. Opening it marks it read for everyone unless markRead is false.',
    input: z.object({ id: Id, markRead: queryBoolean().optional() }),
    output: Conversation,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID, markRead: false }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await visibleConversation(context, db, place, input.id);
      const syncedUnread = (await syncedSeen(context, db, place, [row.id])).get(row.id)?.unread ?? 0;
      const read = new Date(deps.now());
      if (input.markRead === false || (Number(row['unread_count']) === 0 && syncedUnread === 0) || row['deleted_at'] !== null) return conversationOut(context, db, place, row);
      context.keep(async (client) => {
        await client.query('UPDATE conversations SET unread_count = 0, read_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
          place.subAccountId,
          place.accountId,
          row.id,
          read,
        ]);
      });
      return conversationOut(context, db, place, { ...row, unread_count: 0, read_at: read });
    },
  });

  const update = recordTool({
    name: 'conversations.update',
    title: 'Close, reopen, snooze or star a conversation',
    description: 'Closes or reopens a conversation, snoozes it until a time (it comes back unread then, or as soon as the Contact writes), or stars it. snoozeUntil null ends a snooze.',
    input: z.object({ id: Id, status: z.enum(['open', 'closed']).optional(), snoozeUntil: Instant.nullable().optional(), starred: z.boolean().optional() }),
    output: Conversation,
    tables: ['conversations'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, status: 'closed' }, { id: EXAMPLE_ID, starred: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await visibleConversation(context, db, place, input.id, { lock: true });
      const set: Record<string, unknown> = {};
      if (input.status !== undefined) {
        set['status'] = input.status;
        set['snoozed_until'] = null;
        if (row['status'] === 'spam') set['status_before_spam'] = null;
      }
      if (input.snoozeUntil !== undefined) {
        if (input.snoozeUntil === null) {
          set['snoozed_until'] = null;
          if (row['status'] === 'snoozed' && input.status === undefined) set['status'] = 'open';
        } else {
          if (new Date(input.snoozeUntil).getTime() <= deps.now()) throw invalid('snoozeUntil', 'A snooze must end in the future.');
          set['snoozed_until'] = input.snoozeUntil;
          set['status'] = 'snoozed';
        }
      }
      if (input.starred !== undefined) set['starred'] = input.starred;
      const same = Object.entries(set).every(([column, value]) => {
        const now = row[column];
        return (now instanceof Date ? now.toISOString() : now) === (value === null ? null : value instanceof Date ? value.toISOString() : value === undefined ? undefined : (column === 'snoozed_until' ? new Date(str(value)).toISOString() : value));
      });
      if (Object.keys(set).length === 0 || same) return kept(context, await conversationOut(context, db, place, row));
      const after = await changeObject(context, db, place, CONVERSATION, row, set);
      await keepSnooze(db, after, deps.now());
      context.activity.event({ type: 'conversations.updated', schemaVersion: 1, data: { conversationId: row.id, status: str(after['status']), starred: Boolean(after['starred']) } });
      return conversationOut(context, db, place, after);
    },
  });

  const snoozeEnd = recordTool({
    name: SNOOZE_TOOL,
    title: "End a conversation's snooze",
    description:
      "For the platform's timers only: at a snooze's end, the conversation comes back open, unread and at the top of the inbox, unless it was woken, closed or snoozed again since.",
    input: DueEvent,
    output: z.object({ conversationId: Id.nullable(), status: z.string().nullable() }),
    tables: ['conversations'],
    actionClass: 'irreversible',
    undo: { none: 'A snooze that ended stays ended; snooze the conversation again.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'edit' },
    examples: [{ eventId: EXAMPLE_ID, type: SNOOZE_EVENT, recordKind: null, recordId: null, data: { conversationId: EXAMPLE_ID, until: '2027-01-18T09:00:00.000Z' }, activityId: null, occurredAt: '2027-01-18T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const id = typeof input.data['conversationId'] === 'string' ? input.data['conversationId'] : null;
      const until = typeof input.data['until'] === 'string' ? Date.parse(input.data['until']) : Number.NaN;
      const none = () => kept(context, { conversationId: null, status: null });
      if (!(await takeDue(db, input.eventId))) return none();
      if (id === null || !/^[0-9a-f-]{36}$/i.test(id)) return none();
      const row = await one<Row>(db, 'SELECT * FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
      const snoozedUntil = row?.['snoozed_until'] as Date | null | undefined;
      if (!row || row['deleted_at'] !== null || row['status'] !== 'snoozed' || !snoozedUntil || new Date(snoozedUntil).getTime() !== until) return none();
      const after = await changeObject(context, db, place, CONVERSATION, row, {
        status: 'open',
        snoozed_until: null,
        unread_count: Math.max(1, Number(row['unread_count'])),
        last_activity_at: new Date(Math.max(deps.now(), until)).toISOString(),
      });
      context.activity.event({ type: 'conversations.updated', schemaVersion: 1, data: { conversationId: row.id, status: str(after['status']), starred: Boolean(after['starred']) } });
      return { conversationId: row.id, status: str(after['status']) };
    },
  });

  const Many = z.object({ ids: z.array(Id).min(1).max(500) });
  const ManyOut = z.object({ conversations: z.array(Conversation) });

  const markRead = recordTool({
    name: 'conversations.mark-read',
    title: 'Mark conversations read',
    description: 'Marks one or many conversations read for everyone in the Sub-account, as one change that can be undone.',
    input: Many,
    output: ManyOut,
    tables: ['conversations'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const done = await setRead(context, db, place, input.ids, true, deps.now());
      const out = { conversations: await conversationsOut(context, db, place, done.rows) };
      return done.changed ? out : kept(context, out);
    },
  });

  const markUnread = recordTool({
    name: 'conversations.mark-unread',
    title: 'Mark conversations unread',
    description: 'Marks one or many conversations unread for everyone in the Sub-account, as one change that can be undone.',
    input: Many,
    output: ManyOut,
    tables: ['conversations'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const done = await setRead(context, db, place, input.ids, false, deps.now());
      const out = { conversations: await conversationsOut(context, db, place, done.rows) };
      return done.changed ? out : kept(context, out);
    },
  });

  const markSpam = recordTool({
    name: 'conversations.mark-spam',
    title: 'Mark a conversation as spam',
    description:
      "Moves a conversation to the spam view. Later messages from the sender go there too, with no Notification and no inbound event. It is not a consent withdrawal: the Contact stays, and messages to them still go. A live chat whose chat widget has spam protection on with a Do Not Disturb action also turns on the Contact's Do Not Disturb for texts, email or both, as that action says (contacts.dnd.set, part of this call), when the caller's Role may edit Contacts; without that right the conversation is still marked spam and Do Not Disturb is left as it is. Undo puts both back.",
    input: z.object({ id: Id }),
    output: Conversation,
    tables: ['conversations'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    includes: ['contacts.dnd.set'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await visibleConversation(context, db, place, input.id, { lock: true });
      if (row['status'] === 'spam') return kept(context, await conversationOut(context, db, place, row));
      const after = await changeObject(context, db, place, CONVERSATION, row, { status: 'spam', status_before_spam: row['status'], snoozed_until: null });
      await chatSpamDnd(context, db, place, row);
      return conversationOut(context, db, place, after);
    },
  });

  const chatSpamDnd = async (context: ToolContext, db: ClientBase, place: Place, row: Row): Promise<void> => {
    if (row['channel'] !== 'live-chat' || row['channel_account_id'] === null || row['contact_id'] === null) return;
    const widget = await one<Row>(db, "SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND channel = 'live-chat'", [place.subAccountId, place.accountId, str(row['channel_account_id'])]);
    if (!widget) return;
    const settings = widgetOf(widget);
    const channels = settings.spam ? [...SPAM_DND[settings.spamAction]] : [];
    if (channels.length === 0 || !(await mayDo(context, place, 'contacts', 'edit'))) return;
    const set = await callTool(context, 'contacts.dnd.set', { id: str(row['contact_id']), channels, on: true });
    if (!set.ok && set.error.code !== 'not_found' && set.error.code !== 'forbidden') throw new ToolError(set.error);
  };

  const markNotSpam = recordTool({
    name: 'conversations.mark-not-spam',
    title: 'Mark a conversation not spam',
    description: 'Brings a conversation back from the spam view, with everything that arrived meanwhile.',
    input: z.object({ id: Id }),
    output: Conversation,
    tables: ['conversations'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await visibleConversation(context, db, place, input.id, { lock: true });
      if (row['status'] !== 'spam') return kept(context, await conversationOut(context, db, place, row));
      const back = row['status_before_spam'] === 'closed' ? 'closed' : 'open';
      const after = await changeObject(context, db, place, CONVERSATION, row, { status: back, status_before_spam: null });
      return conversationOut(context, db, place, after);
    },
  });

  const remove = recordTool({
    name: 'conversations.delete',
    title: 'Delete conversations',
    description:
      'Moves conversations to the trash for 30 days, with their messages, comments and files; restore them from there. The Contact stays, and a new message from them starts a new conversation. An internal agent deleting more than 20 in one call, or 100 in 30 days, waits for a person.',
    input: Many,
    output: ManyOut,
    tables: ['conversations'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    sensitive: { kind: 'bulk-delete', appliesTo: (input) => input.ids.length > AGENT_BULK_LIMIT },
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const all = await many(context, db, place, input.ids, { trash: true });
      const found = all.filter((row) => row['deleted_at'] === null);
      if (found.length === 0) return kept(context, { conversations: await conversationsOut(context, db, place, all) });
      if (notByAPerson(context) && context.approved !== true) {
        const sponsor = context.tenant.principal.onBehalfOf ?? context.tenant.principal.id;
        const past = await one<{ n: string }>(
          db,
          `SELECT count(*) AS n FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
           WHERE e.account_id = $1 AND e.sub_account_id = $2 AND e.action = 'conversations.delete' AND e.principal_kind = ANY ($3::text[])
             AND coalesce(e.on_behalf_of::text, e.principal_id) = $4 AND e.at > now() - interval '30 days' AND l.record_kind = 'conversation'`,
          [place.accountId, place.subAccountId, [...INTERNAL_AGENTS], sponsor],
        );
        if (Number(past?.n ?? 0) + found.length > AGENT_DELETE_LIMIT) {
          throw new NeedsPerson('bulk-delete', `Deleting these would take this agent past ${AGENT_DELETE_LIMIT} conversations in 30 days, so a person must approve.`);
        }
      }
      const at = new Date(deps.now()).toISOString();
      const out: Row[] = [];
      for (const row of all) out.push(row['deleted_at'] === null ? await changeObject(context, db, place, CONVERSATION, row, { deleted_at: at }) : row);
      return { conversations: await conversationsOut(context, db, place, out) };
    },
  });

  const restore = recordTool({
    name: 'conversations.restore',
    title: 'Restore a conversation',
    description: 'Brings a conversation back from the trash, within 30 days, with its messages, comments and files.',
    input: z.object({ id: Id }),
    output: Conversation,
    tables: ['conversations'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await visibleConversation(context, db, place, input.id, { lock: true, trash: true });
      const deleted = row['deleted_at'] as Date | null;
      if (deleted === null) return kept(context, await conversationOut(context, db, place, row));
      if (deps.now() - deleted.getTime() > TRASH_DAYS * 86_400_000) throw invalid('id', `This conversation is no longer in the trash: it was deleted more than ${TRASH_DAYS} days ago.`);
      const after = await changeObject(context, db, place, CONVERSATION, row, { deleted_at: null });
      return conversationOut(context, db, place, after);
    },
  });

  const assign = recordTool({
    name: 'conversations.assign',
    title: 'Assign a conversation',
    description:
      "Assigns a conversation to one User, or to nobody. The assignee gets a Notification and follows the Contact, so a User limited to their own Records still sees it; the Contact's owner stays. Only Users who reach the Sub-account and may view Conversations can be assigned.",
    input: z.object({ id: Id, assigneeId: Id.nullable() }),
    output: Conversation,
    tables: ['conversations', 'record_state', 'record_followers'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, assigneeId: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let row = await visibleConversation(context, db, place, input.id, { lock: input.assigneeId === null });
      if (input.assigneeId !== null) {
        for (let tries = 0; tries < 3; tries++) {
          const contactId = str(row['contact_id']);
          await lockRecords(db, place, [contactId]);
          row = await visibleConversation(context, db, place, input.id, { lock: true });
          if (row['contact_id'] === contactId) break;
        }
      }
      if ((row['assignee_id'] ?? null) === input.assigneeId) return kept(context, await conversationOut(context, db, place, row));
      if (input.assigneeId !== null) {
        const name = await requireStaff(db, place, input.assigneeId, 'assigneeId');
        const role = await roleOf(db, place, input.assigneeId);
        if (!role || !allows(role, MODULE, 'view')) throw invalid('assigneeId', `${name} may not view Conversations, so they cannot be assigned one.`);
        const contactId = str(row['contact_id']);
        const record = (await findRecords(db, place, [contactId], { lock: true })).get(contactId);
        if (record && !record.followerIds.includes(input.assigneeId)) {
          const lines = await saveStates(db, place, [{ record, next: { ...stateOf(record), followerIds: [...record.followerIds, input.assigneeId].sort() } }], (kind) => loadFields(db, place, kind));
          recordLines(context, lines);
        }
      }
      const after = await changeObject(context, db, place, CONVERSATION, row, { assignee_id: input.assigneeId });
      context.activity.event({
        type: 'conversations.assigned',
        schemaVersion: 1,
        recordKind: 'contact',
        recordId: str(row['contact_id']),
        data: {
          conversationId: row.id,
          assigneeId: input.assigneeId,
          assignedBy: actingUser(context.tenant),
          notify: { userIds: input.assigneeId !== null && input.assigneeId !== actingUser(context.tenant) ? [input.assigneeId] : [], kind: 'record.assigned', title: 'A conversation was assigned to you', recordId: row.id },
        },
      });
      return conversationOut(context, db, place, after);
    },
  });

  const search = recordTool({
    name: 'conversations.search',
    title: 'Search messages',
    description:
      "Searches message text, and the transcripts of calls and voicemails, across the conversations the caller may see, forgiving a typo, newest first, optionally on one Channel and between two times. Each hit names its message (or call entry) and conversation.",
    input: z.object({
      q: z.string(),
      channel: ChannelKind.optional(),
      from: Instant.optional(),
      to: Instant.optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    }),
    output: z.object({
      hits: z.array(z.object({ messageId: Id, conversationId: Id, contactId: Id, channel: EntryChannel, snippet: z.string(), at: Instant })),
      count: z.number().int().nonnegative(),
      cursor: z.string().nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ q: 'invoice' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const words = input.q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 0);
      if (words.length === 0) throw invalid('q', 'A search needs a query: type a word to look for.');
      const params: unknown[] = [place.subAccountId, place.accountId];
      const add = (value: unknown) => {
        params.push(value);
        return `$${params.length}`;
      };
      if (!deps.search) throw new Error('conversations.search needs the text index (createConversations search), which this composition does not give');
      const candidates = await messageCandidates(deps.search, place.subAccountId, input.q, {
        ...(input.channel === undefined ? {} : { channel: input.channel }),
        ...(input.from === undefined ? {} : { from: input.from }),
        ...(input.to === undefined ? {} : { to: input.to }),
      });
      const where = [
        'm.sub_account_id = $1',
        'm.account_id = $2',
        SEARCHED_SQL,
        'm.deleted_at IS NULL',
        'c.deleted_at IS NULL',
        visibleSql('m.contact_id', context.visibility, params),
        await messageSightSql(context, place, params),
        `m.id = ANY (${add(candidates)}::uuid[])`,
        ...(input.channel !== undefined ? [`m.channel = ${add(input.channel)}`] : []),
        ...(input.from !== undefined ? [`m.at >= ${add(input.from)}`] : []),
        ...(input.to !== undefined ? [`m.at <= ${add(input.to)}`] : []),
      ];
      const found = await rows<{ id: string; conversation_id: string; contact_id: string; channel: string; body: string; subject: string | null; at: Date }>(
        db,
        `SELECT m.id, m.conversation_id, m.contact_id, m.channel, m.body, m.subject, m.at FROM messages m
         JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.account_id = m.account_id AND c.id = m.conversation_id
         WHERE ${where.join(' AND ')} ORDER BY m.at DESC, m.id DESC`,
        params,
      );
      const hits = found.filter((m) => {
        const tokens = `${m.subject ?? ''} ${m.body}`.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
        return words.every((word) => tokens.some((token) => token.includes(word) || distance(token, word) <= (word.length <= 4 ? 1 : 2)));
      });
      const limit = input.limit ?? 20;
      const offset = input.cursor === undefined ? 0 : Number.parseInt(input.cursor, 10);
      if (!Number.isInteger(offset) || offset < 0) throw invalid('cursor', 'This cursor is not valid; search again.');
      const page = hits.slice(offset, offset + limit);
      return {
        hits: page.map((m) => ({ messageId: m.id, conversationId: m.conversation_id, contactId: m.contact_id, channel: m.channel, snippet: snippetOf(m.body, words), at: m.at.toISOString() })),
        count: hits.length,
        cursor: offset + page.length < hits.length ? str(offset + page.length) : null,
      };
    },
  });

  const exportTool = recordTool({
    name: 'conversations.export',
    title: 'Export conversations',
    description:
      'Exports conversations, with their messages, call entries and a list of their files, as a PDF or a CSV, holding only what the caller may see, shared through a short-lived link. Exporting more than 20 at once is a bulk export: an internal agent waits for a person.',
    input: z.object({ conversationIds: z.array(Id).min(1).max(1000), format: z.enum(['pdf', 'csv']), from: LocalDate.optional(), to: LocalDate.optional() }),
    output: z.object({ fileId: Id, url: z.url(), expiresAt: Instant, entryCount: z.number().int().nonnegative() }),
    tables: ['owned_files', 'record_file_blobs', 'conversation_exports'],
    actionClass: 'irreversible',
    undo: { none: 'An export is a disclosure: what was shared cannot be taken back.' },
    permission: { module: MODULE, action: 'export' },
    includes: ['records.files.link'],
    sensitive: { kind: 'bulk-export', appliesTo: (input) => input.conversationIds.length > AGENT_BULK_LIMIT },
    examples: [{ conversationIds: [EXAMPLE_ID], format: 'csv' }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.from !== undefined && input.to !== undefined && input.to < input.from) throw invalid('to', `The range ends (${input.to}) before it starts (${input.from}).`);
      const lines: string[][] = [['conversation', 'at', 'direction', 'kind', 'channel', 'from', 'to', 'status', 'text', 'files']];
      const read: ExportedConversation[] = [];
      let entries = 0;
      for (const id of input.conversationIds) {
        const conversation = await visibleConversation(context, db, place, id);
        const params: unknown[] = [place.subAccountId, place.accountId, conversation.id, input.from ?? null, input.to ?? null];
        const sight = await messageSightSql(context, place, params);
        const found = await rows<Row>(
          db,
          `SELECT m.* FROM messages m WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.conversation_id = $3 AND m.deleted_at IS NULL AND NOT (m.kind = 'comment' AND m.direction = 'internal')
             AND ($4::date IS NULL OR m.at >= $4::date) AND ($5::date IS NULL OR m.at < $5::date + 1) AND ${sight} ORDER BY m.at, m.id`,
          params,
        );
        const messages = await messagesOut(db, place, found, context);
        read.push({ contactId: str(conversation['contact_id']), messages });
        for (const m of messages) {
          entries++;
          if (input.format === 'csv') {
            lines.push([
              conversation.id,
              m.at,
              m.direction,
              m.kind,
              m.channel,
              m.from ?? '',
              m.to.join(' '),
              m.status,
              m.call ? `${m.call.direction} call, ${m.call.result}${m.call.durationSeconds !== null ? `, ${m.call.durationSeconds} s` : ''}` : m.body,
              m.attachments.map((a) => a.fileName).join('; '),
            ]);
          }
        }
      }
      let content: Buffer;
      let name = `conversations-${new Date(deps.now()).toISOString().slice(0, 10)}.csv`;
      if (input.format === 'csv') content = Buffer.from(toCsv(lines), 'utf8');
      else {
        try {
          const pdf = await exportPdf(context, { conversations: read, from: input.from, to: input.to, now: deps.now(), owner: place.subAccountId });
          content = pdf.bytes;
          name = pdf.name;
        } catch (error) {
          if (error instanceof SandboxRefusal) throw invalid('conversationIds', `${error.message} Export fewer conversations or a shorter date range, or export a CSV.`);
          throw error;
        }
        db = dbOf(context);
      }
      const exportId = uuidv7();
      const file = await addOwnedFile(db, place, deps.files, {
        ownerKind: EXPORT_OWNER,
        ownerId: exportId,
        name,
        contentType: input.format === 'csv' ? 'text/csv' : 'application/pdf',
        content,
        createdBy: { kind: context.tenant.principal.kind, id: context.tenant.principal.id },
      });
      const hidden = hiddenAddresses(context.visibility.hiddenFields);
      const holds = holdsJson({ fields: { contact: [...(hidden.email ? [] : ['email']), ...(hidden.phone ? [] : ['phone'])] } });
      await db.query(
        `INSERT INTO conversation_exports (sub_account_id, account_id, id, file_id, format, holds, created_by_kind, created_by_id, created_for)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [place.subAccountId, place.accountId, exportId, file.id, input.format, JSON.stringify(holds), context.tenant.principal.kind, context.tenant.principal.id, actingUser(context.tenant)],
      );
      context.activity.event({ type: 'conversations.exported', schemaVersion: 1, data: { fileId: file.id, conversationIds: input.conversationIds, format: input.format, entryCount: entries } });
      const link = await callTool(context, 'records.files.link', { fileId: file.id });
      if (!link.ok) throw new ToolError(link.error);
      const { url, expiresAt } = link.data as { url: string; expiresAt: string };
      return { fileId: file.id, url, expiresAt, entryCount: entries };
    },
  });

  const senderFind = recordTool({
    name: 'conversations.senders.find',
    title: 'Find the Contact a phone writes as',
    description:
      "The Contact a text from this phone is filed under: the one Contact holding it, or of several, the one whose conversation is newest. Null when none holds it. The phone module asks it for a call ringing in, so the call goes where the person's texts go; it runs only inside the carrier's events and changes nothing.",
    input: z.object({ phone: z.string().trim().min(1).max(32) }),
    output: z.object({ contactId: Id.nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: ['provider'],
    nestedIn: ['calls.status.report'],
    examples: [{ phone: '+12025550143' }],
    handler: async (input, context) => {
      const found = await contactsWith(context, 'phone', input.phone);
      return { contactId: found.length === 0 ? null : await newestHolder(dbOf(context), placeOf(context.tenant), found.map((c) => c.id)) };
    },
  });

  return [list, get, update, snoozeEnd, markRead, markUnread, markSpam, markNotSpam, remove, restore, assign, search, exportTool, senderFind];
}

export const EXPORT_OWNER = 'conversation-export';

function distance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

function snippetOf(body: string, words: readonly string[]): string {
  const lower = body.toLowerCase();
  const at = Math.max(0, words.map((w) => (lower.includes(w) ? lower.indexOf(w) : Number.POSITIVE_INFINITY)).filter(Number.isFinite).reduce((m, v) => Math.min(m, v), 0) - 40);
  const text = body.slice(at, at + 160);
  return `${at > 0 ? '…' : ''}${text}${at + 160 < body.length ? '…' : ''}`;
}
