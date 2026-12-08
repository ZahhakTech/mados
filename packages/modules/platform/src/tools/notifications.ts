// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { RecordUndoTarget, UndoPlace } from '@mados/record-core';
import { allows, findRole, missingRights, roleOfUser, type BuiltInRole, type Role } from '@mados/roles';
import { ROLE_ACTIONS, fixPage, fixProblem, kept, queryBoolean, readerAs, uuidv7, walletTopUpPage, type AnyTool, type RoleAction, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { ABOUT, CHOICES_KIND, DEFAULTS_KEY, NOTIFICATION_KINDS, choiceFor, choicesId, choicesOf, defaultsIn, titled } from '../notify.ts';
import { MAIL_SUBJECT, SUBJECT_READS, UNSEEN_TITLE, subjectsOf, type Seen } from '../subjects.ts';
import { ownSetting, writeSetting } from '../settings.ts';
import { create, find, list, save } from '../store.ts';
import { SENDING_NUMBER_READS, TextOutcome, textDispatchTools, textUsers } from './texts.ts';
import { EXAMPLE_ID, Id, Instant, NOT_COPIED, PEOPLE, actingUser, dbOf, forbidden, invalid, iso, notFound, omit, one, platformTool, requireUser, roleHere, rows, same, txOf } from '../util.ts';
import { databaseNow } from '@mados/db';

const WAITING_HERE = `o.data->>'status' = 'waiting' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(o.data->'subAccountIds') x WHERE NOT (x::uuid = ANY ((SELECT tenancy.sub_account_ids())::uuid[])))`;

const About = z.object({ kind: z.string(), id: Id, name: z.string(), subAccountId: Id });

const Notification = z.object({ id: Id, kind: z.string(), recordId: Id.nullable(), about: About.nullable(), at: Instant, title: z.string(), body: z.string(), read: z.boolean() });

interface NotificationRow {
  id: string;
  kind: string;
  sub_account_id: string | null;
  record_id: string | null;
  record_kind: string | null;
  created_at: Date;
  title: string;
  body: string;
  read_at: Date | null;
  version: string | null;
}

const notificationOut = (row: NotificationRow, seen: Seen | undefined) => {
  const shared = { id: row.id, kind: row.kind, at: iso(row.created_at) ?? '', read: row.read_at !== null };
  if (seen === 'unseen') return { ...shared, recordId: null, about: null, title: row.title.includes(ABOUT) ? titled(row.title, null) : UNSEEN_TITLE, body: '' };
  const about = seen?.subject ?? null;
  return { ...shared, recordId: row.record_id, about, title: titled(row.title, about?.name || null), body: row.body };
};

const ALL = `(SELECT n.account_id, n.id, n.sub_account_id, n.user_id, n.kind, n.record_id, n.record_kind, n.created_at, n.title, n.body, n.in_app, r.read_at, r.version
   FROM (SELECT account_id, id, sub_account_id, user_id, kind, record_id, record_kind, created_at, title, body, in_app FROM platform_notifications
         UNION ALL SELECT account_id, id, sub_account_id, user_id, kind, record_id, record_kind, created_at, title, body, in_app FROM platform_inbox) n
   LEFT JOIN platform_notification_reads r ON r.account_id = n.account_id AND r.notification_id = n.id
   WHERE n.account_id = tenancy.account_id())`;

async function unreadOf(context: ToolContext, userId: string, until = false): Promise<number> {
  const row = await one<{ n: string }>(
    dbOf(context),
    `SELECT count(*) AS n FROM ${ALL} a WHERE a.user_id = $1 AND a.in_app AND a.read_at IS NULL ${until ? 'AND a.created_at <= transaction_timestamp()' : ''}`,
    [userId],
  );
  return Number(row?.n ?? 0);
}

export async function notifyNow(context: ToolContext, userId: string, kind: string, title: string, body: string, recordId: string | null = null): Promise<string> {
  const db = dbOf(context);
  const choice = await choiceFor(db, context.tenant.accountId, context.tenant.subAccountId, userId, kind);
  const id = uuidv7();
  const place = context.tenant.subAccountId;
  const recordKind = recordId === null || place === null ? null : ((await one<{ kind: string }>(db, 'SELECT kind FROM records WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2', [place, recordId]))?.kind ?? null);
  await db.query(
    `INSERT INTO platform_notifications (account_id, id, sub_account_id, user_id, kind, record_id, record_kind, title, body, in_app)
     VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, context.tenant.subAccountId, userId, kind, recordId, recordKind, title, body, choice.inApp],
  );
  context.activity.change({ recordKind: 'platform.notification', recordId: id, before: null, after: { userId, kind, read: false, readAt: null }, versionBefore: null, versionAfter: 0 });
  return id;
}

export const notificationUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM platform_notification_reads WHERE account_id = $1 AND notification_id = $2 FOR UPDATE', [place.accountId, id]);
    return row ? Number(row.version) : 0;
  },
  async restore(db, place, id, state) {
    const s = state as { read?: boolean; readAt?: string | null } | null;
    if (s?.read !== true) {
      await db.query('DELETE FROM platform_notification_reads WHERE account_id = $1 AND notification_id = $2', [place.accountId, id]);
      return { version: 0 };
    }
    const row = await one<{ version: string }>(
      db,
      `INSERT INTO platform_notification_reads (account_id, notification_id, sub_account_id, user_id, read_at)
       SELECT a.account_id, a.id, $4::uuid, a.user_id, $3::timestamptz FROM (
         SELECT account_id, id, user_id FROM platform_notifications WHERE account_id = $1 AND id = $2
         UNION ALL SELECT account_id, id, user_id FROM platform_inbox WHERE account_id = $1 AND id = $2) a
       ON CONFLICT (account_id, notification_id) DO UPDATE SET read_at = EXCLUDED.read_at, version = platform_notification_reads.version + 1
       RETURNING version`,
      [place.accountId, id, s.readAt ?? (await databaseNow(db)).toISOString(), (place as UndoPlace).subAccountId],
    );
    return { version: Number(row?.version ?? 0) };
  },
};

const ChoiceIn = z.object({ kind: z.string(), inApp: z.boolean().optional(), email: z.boolean().optional(), push: z.boolean().optional(), sms: z.boolean().optional() });
const ChoiceOut = z.object({ kind: z.string(), inApp: z.boolean(), email: z.boolean(), push: z.boolean(), sms: z.boolean() });

function checkKinds(choices: readonly { kind: string }[]): void {
  choices.forEach((choice, n) => {
    if (!(NOTIFICATION_KINDS as readonly string[]).includes(choice.kind)) {
      throw invalid(`choices.${n}.kind`, `"${choice.kind}" is not a kind of Notification. The kinds are: ${NOTIFICATION_KINDS.join(', ')}.`);
    }
  });
}

const AttentionItem = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  detail: z.string(),
  subAccountId: Id.nullable(),
  about: z.object({ kind: z.string(), id: z.string() }).nullable(),
  fix: z.object({ label: z.string(), tool: z.string().nullable(), input: z.unknown(), url: z.string().nullable() }),
  createdAt: Instant,
  deadline: Instant.nullable(),
});
type Item = z.infer<typeof AttentionItem> & { right: { module: string; action: RoleAction }; forAccount?: boolean; othersSee?: string | undefined; accountSees?: string | undefined };
const KeptItem = AttentionItem.extend({ right: z.object({ module: z.string(), action: z.enum(ROLE_ACTIONS) }), forAccount: z.boolean().optional(), othersSee: z.string().min(1).optional(), accountSees: z.string().min(1).optional() });

export interface AttentionData {
  key: string;
  kind: string;
  title: string;
  detail: string;
  about: { kind: string; id: string } | null;
  fix: { label: string; tool: string | null; input: unknown; url: string | null };
  deadline: string | null;
  right: { module: string; action: RoleAction };
  forAccount?: boolean;
  othersSee?: string;
  accountSees?: string;
  period?: 'day' | 'month';
}

const PERSONAL_KINDS: ReadonlySet<string> = new Set(['own-email-bounced', 'grant-held-after-restore']);
const ACCOUNT_WALLET_KINDS: ReadonlySet<string> = new Set(['wallet-empty', 'wallet-dispute']);

const shownHere = (item: Item, here: string | null, options: { accountId: string; wholeAccount: boolean; single: boolean }): boolean => {
  if (PERSONAL_KINDS.has(item.kind)) return true;
  if (here === null) return options.wholeAccount || item.subAccountId === null || item.forAccount === true;
  if (item.subAccountId === here) return true;
  if (item.subAccountId !== null) return false;
  return options.single || (ACCOUNT_WALLET_KINDS.has(item.kind) && item.about?.kind === 'wallet' && item.about.id === options.accountId);
};

const canFix = (role: Role | null, item: Item) => role !== null && allows(role, item.right.module, item.right.action);

const asSeenBy = (role: Role | null, item: Item): Item | null =>
  canFix(role, item) ? item : role !== null && item.othersSee !== undefined ? { ...item, detail: item.othersSee, fix: { label: item.fix.label, tool: null, input: null, url: null } } : null;

const VERSIONS_AT_ONCE = 500;

async function askedNow(context: ToolContext, developerAppIds: readonly string[]): Promise<Map<string, string[]>> {
  const asked = new Map<string, string[]>();
  const ids = [...new Set(developerAppIds)];
  if (ids.length === 0) return asked;
  for (const own of await list<{ scopes: string[] }>(dbOf(context), 'developer-app', 'o.id = ANY ($2::uuid[])', [ids])) asked.set(own.id, own.data.scopes);
  const others = ids.filter((id) => !asked.has(id));
  for (let at = 0; at < others.length; at += VERSIONS_AT_ONCE) {
    const says = await context.tools.call('marketplace.apps.versions', { developerAppIds: others.slice(at, at + VERSIONS_AT_ONCE) });
    if (!says.ok) continue;
    for (const app of (says.data as { apps: { developerAppId: string; scopes: string[] }[] }).apps) asked.set(app.developerAppId, app.scopes);
  }
  return asked;
}

const actionWords = (title: string): string => (/^[A-Z][a-z ]/.test(title) ? title.charAt(0).toLowerCase() + title.slice(1) : title);

async function attentionItems(context: ToolContext, titleOf: (tool: string) => string): Promise<Item[]> {
  const db = dbOf(context);
  const items: Item[] = [];
  const approvals = await rows<{ id: string; sub_account_id: string | null; tool: string; reason: string; module: string; action: RoleAction; created_at: Date; expires_at: Date }>(
    db,
    `SELECT id, sub_account_id, tool, reason, module, action, created_at, expires_at FROM approvals
     WHERE account_id = tenancy.account_id() AND status = 'waiting' AND expires_at > now()
       AND (sub_account_id IS NULL OR tenancy.sub_account_live(account_id, sub_account_id))
       AND public.approval_in_reach(named_sub_accounts, filer_reach)`,
  );
  for (const a of approvals) {
    items.push({
      id: `approval:${a.id}`,
      kind: 'approval-waiting',
      title: `An agent asks to ${titleOf(a.tool)}`,
      detail: a.reason,
      subAccountId: a.sub_account_id,
      about: { kind: 'approval', id: a.id },
      fix: { label: 'Review the request', tool: 'approvals.decide', input: { id: a.id }, url: fixPage(a.sub_account_id, 'approvals') },
      createdAt: iso(a.created_at) ?? '',
      deadline: iso(a.expires_at),
      right: { module: a.module, action: a.action },
    });
  }
  const raised = await rows<{ id: string; sub_account_id: string | null; data: AttentionData; updated_at: Date }>(
    db,
    'SELECT id, sub_account_id, data, updated_at FROM platform_attention WHERE account_id = tenancy.account_id() AND (sub_account_id IS NULL OR tenancy.sub_account_live(account_id, sub_account_id))',
  );
  type ListedAccount = {
    id: string;
    channel: string;
    name: string;
    status: string;
    statusReason: string | null;
    refusedSendAt?: string | null;
    disconnectedAt?: string | null;
    quality?: { rating: string } | null;
  };
  const lists = new Map<string, Map<string, { id: string }> | null>();
  const listedIn = async <T extends { id: string }>(tool: string, field: string, input: Record<string, unknown>, subAccountId: string): Promise<Map<string, T> | null> => {
    const key = `${tool}:${subAccountId}`;
    if (!lists.has(key)) {
      const here = context.tenant.subAccountId;
      const listed = here === subAccountId || here === null ? await context.tools.call(tool, input, here === null ? { subAccountId } : {}) : null;
      const found = listed?.ok ? ((listed.data as Record<string, T[] | undefined>)[field] ?? []) : null;
      lists.set(key, found ? new Map(found.map((a) => [a.id, a])) : null);
    }
    return (lists.get(key) ?? null) as Map<string, T> | null;
  };
  const accountsIn = (subAccountId: string) => listedIn<ListedAccount>('channel-accounts.list', 'channelAccounts', { includeDisconnected: true }, subAccountId);
  for (const o of raised) {
    const shaped = KeptItem.safeParse({ id: `attention:${o.id}`, ...o.data, subAccountId: o.sub_account_id, createdAt: iso(o.updated_at) ?? '' });
    if (!shaped.success) {
      context.report?.(new Error(`Needs attention item ${o.id} (${String((o.data as { key?: unknown } | null)?.key)}) does not fit, so the list leaves it out: ${shaped.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`));
      continue;
    }
    const { forAccount, ...shown } = shaped.data;
    const item: Item = forAccount === undefined ? shown : { ...shown, forAccount };
    if (item.about?.kind === 'mailbox') {
      const listed = item.subAccountId === null ? null : await listedIn('mailboxes.list', 'mailboxes', {}, item.subAccountId);
      if (!listed?.has(item.about.id)) continue;
    }
    if (item.about?.kind === 'wallet-cap') {
      const cap = await context.tools.call('wallet.caps.get', { subAccountId: item.about.id });
      if (!cap.ok) continue;
      const now = cap.data as { daily: unknown; monthly: unknown; spentToday: unknown; resetsAt: string };
      const day = new Date(Date.parse(now.resetsAt) - 86_400_000);
      const monthly = o.data.period === 'month';
      const since = monthly ? new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1)) : day;
      const removed = now.spentToday !== null && (monthly ? now.monthly : now.daily) === null;
      if (removed || o.updated_at.getTime() < since.getTime()) continue;
    }
    if (item.about?.kind === 'channel-account' && item.subAccountId !== null) {
      const listed = await accountsIn(item.subAccountId);
      const account = listed?.get(item.about.id);
      if (account?.status === 'disconnected' || (listed !== null && account === undefined)) continue;
      if (item.kind === 'whatsapp-quality' ? account?.quality?.rating === 'high' : account?.status === 'healthy') continue;
      if (account?.statusReason && !item.detail.includes(account.statusReason)) item.detail = `${account.statusReason}. ${item.detail}`;
    }
    items.push(item);
  }
  const here = context.tenant.subAccountId;
  for (const account of here === null ? [] : [...((await accountsIn(here))?.values() ?? [])]) {
    if (account.status !== 'disconnected') continue;
    const used = await context.tools.call('workflows.usage.find', { kind: 'channel-account', ref: account.id });
    const workflows = used.ok ? [...new Map(((used.data as { uses?: { workflowId: string; workflowName: string }[] }).uses ?? []).map((u) => [u.workflowId, u.workflowName])).values()] : [];
    if (workflows.length > 0) {
      items.push({
        id: `channel-account-used:${account.id}`,
        kind: 'channel-account-disconnected',
        title: `${workflows.length === 1 ? 'A workflow still sends' : `${workflows.length} workflows still send`} from ${account.name}, which is closed`,
        detail: `${account.statusReason ? `${account.statusReason.replace(/\.$/, '')}. ` : ''}These workflows still send from it, and those messages will not go: ${workflows.join(', ')}. Choose another account in each.`,
        subAccountId: here,
        about: { kind: 'channel-account', id: account.id },
        fix: { label: 'Open the workflows', tool: null, input: null, url: fixPage(here, 'automation') },
        createdAt: account.disconnectedAt ?? account.refusedSendAt ?? new Date(context.now()).toISOString(),
        deadline: null,
        right: { module: 'workflows', action: 'edit' },
      });
    }
    if (!account.refusedSendAt) continue;
    items.push({
      id: `channel-account-refused:${account.id}`,
      kind: 'channel-account-disconnected',
      title: `${account.name} is disconnected, and messages on it are not sent`,
      detail: `A message to send on ${account.name} was refused because it is disconnected. Reconnect ${account.name} to send on it again.`,
      subAccountId: here,
      about: { kind: 'channel-account', id: account.id },
      fix: { label: `Reconnect ${account.name}`, tool: 'channel-accounts.connect', input: { channel: account.channel, name: account.name }, url: fixPage(here, 'settings/channels') },
      createdAt: account.refusedSendAt,
      deadline: null,
      right: { module: 'conversations', action: 'manage-settings' },
    });
  }
  if (here !== null) {
    const listed = await context.tools.call('calendars.connections.list', {});
    type Conn = { id: string; provider: string; kind: 'calendar' | 'video'; status: string; refusedCalendar?: string | null; withoutLink?: { calendar: string; start: string }[] };
    for (const c of listed.ok ? ((listed.data as { connections?: Conn[] }).connections ?? []) : []) {
      const calendar = c.status === 'connected' ? c.refusedCalendar ?? null : null;
      if (c.status !== 'broken' && calendar === null) continue;
      const missed = (c.withoutLink ?? []).map((b) => `${b.calendar} (${b.start.slice(0, 16).replace('T', ' ')} UTC)`);
      const without = missed.length === 0 ? '' : ` ${missed.length === 1 ? 'This appointment was' : 'These appointments were'} made without a video link: ${missed.join(', ')}.`;
      const fix = calendar === null
        ? { label: 'Reconnect', tool: 'calendars.connections.connect', input: { provider: c.provider, kind: c.kind } }
        : { label: 'Choose another calendar or reconnect', tool: null, input: null };
      items.push({
        id: `calendar-connection:${c.id}`,
        kind: 'calendar-connection-broken',
        title: calendar !== null ? `${calendar} can't receive bookings` : `Your ${c.kind === 'video' ? 'video account' : 'outside calendar'} lost its connection`,
        detail: calendar !== null
          ? 'It was deleted or we lost write access to it. Choose another calendar or reconnect.'
          : c.kind === 'video'
            ? `${c.provider} no longer lets us make meetings on it, so new appointments get no video link.${without} Reconnect it by signing in again.`
            : `${c.provider} no longer lets us read it, so its new busy times are not seen and appointments are not sent to it. Reconnect it by signing in again.`,
        subAccountId: here,
        about: { kind: 'calendar-connection', id: c.id },
        fix: { ...fix, url: fixPage(here, 'settings/calendar-sync') },
        createdAt: new Date(context.now()).toISOString(),
        deadline: null,
        right: { module: 'calendars', action: 'edit' },
      });
    }
  }
  const slack = here === null ? null : await context.tools.call('slack.connections.list', {});
  type ListedSlack = { id: string; workspace: string; channels: string[]; status: string; connectedAt: string };
  for (const connection of slack?.ok ? ((slack.data as { connections?: ListedSlack[] }).connections ?? []) : []) {
    if (connection.status === 'connected') continue;
    const used = await context.tools.call('workflows.usage.find', { kind: 'connection', ref: connection.id });
    const workflows = used.ok ? [...new Set(((used.data as { uses?: { workflowName: string }[] }).uses ?? []).map((u) => u.workflowName))] : [];
    const revoked = connection.status === 'revoked';
    if (!revoked && workflows.length === 0) continue;
    const steps = workflows.length === 0 ? '' : ` These workflows have Slack steps that cannot run until then: ${workflows.join(', ')}.`;
    items.push({
      id: `slack-connection:${connection.id}`,
      kind: 'slack-disconnected',
      title: revoked ? `Slack took back access to ${connection.workspace}: reconnect Slack` : `Slack is disconnected, and ${workflows.length === 1 ? 'a workflow still posts' : `${workflows.length} workflows still post`} to it`,
      detail: `${revoked ? `Slack took back our access to ${connection.workspace}, so nothing is posted there.` : `Slack (${connection.workspace}) was disconnected, so nothing is posted there.`}${steps} Reconnect Slack to post again.`,
      subAccountId: here,
      about: { kind: 'slack-connection', id: connection.id },
        fix: { label: 'Reconnect Slack', tool: null, input: null, url: null },
      createdAt: connection.connectedAt,
      deadline: null,
      right: { module: 'integrations', action: 'manage-settings' },
    });
  }
  const wallet = await context.tools.call('wallet.get', {});
  if (wallet.ok) {
    type Amount = { amountMicros: number | string; currency: string };
    type Auto = { on: boolean; stoppedReason: string | null } | null;
    const view = wallet.data as {
      account: { balance: Amount; row?: Amount; paused?: boolean; alertLevel?: Amount | null; autoRecharge?: Auto } | null;
      accountPays?: boolean;
      subAccountWallet: { subAccountId: string; available: Amount; paused?: boolean; alertLevel?: Amount | null; autoRecharge?: Auto } | null;
    };
    const here = context.tenant.subAccountId;
    const pays = (id: string) =>
      id === context.tenant.accountId
        ? view.account
          ? BigInt((view.account.row ?? view.account.balance).amountMicros) > 0n
          : (view.accountPays ?? null)
        : view.subAccountWallet?.subAccountId === id
          ? BigInt(view.subAccountWallet.available.amountMicros) > 0n
          : null;
    const subPaused = new Map<string, boolean | null>();
    const pausedSub = async (id: string): Promise<boolean | null> => {
      if (view.subAccountWallet?.subAccountId === id) return view.subAccountWallet.paused ?? BigInt(view.subAccountWallet.available.amountMicros) < 0n;
      if (here !== null) return null;
      if (!subPaused.has(id)) {
        const read = await context.tools.call('wallet.get', { subAccountId: id });
        const sub = read.ok ? (read.data as typeof view).subAccountWallet : null;
        subPaused.set(id, sub ? (sub.paused ?? BigInt(sub.available.amountMicros) < 0n) : null);
      }
      return subPaused.get(id) ?? null;
    };
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item?.kind === 'wallet-empty' && item.about?.kind === 'wallet' && pays(item.about.id) === true) items.splice(i, 1);
      else if (item?.kind === 'wallet-dispute' && item.about?.kind === 'wallet' && (await pausedSub(item.about.id)) === false) items.splice(i, 1);
    }
    const empty = items.filter((item) => item.kind === 'wallet-empty');
    if (empty.length > 0) {
      const read = await context.tools.call('workflows.problems.list', {});
      const problems = read.ok ? ((read.data as { problems?: { waiting: number; wallet?: boolean }[] }).problems ?? []) : [];
      const waiting = problems.reduce((sum, p) => sum + (p.wallet === true ? p.waiting : 0), 0);
      if (waiting > 0) {
        const runs = `${waiting} ${waiting === 1 ? 'Record waits' : 'Records wait'} in workflows until the Wallet can pay, then carry on.`;
        for (const item of empty) item.detail = `${item.detail} ${runs}`;
      }
    }
    if (here === null && view.account?.paused === true) {
      items.push({
        id: 'wallet-paused:account',
        kind: 'wallet-dispute',
        title: 'Paid sending is paused: a top-up that was disputed or refunded took the Wallet below zero',
        detail: `A Wallet top-up was disputed, or refunded at the payment provider, and taken back, so the Wallet holds ${(Number(view.account.balance.amountMicros) / 1_000_000).toFixed(2)} ${view.account.balance.currency} and paid sending is paused for every Sub-account. Top up the Wallet above zero to resume it; winning a dispute puts its money back.`,
        subAccountId: null,
        about: { kind: 'wallet', id: context.tenant.accountId },
        fix: { label: 'Top up the Wallet', tool: 'wallet.topups.create', input: {}, url: walletTopUpPage(null) },
        createdAt: new Date(context.now()).toISOString(),
        deadline: null,
        right: { module: 'billing', action: 'create' },
      });
    }
    const low = here === null ? (view.account ? { has: view.account.balance, level: view.account.alertLevel ?? null } : null) : view.subAccountWallet ? { has: view.subAccountWallet.available, level: view.subAccountWallet.alertLevel ?? null } : null;
    if (low?.level && BigInt(low.has.amountMicros) < BigInt(low.level.amountMicros)) {
      const shown = (m: Amount) => `${(Number(m.amountMicros) / 1_000_000).toFixed(2)} ${m.currency}`;
      items.push({
        id: `wallet-low:${here ?? 'account'}`,
        kind: 'wallet-low',
        title: 'The Wallet balance is below its alert level',
        detail: `It holds ${shown(low.has)}, under the ${shown(low.level)} you set. Paid actions stop when it runs out.`,
        subAccountId: here,
        about: { kind: 'wallet', id: here ?? context.tenant.accountId },
        fix: { label: 'Top up', tool: here === null ? 'wallet.topups.create' : 'wallet.client-topups.create', input: {}, url: walletTopUpPage(here) },
        createdAt: new Date(context.now()).toISOString(),
        deadline: null,
        right: { module: 'billing', action: 'create' },
      });
    }
    const auto = here === null ? (view.account?.autoRecharge ?? null) : (view.subAccountWallet?.autoRecharge ?? null);
    if (auto?.on && auto.stoppedReason) {
      items.push({
        id: `wallet-auto-recharge:${here ?? 'account'}`,
        kind: 'wallet-auto-recharge',
        title: 'Automatic top-up has stopped',
        detail: auto.stoppedReason,
        subAccountId: here,
        about: { kind: 'wallet', id: here ?? context.tenant.accountId },
        fix: { label: 'Check automatic top-up', tool: 'wallet.auto-recharge.update', input: here === null ? {} : { subAccountId: here }, url: fixPage(here, 'wallet') },
        createdAt: new Date(context.now()).toISOString(),
        deadline: null,
        right: { module: 'billing', action: 'manage-settings' },
      });
    }
  }
  if (context.tenant.subAccountId === null) {
    const billing = await context.tools.call('billing.get', {});
    if (billing.ok) {
      const b = billing.data as { status: string; openInvoiceId: string | null; pastDueSince: string | null; suspendsAt: string | null; suspended: boolean };
      if (b.openInvoiceId !== null && (b.status === 'past_due' || b.suspended)) {
        items.push({
          id: `billing-payment:${b.openInvoiceId}`,
          kind: 'billing-payment-failed',
          title: b.suspended ? 'The Account is suspended until its invoice is paid' : 'A payment for the Plan failed',
          detail: b.suspended
            ? 'The payment for the Plan failed and was not made in time, so only billing works. Pay the open invoice, or add a new card, and everything works again at once.'
            : `The card was declined for the Plan's payment. It is tried again over the next days; pay the open invoice or add a new card${b.suspendsAt ? ` before ${b.suspendsAt.slice(0, 10)}` : ''} to keep the Account working.`,
          subAccountId: null,
          about: { kind: 'billing-invoice', id: b.openInvoiceId },
          fix: { label: 'Pay the invoice', tool: 'billing.invoices.pay', input: { id: b.openInvoiceId }, url: null },
          createdAt: b.pastDueSince ?? new Date(context.now()).toISOString(),
          deadline: b.suspended ? null : b.suspendsAt,
          right: { module: 'billing', action: 'edit' },
        });
      }
    }
    const plans = await context.tools.call('client-plans.list', {});
    const planBrands = plans.ok ? new Set((plans.data as { plans: { brandId: string }[] }).plans.map((p) => p.brandId)) : new Set<string>();
    if (planBrands.size > 0) {
      const brands = await context.tools.call('brands.list', {});
      const accounts = await context.tools.call('payments.accounts.list', {});
      const runs = new Set(accounts.ok ? (accounts.data as { accounts: { id: string; runsSubscriptions: boolean }[] }).accounts.filter((a) => a.runsSubscriptions).map((a) => a.id) : []);
      const listed = brands.ok ? (brands.data as { brands: { id: string; name: string; paymentAccountId: string | null }[] }).brands : [];
      for (const brand of listed) {
        if (!planBrands.has(brand.id) || (brand.paymentAccountId !== null && runs.has(brand.paymentAccountId))) continue;
        items.push({
          id: `plans-no-subscription-page:${brand.id}`,
          kind: 'client-plans',
          title: `${brand.name} sells plans, but its Payment account runs no subscription page`,
          detail:
            brand.paymentAccountId === null
              ? `${brand.name} has Client plans but sells through no Payment account, so no client can sign up for or be assigned one. Choose a Payment account whose provider runs subscriptions (Stripe).`
              : `${brand.name}'s Payment account takes no subscriptions online, so no client can sign up for or be assigned one of its Client plans. Choose a Payment account whose provider runs subscriptions (Stripe).`,
          subAccountId: null,
          about: { kind: 'brand', id: brand.id },
          fix: { label: 'Choose a Payment account', tool: 'brands.payment-account.set', input: { brandId: brand.id }, url: fixPage(null, 'settings/brands') },
          createdAt: new Date(context.now()).toISOString(),
          deadline: null,
          right: { module: 'client-plans', action: 'manage-settings' },
        });
      }
    }
  }
  const soon = context.now() + 7 * 86_400_000;
  const keys = await list<{ name: string; status: string; expiresAt: string | null; rights: Record<string, RoleAction[]> | null; createdBy: string; approvedBy?: string; cappedByRoleId?: string | null; cappedByBuiltIn?: BuiltInRole | null }>(
    db,
    'key',
    `o.data->>'status' = 'active'`,
  );
  for (const key of keys) {
    if (key.data.rights === null) continue;
    const capping = key.data.cappedByRoleId
      ? await findRole(txOf(context), { roleId: key.data.cappedByRoleId })
      : key.data.cappedByBuiltIn
        ? await findRole(txOf(context), { builtIn: key.data.cappedByBuiltIn })
        : null;
    const approver = capping ?? (await roleOfUser(txOf(context), key.subAccountId, key.data.approvedBy ?? key.data.createdBy));
    if (approver !== null && missingRights(approver, key.data.rights).length === 0) continue;
    items.push({
      id: `key-approval:${key.id}`,
      kind: 'app-approval',
      title: `The key "${key.data.name}" needs its rights approved again`,
      detail: 'The Role that capped it no longer allows everything the key does, so its calls are refused. Approve it again under your own Role.',
      subAccountId: key.subAccountId,
      about: { kind: 'key', id: key.id },
      fix: { label: 'Approve it again', tool: 'apps.scopes.approve', input: { id: key.id }, url: null },
      createdAt: key.updatedAt,
      deadline: null,
      right: { module: 'apps', action: 'manage-settings' },
    });
  }
  for (const key of keys) {
    if (key.data.expiresAt === null) continue;
    const at = Date.parse(key.data.expiresAt);
    if (at > soon) continue;
    items.push({
      id: `key:${key.id}`,
      kind: 'key-expiring',
      title: `The key "${key.data.name}" ${at <= context.now() ? 'has expired' : 'expires soon'}`,
      detail: 'Scripts and Apps using it stop working when it expires. Rotate it and give them the new secret.',
      subAccountId: key.subAccountId,
      about: { kind: 'key', id: key.id },
      fix: { label: 'Rotate the key', tool: 'keys.rotate', input: { id: key.id }, url: fixPage(key.subAccountId, 'settings/api-keys') },
      createdAt: key.updatedAt,
      deadline: key.data.expiresAt,
      right: { module: 'settings', action: 'manage-settings' },
    });
  }
  for (const s of await list<{ url: string; status: string }>(db, 'webhook-subscription', `o.data->>'status' = 'failing'`)) {
    items.push({
      id: `webhook:${s.id}`,
      kind: 'webhook-failing',
      title: 'A webhook address keeps failing',
      detail: `Deliveries to ${s.data.url} fail. Check the address or delete the subscription.`,
      subAccountId: s.subAccountId,
      about: { kind: 'webhook-subscription', id: s.id },
      fix: { label: 'See the deliveries', tool: null, input: null, url: s.subAccountId === null ? null : fixPage(s.subAccountId, 'settings/webhooks') },
      createdAt: s.updatedAt,
      deadline: null,
      right: { module: 'apps', action: 'manage-settings' },
    });
  }
  for (const r of await list<{ contactId: string; status: string; deadline: string }>(db, 'erasure-request', `o.data->>'status' = 'open'`)) {
    items.push({
      id: `erasure:${r.id}`,
      kind: 'erasure-request',
      title: 'A person asked to have their data erased',
      detail: `Complete or decline it before ${r.data.deadline}.`,
      subAccountId: r.subAccountId,
      about: { kind: 'erasure-request', id: r.id },
      fix: { label: 'Complete the erasure', tool: 'erasure-requests.complete', input: { id: r.id }, url: null },
      createdAt: r.createdAt,
      deadline: r.data.deadline,
      right: { module: 'contacts', action: 'delete' },
    });
  }
  for (const p of await list<{ provider: string; kind: string; status: string; problem?: string | null }>(db, 'own-provider', `o.data->>'status' = 'failing'`)) {
    items.push({
      id: `own-provider:${p.id}`,
      kind: 'integration-disconnected',
      title: `Your own ${p.data.provider} ${p.data.kind} provider is ${p.data.status}`,
      detail: p.data.problem ?? 'Messages through it cannot go out. Check its keys and connect it again.',
      subAccountId: p.subAccountId,
      about: { kind: 'own-provider', id: p.id },
      fix: { label: 'Reconnect it, or switch back to ours', tool: 'own-providers.check', input: { id: p.id }, url: p.subAccountId === null ? null : fixPage(p.subAccountId, 'settings/own-providers') },
      createdAt: p.updatedAt,
      deadline: null,
      right: { module: 'settings', action: 'view' },
    });
  }
  for (const app of await list<{ name: string; status: string }>(db, 'app', `o.data->>'status' = 'needs-approval'`)) {
    items.push({
      id: `app:${app.id}`,
      kind: 'app-approval',
      title: `The App "${app.data.name}" needs its scopes approved again`,
      detail: 'Its rights were capped by a Role that changed. Approve its scopes again to let it keep working.',
      subAccountId: app.subAccountId,
      about: { kind: 'app', id: app.id },
      fix: { label: 'Approve its scopes', tool: 'apps.scopes.approve', input: { id: app.id }, url: null },
      createdAt: app.updatedAt,
      deadline: null,
      right: { module: 'apps', action: 'manage-settings' },
    });
  }
  const approving = await list<{ name: string; developerAppId: string; scopes: string[]; asked?: string[] }>(db, 'app', `o.data->>'status' = 'active' AND jsonb_typeof(o.data->'asked') = 'array'`);
  const askedFor = await askedNow(context, approving.map((app) => app.data.developerAppId));
  for (const app of approving) {
    const asking = askedFor.get(app.data.developerAppId) ?? [];
    const added = asking.filter((scope) => !(app.data.asked ?? []).includes(scope) && !app.data.scopes.includes(scope));
    if (added.length === 0) continue;
    items.push({
      id: `app-scopes:${app.id}`,
      kind: 'app-approval',
      title: `The App "${app.data.name}" asks for new scopes`,
      detail: `It keeps the scopes it was approved for until an Admin approves the new ones: ${added.join(', ')}.`,
      subAccountId: app.subAccountId,
      about: { kind: 'app', id: app.id },
      fix: { label: 'Approve the new scopes', tool: 'apps.scopes.approve', input: { id: app.id, scopes: [...new Set([...app.data.scopes, ...added])] }, url: null },
      createdAt: app.updatedAt,
      deadline: null,
      right: { module: 'apps', action: 'manage-settings' },
    });
  }
  for (const access of await list<{ operatorId: string; status: string; reason: string }>(db, 'operator-access', WAITING_HERE)) {
    items.push({
      id: `operator:${access.id}`,
      kind: 'operator-access',
      title: 'Our support asks for access to your data',
      detail: access.data.reason,
      subAccountId: access.subAccountId ?? context.tenant.subAccountId,
      about: { kind: 'operator-access', id: access.id },
      fix: { label: 'Approve or decline', tool: 'operator-access.decide', input: { id: access.id }, url: fixPage(access.subAccountId ?? context.tenant.subAccountId, 'settings/operator-access') },
      createdAt: access.createdAt,
      deadline: null,
      right: { module: 'operator-access', action: 'manage-settings' },
    });
  }
  const scripts = await context.tools.call('scripts.list', {});
  type ListedScript = { id: string; name: string; blockedHosts: string[] };
  for (const script of scripts.ok ? ((scripts.data as { scripts?: ListedScript[] }).scripts ?? []) : []) {
    if (script.blockedHosts.length === 0) continue;
    const hosts = script.blockedHosts.join(', ');
    items.push({
      id: `script-blocked:${script.id}`,
      kind: 'script-host-blocked',
      title: `The script '${script.name}' does not run: ${hosts} ${script.blockedHosts.length === 1 ? 'is' : 'are'} blocked`,
      detail: `It loads ${hosts}, which our blocklist of script hosts names, so it runs nowhere. Publish a version that no longer loads ${script.blockedHosts.length === 1 ? 'it' : 'them'}.`,
      subAccountId: null,
      about: { kind: 'script', id: script.id },
      fix: { label: 'Publish a new version', tool: 'scripts.publish', input: { id: script.id }, url: fixPage(null, 'settings/account-scripts') },
      createdAt: new Date(context.now()).toISOString(),
      deadline: null,
      right: { module: 'settings', action: 'manage-settings' },
    });
  }
  const own = await context.tools.call('email.platform-mail.mine', {});
  const ownMail = own.ok ? (own.data as { address: string | null; stopped: boolean; reason: 'bounce' | 'complaint' | null; since: string | null }) : null;
  if (ownMail?.stopped === true && ownMail.reason === 'bounce' && ownMail.address !== null) {
    items.push({
      id: `own-email-bounced:${ownMail.address}`,
      kind: 'own-email-bounced',
      title: 'Email to you is bouncing',
      detail: `Email to ${ownMail.address} came back as undeliverable, so we stopped sending you notifications, invitations and password resets there. Check that the address is right and its mailbox accepts mail, or change your email address.`,
      subAccountId: null,
      about: null,
      fix: { label: 'Check your email address', tool: null, input: null, url: null },
      createdAt: ownMail.since ?? new Date(context.now()).toISOString(),
      deadline: null,
      right: { module: 'contacts', action: 'view' },
    });
  }
  const relay = await context.tools.call('relay-connection.get', {});
  const link = relay.ok ? (relay.data as { problem?: 'key' | 'suspended' | 'balance' | null; suspended?: string | null; account?: string | null }) : null;
  if (link?.problem) {
    const said = {
      key: { title: 'The relay no longer accepts this install', detail: 'The relay refuses this install\'s key, so messages through it wait. Connect to the relay again: that gives this install a new key, and what waits then goes.', label: 'Connect again' },
      suspended: { title: 'The relay suspended this install', detail: `Messages through the relay wait until it lifts the suspension${link.suspended ? `: ${link.suspended}` : '.'}`, label: 'See why at the relay' },
      balance: { title: "This install's balance at the relay is empty", detail: 'Messages through the relay wait until the balance is topped up at the relay, and go then.', label: 'Top up at the relay' },
    }[link.problem];
    items.push({
      id: `relay:${link.problem}`,
      kind: 'relay-waiting',
      title: said.title,
      detail: said.detail,
      subAccountId: null,
      about: null,
      fix: { label: said.label, tool: link.problem === 'key' ? 'relay-connection.start' : null, input: link.problem === 'key' ? {} : null, url: link.problem === 'key' ? fixPage(null, 'settings/relay') : (link.account ?? null) },
      createdAt: new Date(context.now()).toISOString(),
      deadline: null,
      right: { module: 'settings', action: 'manage-settings' },
    });
  }
  const held = await rows<{ id: string; sub_account_id: string | null; kind: 'key' | 'grant'; name: string | null; client_id: string | null; sponsor_id: string | null; held_since: string }>(
    db,
    `SELECT id, sub_account_id, kind, data->>'name' AS name, data->>'clientId' AS client_id, data->>'sponsorId' AS sponsor_id, data->>'heldSince' AS held_since
       FROM platform_objects
      WHERE account_id = tenancy.account_id() AND kind IN ('key', 'grant') AND deleted_at IS NULL AND data->>'status' = 'active' AND data ? 'heldSince'`,
  );
  const restored = 'We restored your data after an outage and could not prove that every change made just before it was kept.';
  for (const h of held) {
    if (h.kind === 'key') {
      items.push({
        id: `restore-held:${h.id}`,
        kind: 'key-held-after-restore',
        title: `Confirm the key '${h.name ?? ''}' should still work`,
        detail: `${restored} So this key was paused, in case it had been revoked. Confirm it if it should still work, or revoke it.`,
        subAccountId: h.sub_account_id,
        about: { kind: 'key', id: h.id },
        fix: { label: 'Confirm the key', tool: 'keys.confirm', input: { id: h.id }, url: null },
        createdAt: h.held_since,
        deadline: null,
        right: { module: 'settings', action: 'manage-settings' },
      });
    } else if (h.sponsor_id === context.tenant.principal.id) {
      items.push({
        id: `restore-held:${h.id}`,
        kind: 'grant-held-after-restore',
        title: `Confirm your assistant ${h.client_id ?? ''} may still act`,
        detail: `${restored} So the access you gave this assistant was paused, in case you had revoked it. Confirm it if it should still act for you, or revoke it.`,
        subAccountId: h.sub_account_id,
        about: { kind: 'grant', id: h.id },
        fix: { label: 'Confirm the assistant', tool: 'grants.confirm', input: { id: h.id }, url: null },
        createdAt: h.held_since,
        deadline: null,
        right: { module: 'contacts', action: 'view' },
      });
    }
  }
  const restoredWork = await rows<{ sub_account_id: string; sends: number; steps: number; dues: number; charging: number; first: Date; whats: string[] }>(
    db,
    `SELECT sub_account_id, count(*) FILTER (WHERE kind = 'send')::int AS sends, count(*) FILTER (WHERE kind = 'step')::int AS steps,
            count(*) FILTER (WHERE kind = 'due')::int AS dues, count(*) FILTER (WHERE charges)::int AS charging, min(restored_at) AS first,
            (array_agg(what ORDER BY restored_at, id))[1:3] AS whats
       FROM engine.restored_work
      WHERE account_id = tenancy.account_id() AND sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[])
      GROUP BY sub_account_id`,
  );
  const counted = (n: number, one: string, many: string) => (n === 0 ? [] : [`${n} ${n === 1 ? one : many}`]);
  for (const w of restoredWork) {
    const parts = [...counted(w.sends, 'send', 'sends'), ...counted(w.steps, 'workflow step', 'workflow steps'), ...counted(w.dues, 'reminder or timed task', 'reminders or timed tasks')];
    const charge = w.charging === 0 ? '' : ` ${w.charging === 1 ? 'One send charges' : `${w.charging} sends charge`} the Wallet when it goes.`;
    items.push({
      id: `restored-work:${w.sub_account_id}`,
      kind: 'restored-work-held',
      title: `${parts.join(', ')} from a restore wait for you`,
      detail: `We restored data from a backup. These were waiting then and may not have run since, so none runs until you choose: ${w.whats.join('; ')}${w.whats.length < w.sends + w.steps + w.dues ? '; and more' : ''}.${charge} Resume or drop each, or all at once.`,
      subAccountId: w.sub_account_id,
      about: null,
      fix: { label: 'Review them', tool: null, input: null, url: null },
      createdAt: w.first.toISOString(),
      deadline: null,
      right: { module: 'settings', action: 'manage-settings' },
    });
  }
  return items;
}

function rank(a: Item, b: Item): number {
  const da = a.deadline === null ? Infinity : Date.parse(a.deadline);
  const dbt = b.deadline === null ? Infinity : Date.parse(b.deadline);
  if (da !== dbt) return da - dbt;
  return Date.parse(b.createdAt) - Date.parse(a.createdAt);
}

function runnableFix(item: Item, context: ToolContext, toolOf: (name: string) => AnyTool | undefined): Item {
  const problem = fixProblem(item.fix, toolOf);
  if (problem === null) return item;
  const bug = new Error(`Needs attention item ${item.id} (${item.kind}) has a fix the app cannot run: ${problem}`);
  if (process.env['NODE_ENV'] !== 'production') throw bug;
  context.report?.(bug);
  return { ...item, fix: { ...item.fix, tool: null, input: null } };
}

export function notificationTools({ catalog }: { catalog: () => readonly AnyTool[] }): AnyTool[] {
  const listTool = platformTool({
    name: 'notifications.list',
    title: 'List your Notifications',
    description:
      "Your Notifications, newest first, with how many are unread. Each names what it is about (about: its kind, id and name, and the Sub-account it is in) as you may see it now; one about something you no longer see names nothing and says nothing of it.",
    input: z.object({ unread: queryBoolean().optional(), cursor: z.string().optional(), limit: z.coerce.number().int().optional() }),
    output: z.object({ notifications: z.array(Notification), unread: z.number().int(), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    calls: SUBJECT_READS,
    examples: [{}],
    handler: async (input, context) => {
      const userId = actingUser(context.tenant);
      if (userId === null) return { notifications: [], unread: 0, cursor: null };
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
      const offset = Number(input.cursor ?? 0) || 0;
      const found = await rows<NotificationRow>(
        dbOf(context),
        `SELECT a.id, a.kind, a.sub_account_id, a.record_id, a.record_kind, a.created_at, a.title, a.body, a.read_at, a.version FROM ${ALL} a
         WHERE a.user_id = $1 AND a.in_app AND ($2::boolean IS NOT TRUE OR a.read_at IS NULL)
         ORDER BY a.created_at DESC, a.id DESC LIMIT $3 OFFSET $4`,
        [userId, input.unread ?? null, limit + 1, offset],
      );
      const page = found.slice(0, limit);
      const subjects = await subjectsOf(context, page);
      return {
        notifications: page.map((row) => notificationOut(row, subjects.get(row.id))),
        unread: await unreadOf(context, userId),
        cursor: found.length > limit ? String(offset + limit) : null,
      };
    },
  });

  const read = platformTool({
    name: 'notifications.read',
    title: 'Mark Notifications read',
    description: 'Marks some of your Notifications read, by id, or all of them.',
    input: z.object({ ids: z.array(Id).min(1).optional(), all: z.literal(true).optional() }),
    output: z.object({ unread: z.number().int() }),
    tables: ['platform_notification_reads'],
    actionClass: 'reversible',
    principals: PEOPLE,
    permission: { module: 'contacts', action: 'view' },
    examples: [{ all: true }],
    handler: async (input, context) => {
      const userId = requireUser(context.tenant);
      if (input.ids === undefined && input.all !== true) throw invalid('ids', 'Name the Notifications to mark read, or say all.');
      const db = dbOf(context);
      const target = await rows<NotificationRow & { user_id: string }>(
        db,
        `SELECT a.id, a.kind, a.sub_account_id, a.record_id, a.record_kind, a.created_at, a.title, a.body, a.read_at, a.version, a.user_id FROM ${ALL} a
         WHERE ${input.ids ? 'a.id = ANY ($1::uuid[])' : 'a.user_id = $1 AND a.in_app AND a.read_at IS NULL AND a.created_at <= transaction_timestamp()'}`,
        [input.ids ?? userId],
      );
      if (input.ids && (target.length !== new Set(input.ids).size || target.some((n) => n.user_id !== userId))) throw notFound();
      const unread = target.filter((n) => n.read_at === null);
      if (unread.length === 0) return kept(context, { unread: await unreadOf(context, userId, true) });
      const at = new Date(context.now()).toISOString();
      for (const n of unread) {
        const row = await one<{ version: string }>(
          db,
          `INSERT INTO platform_notification_reads (account_id, notification_id, sub_account_id, user_id, read_at) VALUES (tenancy.account_id(), $1, $2, $3, $4)
           ON CONFLICT (account_id, notification_id) DO UPDATE SET read_at = EXCLUDED.read_at, version = platform_notification_reads.version + 1 RETURNING version`,
          [n.id, context.tenant.subAccountId, userId, at],
        );
        context.activity.change({
          recordKind: 'platform.notification',
          recordId: n.id,
          before: { read: false, readAt: null },
          after: { read: true, readAt: at },
          versionBefore: n.version === null ? 0 : Number(n.version),
          versionAfter: Number(row?.version ?? 0),
        });
      }
      return { unread: await unreadOf(context, userId, true) };
    },
  });

  const preferences = platformTool({
    name: 'notifications.preferences.set',
    title: 'Choose your Notifications',
    description: 'Chooses, per kind, whether your Notifications reach you in the app, by email, by push and, for those sent as texts, by SMS to your phone. Kinds you do not choose follow the defaults. Nobody changes another User’s choices.',
    input: z.object({ userId: Id.optional(), choices: z.array(ChoiceIn).min(1) }),
    output: z.object({ choices: z.array(ChoiceOut.extend({ own: z.boolean() })) }),
    tables: ['platform_objects'],
    actionClass: 'reversible',
    principals: PEOPLE,
    permission: { module: 'contacts', action: 'view' },
    examples: [{ choices: [{ kind: 'message.new', email: false }] }, { choices: [{ kind: 'mention', push: false }] }, { choices: [{ kind: 'message.new', email: true }] }],
    handler: async (input, context) => {
      const me = requireUser(context.tenant);
      if (input.userId !== undefined && input.userId !== me) throw forbidden("You may change only your own Notification choices, not another User's.");
      checkKinds(input.choices);
      const db = dbOf(context);
      const { accountId, subAccountId } = context.tenant;
      const id = choicesId(accountId, me);
      const found = await find<{ choices: Record<string, object> }>(db, CHOICES_KIND, id, { lock: true, deleted: true });
      const stored: Record<string, object> = found?.deletedAt === null ? found.data.choices : {};
      const mine: Record<string, object> = { ...stored };
      for (const choice of input.choices) {
        const given = Object.fromEntries((['inApp', 'email', 'push', 'sms'] as const).flatMap((way) => (choice[way] === undefined ? [] : [[way, choice[way]]])));
        mine[choice.kind] = { ...(stored[choice.kind] ?? {}), ...given };
      }
      if (found && found.deletedAt === null && same(found.data.choices, mine)) return kept(context, { choices: await choicesOf(db, accountId, subAccountId, me) });
      if (!found) await create(context, { kind: CHOICES_KIND, id, data: { choices: mine }, subAccountId: null, userId: me });
      else await save(context, found, { choices: mine }, { deleted: false });
      return { choices: await choicesOf(db, accountId, subAccountId, me) };
    },
  });

  const preferencesGet = platformTool({
    name: 'notifications.preferences.get',
    title: 'Read your Notification choices',
    description: 'Every kind of Notification with how it reaches you, in the app, by email and by push: your own choice, or the default it follows (own is false).',
    input: z.object({}),
    output: z.object({ choices: z.array(ChoiceOut.extend({ own: z.boolean() })) }),
    tables: [],
    actionClass: 'read',
    principals: PEOPLE,
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const me = requireUser(context.tenant);
      return { choices: await choicesOf(dbOf(context), context.tenant.accountId, context.tenant.subAccountId, me) };
    },
  });

  const defaults = platformTool({
    name: 'notifications.defaults.set',
    title: 'Set Notification defaults',
    description: 'Sets, per kind, how Notifications reach Users here who have not chosen for themselves. A User’s own choice always wins.',
    input: z.object({ choices: z.array(ChoiceIn).min(1) }),
    output: z.object({ defaults: z.array(ChoiceOut) }),
    tables: ['platform_objects'],
    actionClass: 'reversible',
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ choices: [{ kind: 'booking.new', email: false }] }, { choices: [{ kind: 'task.due', push: false }] }, { choices: [{ kind: 'booking.new', email: true }] }],
    handler: async (input, context) => {
      checkKinds(input.choices);
      const db = dbOf(context);
      const { accountId, subAccountId } = context.tenant;
      const own = ((await ownSetting(db, accountId, subAccountId, DEFAULTS_KEY)) ?? {}) as Record<string, object>;
      const set: Record<string, object> = { ...own };
      for (const choice of input.choices) {
        const given = Object.fromEntries((['inApp', 'email', 'push', 'sms'] as const).flatMap((way) => (choice[way] === undefined ? [] : [[way, choice[way]]])));
        set[choice.kind] = { ...(own[choice.kind] ?? {}), ...given };
      }
      await writeSetting(context, DEFAULTS_KEY, set);
      return { defaults: (await defaultsIn(db, accountId, subAccountId)).map(({ kind, inApp, email, push, sms }) => ({ kind, inApp, email, push, sms })) };
    },
  });

  const send = platformTool({
    name: 'notifications.send',
    title: 'Send Users a Notification',
    description:
      "Sends staff Users of this Sub-account a Notification, such as a workflow's internal notification. Each reaches the User in the app, by email or by push as they chose for its kind. With sms, it is also texted to each User's own phone, from the number or sender name the sending order picks for that phone, as an internal notification, not a conversation: it needs no Contact or consent, the Send limit does not hold it, each text is charged to the Wallet, and a User who turned texts off for its kind, or has no phone, is not texted, nor is one whose text the send check stops before the carrier, such as from a US number in no approved A2P campaign (sms in the answer says why).",
    input: z.object({ userIds: z.array(Id).min(1), kind: z.string().min(1), title: z.string(), body: z.string(), recordId: Id.optional(), sms: z.boolean().optional() }),
    output: z.object({ notifications: z.array(z.object({ userId: Id, id: Id, sms: TextOutcome.nullable().optional() })) }),
    tables: ['platform_notifications', 'platform_objects'],
    actionClass: 'irreversible',
    scope: 'sub-account',
    permission: { module: 'contacts', action: 'edit' },
    includes: SENDING_NUMBER_READS,
    examples: [
      { userIds: [EXAMPLE_ID], kind: 'workflow', title: 'A lead is waiting', body: 'Call Ada back today.' },
      { userIds: [EXAMPLE_ID], kind: 'workflow', title: 'A lead is waiting', body: 'Call Ada back today.', sms: true },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const subAccountId = context.tenant.subAccountId;
      const staff = await rows<{ id: string }>(
        db,
        `SELECT u.id FROM users u WHERE u.account_id = tenancy.account_id() AND u.id = ANY ($1::uuid[]) AND u.deactivated_at IS NULL
           AND (u.reach = 'all' OR EXISTS (SELECT 1 FROM user_reach r WHERE r.account_id = u.account_id AND r.user_id = u.id AND r.sub_account_id = $2))`,
        [input.userIds, subAccountId],
      );
      const missing = input.userIds.findIndex((id) => !staff.some((s) => s.id === id));
      if (missing >= 0) throw invalid(`userIds.${missing}`, 'Not a User of this Sub-account.');
      const out: { userId: string; id: string; sms?: TextOutcome | null }[] = [];
      for (const userId of [...new Set(input.userIds)]) {
        out.push({ userId, id: await notifyNow(context, userId, input.kind, input.title, input.body, input.recordId ?? null) });
      }
      if (input.sms !== true) return { notifications: out };
      const sends = [];
      for (const n of out) sends.push({ userId: n.userId, notificationId: n.id, wants: (await choiceFor(db, context.tenant.accountId, subAccountId, n.userId, input.kind)).sms });
      const texts = await textUsers(context, sends, input.title, input.body);
      return { notifications: out.map((n) => ({ ...n, sms: texts.get(n.userId) ?? null })) };
    },
  });

  const attention = platformTool({
    name: 'needs-attention.list',
    title: 'List what needs attention',
    description: 'The one ranked list of things to fix here, most urgent first, each with its fix: approvals waiting, disconnected accounts, expiring keys, failing webhooks, erasure requests and more. Only items your Role can fix are shown. In a Sub-account it lists that Sub-account\'s items and your own; the Account\'s items show at Account scope, where wholeAccount adds every Sub-account in your reach.',
    input: z.object({ wholeAccount: queryBoolean().optional() }),
    output: z.object({ items: z.array(AttentionItem) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const role = await roleHere(context);
      const here = context.tenant.subAccountId;
      const tools = new Map(catalog().map((t) => [t.name, t]));
      const single = here !== null && (await one<{ kind: string }>(dbOf(context), 'SELECT kind FROM accounts WHERE id = tenancy.account_id()'))?.kind === 'single-business';
      const items = (await attentionItems(context, (name) => actionWords(tools.get(name)?.title ?? name)))
        .map((item) => runnableFix(item, context, (name) => tools.get(name)))
        .filter((item) => shownHere(item, here, { accountId: context.tenant.accountId, wholeAccount: input.wholeAccount === true, single }))
        .flatMap((item) => {
          const seen = asSeenBy(role, here === null && item.accountSees !== undefined ? { ...item, detail: item.accountSees } : item);
          return seen ? [seen] : [];
        })
        .sort(rank)
        .map((item) => omit(item, 'right', 'forAccount', 'othersSee', 'accountSees'));
      return { items };
    },
  });

  const mailSubject = platformTool({
    name: MAIL_SUBJECT,
    title: "Name a Notification's subject for its email",
    description:
      "For the Notifications mailer only: what a Notification is about, as the User it goes to may see it now (their Role's sight and rights here, each kind's own rule), as notifications.list names it: its name, or that they no longer see it. A conversation or an internal chat is judged by its own rule and named by nothing; any other object that is no Record is answered as kept.",
    input: z.object({ userId: Id, recordId: z.string().min(1).max(200), recordKind: z.string().max(200).nullable() }),
    output: z.object({ seen: z.enum(['named', 'unseen', 'kept']), name: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    principals: ['system'],
    settles: true,
    permission: { module: 'contacts', action: 'view' },
    copy: NOT_COPIED,
    examples: [{ userId: EXAMPLE_ID, recordId: EXAMPLE_ID, recordKind: 'contact' }],
    handler: async (input, context) => {
      const subAccountId = context.tenant.subAccountId;
      if (subAccountId === null) throw notFound();
      const reader = await readerAs(context, { kind: 'user', id: input.userId }, 'notifications.list');
      if (reader === null) return { seen: 'unseen' as const, name: null };
      const about = [{ id: input.recordId, sub_account_id: subAccountId, record_id: input.recordId, record_kind: input.recordKind }];
      const seen = (await subjectsOf(reader, about, { reads: false })).get(input.recordId);
      if (seen === undefined) return { seen: 'kept' as const, name: null };
      if (seen === 'unseen') return { seen: 'unseen' as const, name: null };
      return { seen: 'named' as const, name: seen.subject.name === '' ? null : seen.subject.name };
    },
  });

  return [listTool, read, preferences, preferencesGet, defaults, send, attention, mailSubject, ...textDispatchTools()];
}
