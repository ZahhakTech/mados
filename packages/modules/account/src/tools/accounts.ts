// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { SubAccountMoveError, databaseNow, moveSubAccount, offerSubAccountMove, purgeClosedAccount, withdrawSubAccountMove } from '@mados/db';
import { DueEvent } from '@mados/engine';
import { EXAMPLE_ID, dbOf, invalid, json, kept, lockKey, notFound, one, rows, type RecordUndoTarget } from '@mados/record-core';
import { ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { AccountState, Handover, Id, accountTool } from '../shapes.ts';
import { RUNNING_SUBSCRIPTION } from '../plan-store.ts';
import { ACCOUNT_KIND, allClients, DAY_MS, PURGE_DAYS, isOwner, isSubAccountOwner, loadClient, logClient, requireOwner, requireRoomForSubAccount, BILLING_ROOM, stateOf, writeClient } from '../store.ts';

export const HANDOVER_KIND = 'handover';

const WALLET_NOTICE = 'Money left in the Wallet is not refunded when the Account closes.';

interface AccountStateRow {
  name: string;
  closedAt: string | null;
  purgeAt: string | null;
  handoversLocked: boolean;
  version: number;
}

async function loadAccount(db: ClientBase, lock = false): Promise<AccountStateRow> {
  if (lock) {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('account_state:' || tenancy.account_id()::text, 0))");
    await db.query('SELECT 1 FROM account_state WHERE account_id = tenancy.account_id() FOR UPDATE');
  }
  const row = await one<{ name: string; closed_at: Date | null; purge_at: Date | null; handovers_locked: boolean | null; version: string | null }>(
    db,
    `SELECT a.name, a.closed_at, CASE WHEN a.closed_at IS NULL THEN NULL ELSE s.purge_at END AS purge_at, s.handovers_locked, s.version::text AS version
       FROM accounts a LEFT JOIN account_state s ON s.account_id = a.id WHERE a.id = tenancy.account_id()`,
  );
  if (!row) throw notFound();
  return {
    name: row.name,
    closedAt: row.closed_at?.toISOString() ?? null,
    purgeAt: row.purge_at?.toISOString() ?? null,
    handoversLocked: row.handovers_locked ?? false,
    version: row.version === null ? 0 : Number(row.version),
  };
}

interface AccountLine {
  closedAt: string | null;
  purgeAt: string | null;
  handoversLocked: boolean;
}

async function writeAccount(db: ClientBase, s: AccountLine): Promise<number> {
  await db.query('SELECT account_set_closed($1::timestamptz)', [s.closedAt]);
  await db.query('INSERT INTO account_state (account_id) VALUES (tenancy.account_id()) ON CONFLICT DO NOTHING');
  const row = await one<{ version: string }>(
    db,
    `UPDATE account_state SET closed_at = $1, purge_at = $2, handovers_locked = $3, version = version + 1 WHERE account_id = tenancy.account_id() RETURNING version::text AS version`,
    [s.closedAt, s.purgeAt, s.handoversLocked],
  );
  return Number(row?.version ?? 0);
}

const lineOf = (a: AccountStateRow): AccountLine => ({ closedAt: a.closedAt, purgeAt: a.purgeAt, handoversLocked: a.handoversLocked });

function logAccount(context: ToolContext, before: AccountStateRow, after: AccountLine, version: number): void {
  context.activity.change({
    recordKind: ACCOUNT_KIND,
    recordId: context.tenant.accountId,
    subAccountId: null,
    before: json(lineOf(before)),
    after: json(after),
    versionBefore: before.version,
    versionAfter: version,
  });
}

export const accountUndoTarget: RecordUndoTarget = {
  account: { module: 'account', action: 'manage-settings' },
  owner: true,
  async lockVersion(db) {
    const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM account_state WHERE account_id = tenancy.account_id() FOR UPDATE');
    return row ? Number(row.version) : null;
  },
  async restore(db, _place, _id, state) {
    const s = (state ?? { closedAt: null, purgeAt: null, handoversLocked: false }) as AccountLine;
    if (s.closedAt === null) {
      const late = await one<{ name: string }>(
        db,
        "SELECT a.name FROM accounts a JOIN account_state s ON s.account_id = a.id WHERE a.id = tenancy.account_id() AND a.closed_at IS NOT NULL AND s.purge_at <= now()",
      );
      if (late) throw invalid('entryId', `More than ${PURGE_DAYS} days have passed since ${late.name} closed, so it cannot be reopened.`);
    }
    return { version: await writeAccount(db, s) };
  },
};

const stateOut = (id: string, a: { name: string; closedAt: string | null; purgeAt: string | null }) => ({ id, name: a.name, closedAt: a.closedAt, purgeAt: a.purgeAt });

interface HandoverRow {
  id: string;
  client_id: string;
  from_account_id: string;
  to_account_id: string;
  kind: 'offer' | 'request';
  status: 'open' | 'moving' | 'accepted' | 'cancelled';
  preview: { moves: string[]; stays: string[] };
  version: string;
  created_at: Date;
}

const handoverOut = (h: HandoverRow) => ({
  id: h.id,
  subAccountId: h.client_id,
  fromAccountId: h.from_account_id,
  toAccountId: h.to_account_id,
  kind: h.kind,
  status: h.status,
  preview: h.preview,
  createdAt: h.created_at.toISOString(),
});

async function loadHandover(db: ClientBase, id: string, lock = false): Promise<HandoverRow> {
  const row = await one<HandoverRow>(
    db,
    `SELECT id, client_id, from_account_id, to_account_id, kind, status, preview, version::text AS version, created_at FROM handovers
      WHERE account_id = tenancy.account_id() AND id = $1 ${lock ? 'FOR UPDATE' : ''}`,
    [id],
  );
  if (!row) throw notFound();
  return row;
}

function logHandover(context: ToolContext, h: HandoverRow, status: HandoverRow['status'] | null, version: number): void {
  const state = (s: HandoverRow['status']) => json({ subAccountId: h.client_id, fromAccountId: h.from_account_id, toAccountId: h.to_account_id, kind: h.kind, status: s });
  context.activity.change({
    recordKind: HANDOVER_KIND,
    recordId: h.id,
    subAccountId: context.tenant.subAccountId,
    before: status === null ? null : state(h.status),
    after: state(status ?? h.status),
    versionBefore: status === null ? null : Number(h.version),
    versionAfter: version,
  });
}

export const handoverUndoTarget: RecordUndoTarget = {
  account: { module: 'clients', action: 'manage-settings' },
  owner: true,
  async lockVersion(db, _place, id) {
    await lockKey(db, HANDOVER_KIND, id);
    const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM handovers WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE', [id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, _place, id, state) {
    const now = await loadHandover(db, id, true);
    const wanted = state === null ? 'cancelled' : (state as { status: HandoverRow['status'] }).status;
    if (wanted !== 'cancelled' && now.kind === 'request' && (await loadAccount(db)).handoversLocked) {
      throw invalid('entryId', 'This Account locked handovers, so a move is its to offer; the request cannot be opened again.');
    }
    const version = await one<{ v: string | null }>(db, 'SELECT public.account_handover_status($1, $2, $3)::text AS v', [id, now.status, wanted]);
    if (!version?.v) throw invalid('entryId', 'The handover changed since; it cannot be put back.');
    if (wanted === 'open') await moveRefusal(() => offerSubAccountMove(db, { subAccountId: now.client_id, toAccountId: now.to_account_id }), 'entryId');
    else if (now.status === 'open') await moveRefusal(() => withdrawSubAccountMove(db, { subAccountId: now.client_id }), 'entryId');
    return { version: Number(version.v) };
  },
};

async function uninstallResold(context: ToolContext, subAccountId: string, developerAppIds: readonly string[]): Promise<void> {
  for (const developerAppId of developerAppIds) {
    const listed = await context.tools.call('apps.list', { developerAppId }, { subAccountId });
    if (!listed.ok) {
      if (listed.error.code === 'unknown_tool') return;
      throw new ToolError(listed.error);
    }
    for (const app of (listed.data as { apps: { id: string }[] }).apps) {
      const gone = await context.tools.call('apps.uninstall', { id: app.id }, { subAccountId, key: app.id });
      if (!gone.ok && gone.error.code !== 'not_found') throw new ToolError(gone.error);
    }
  }
}

async function moveRefusal<T>(step: () => Promise<T>, path: string): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof SubAccountMoveError) throw invalid(path, error.message);
    throw error;
  }
}

const PREVIEW = {
  moves: ['Contacts, Companies, Opportunities and every other Record, with their history', 'Conversations and messages', 'Calendars and appointments', 'Workflows, sites and settings', "The Sub-account's own Users"],
  stays: ["The offering Account's staff and their reach", "Rebilling settings and the Account's prices", 'Client plan and resold product subscriptions, which end with the move', 'Wallet money not settled with the client'],
};

const CLOSE_FINAL_TOOL = 'accounts.close.final';
const CLOSE_FINAL_EVENT = 'accounts.close-final';
const PURGE_BATCH = 5_000;
const PROMO_WRITE_OFF = 'wallet.promotional.write-off';

const WALLET_SETTLED = 'wallet.settled.get';

export function accountTools(): AnyTool[] {
  const close = accountTool({
    name: 'accounts.close',
    title: 'Close the Account',
    description: `Closes the Account: every Sub-account pauses and its staff are signed out, and it is purged ${PURGE_DAYS} days later unless reopened. Only an Owner, typing the Account's name. Money left in the Wallet is not refunded. Running Client plan subscriptions and unfinished handovers are refused until they end.`,
    input: z.object({ confirmName: z.string() }),
    output: AccountState.extend({ walletNotice: z.string() }),
    tables: ['account_state', 'client_settings'],
    actionClass: 'reversible',
    sensitive: { kind: 'permanent' },
    permission: { module: 'account', action: 'manage-settings' },
    examples: [{ confirmName: 'Harbor' }],
    owner: true,
    handler: async (input, context) => {
      const db = dbOf(context);
      await requireOwner(db, context.tenant, 'close it');
      const before = await loadAccount(db, true);
      if (before.closedAt !== null) return kept(context, { ...stateOut(context.tenant.accountId, { name: before.name, ...lineOf(before) }), walletNotice: WALLET_NOTICE });
      if (input.confirmName.trim() !== before.name) throw invalid('confirmName', `Type the Account's name, ${before.name}, to close it.`);
      const paying = await rows<{ name: string }>(
        db,
        `SELECT s.name FROM plan_subscriptions p JOIN sub_accounts s ON s.id = p.sub_account_id AND s.account_id = p.account_id
          WHERE p.account_id = tenancy.account_id() AND p.status = ANY ($1::text[]) ORDER BY s.name`,
        [RUNNING_SUBSCRIPTION],
      );
      const handing = await rows<{ client_id: string }>(db, "SELECT client_id FROM handovers WHERE account_id = tenancy.account_id() AND status IN ('open', 'moving')");
      if (paying.length || handing.length) {
        const parts = [
          ...(paying.length ? [`cancel the Client plan subscriptions of ${paying.map((p) => p.name).join(', ')}`] : []),
          ...(handing.length ? [`finish or withdraw ${handing.length} handover${handing.length > 1 ? 's' : ''}`] : []),
        ];
        throw invalid('confirmName', `Before closing, ${parts.join(' and ')}.`);
      }
      const now = await databaseNow(db);
      const after: AccountLine = { closedAt: now.toISOString(), purgeAt: new Date(now.getTime() + PURGE_DAYS * DAY_MS).toISOString(), handoversLocked: before.handoversLocked };
      const version = await writeAccount(db, after);
      logAccount(context, before, after, version);
      const clients = (await allClients(db, 'id')).filter((c) => !c.operatingBusiness && c.pausedAt === null && c.deletedAt === null);
      for (const c of clients) {
        const locked = await loadClient(db, c.id, { lock: true });
        const next = { ...stateOf(locked), pausedAt: now.toISOString() };
        const v = await writeClient(db, c.id, next);
        logClient(context, c.id, { state: stateOf(locked), version: locked.version }, { state: next, version: v });
      }
      return { ...stateOut(context.tenant.accountId, { name: before.name, ...after }), walletNotice: WALLET_NOTICE };
    },
  });

  const reopen = accountTool({
    name: 'accounts.reopen',
    title: 'Reopen a closed Account',
    description: `Reopens a closed Account within ${PURGE_DAYS} days of closing. Its Sub-accounts stay paused until resumed, and its Wallet balance is as it was. Only an Owner.`,
    input: z.object({}),
    output: AccountState,
    tables: ['account_state'],
    actionClass: 'reversible',
    permission: { module: 'account', action: 'manage-settings' },
    examples: [{}],
    owner: true,
    handler: async (_input, context) => {
      const db = dbOf(context);
      await requireOwner(db, context.tenant, 'reopen it');
      const before = await loadAccount(db, true);
      if (before.closedAt === null) return kept(context, stateOut(context.tenant.accountId, { name: before.name, ...lineOf(before) }));
      const past = before.purgeAt !== null && (await one<{ past: boolean }>(db, 'SELECT $1::timestamptz <= now() AS past', [before.purgeAt]))?.past === true;
      if (past) throw invalid('', `More than ${PURGE_DAYS} days have passed since ${before.name} closed, so it cannot be reopened.`);
      const after: AccountLine = { closedAt: null, purgeAt: null, handoversLocked: before.handoversLocked };
      const version = await writeAccount(db, after);
      logAccount(context, before, after, version);
      return stateOut(context.tenant.accountId, { name: before.name, ...after });
    },
  });

  const state = accountTool({
    name: 'accounts.state.get',
    title: 'Read whether the Account is closed',
    description: `Use this to see whether the Account is closed: its name, when it was closed and when its data is purged (${PURGE_DAYS} days after closing), both null while it is open. A closed Account's Owner can still read it, to reopen it with accounts.reopen before the purge.`,
    input: z.object({}),
    output: AccountState,
    tables: [],
    actionClass: 'read',
    permission: { module: 'account', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const row = await loadAccount(dbOf(context));
      return stateOut(context.tenant.accountId, { name: row.name, ...lineOf(row) });
    },
  });

  const closeFinal = accountTool({
    name: CLOSE_FINAL_TOOL,
    title: "Make an Account's close final",
    description: `For the platform's timers only: ${PURGE_DAYS} days after an Account closed, when it can no longer be reopened, its unspent promotional credit is written off (wallet.promotional.write-off) and all of its data is purged, in every module, stored files included, ${PURGE_BATCH} rows at a time; only the invoices, payments, the Wallet's ledger, consent and opt-out records the law requires stay, with its Owners' sign-in to read them. An Account reopened, or closed again later, is left alone.`,
    input: DueEvent,
    output: z.object({ final: z.boolean(), purged: z.number().int().nonnegative() }),
    tables: ['account_state', 'records'],
    actionClass: 'irreversible',
    principals: ['system'],
    purges: true,
    permission: { module: 'account', action: 'manage-settings' },
    includes: [PROMO_WRITE_OFF],
    examples: [{ eventId: EXAMPLE_ID, type: CLOSE_FINAL_EVENT, recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: '2027-01-04T09:00:00.000Z' }],
    handler: async (_input, context) => {
      const db = dbOf(context);
      await loadAccount(db, true);
      const final = await one<{ final: boolean }>(db, `SELECT (closed_at <= now() - interval '${PURGE_DAYS} days') AS final FROM accounts WHERE id = tenancy.account_id()`);
      if (final?.final !== true) return kept(context, { final: false, purged: 0 });
      const written = await context.tools.call(PROMO_WRITE_OFF, {});
      if (!written.ok && written.error.code !== 'unknown_tool') throw new ToolError(written.error);
      const purged = await purgeClosedAccount(db, PURGE_BATCH);
      if (purged > 0) context.activity.event({ type: 'accounts.purged', schemaVersion: 1, data: { rows: purged } });
      else if (!written.ok) return kept(context, { final: true, purged: 0 });
      return { final: true, purged };
    },
  });

  const start = accountTool({
    name: 'handovers.start',
    forAgencies: true,
    title: 'Offer a Sub-account to another Account',
    description:
      "The Account's Owner offers a Sub-account to another Account, or the Sub-account's own Owner asks to move it (unless the Account locked handovers). Both Accounts see the offer and a preview of what moves and what stays; nothing moves before the other Account's Owner accepts.",
    input: z.object({ subAccountId: Id, toAccountId: Id }),
    output: Handover,
    scope: 'either',
    tables: ['handovers'],
    actionClass: 'reversible',
    sensitive: { kind: 'permanent' },
    permission: { module: 'clients', action: 'view' },
    examples: [{ subAccountId: EXAMPLE_ID, toAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const sub = context.tenant.subAccountId;
      let kind: 'offer' | 'request' = 'offer';
      if (sub === null) {
        await requireOwner(db, context.tenant, 'offer a Sub-account to another Account');
      } else {
        if (sub !== input.subAccountId) throw notFound();
        if (!(await isSubAccountOwner(db, context.tenant))) throw new ToolError({ code: 'forbidden', message: "Only the Sub-account's Owner can ask to move it to another Account." });
        const state = await loadAccount(db);
        if (state.handoversLocked) {
          throw new ToolError({ code: 'forbidden', message: `${state.name} manages handovers of its Sub-accounts, so a move is theirs to offer; you can still export your data.` });
        }
        kind = 'request';
      }
      const client = await loadClient(db, input.subAccountId);
      if (client.operatingBusiness) throw invalid('subAccountId', 'The agency’s own business stays with its Account.');
      if (input.toAccountId === context.tenant.accountId) throw invalid('toAccountId', `${input.toAccountId} is this Account; name another Account.`);
      const id = uuidv7();
      const made = await one<{ ok: boolean }>(db, 'SELECT public.account_handover_open($1, $2, $3, $4, $5) AS ok', [id, client.id, input.toAccountId, kind, JSON.stringify(PREVIEW)]);
      if (!made?.ok) throw invalid('toAccountId', `There is no Account ${input.toAccountId}.`);
      await moveRefusal(() => offerSubAccountMove(db, { subAccountId: client.id, toAccountId: input.toAccountId }), 'toAccountId');
      const row = await loadHandover(db, id);
      logHandover(context, row, null, 1);
      const owners = kind === 'request' ? (await rows<{ user_id: string }>(db, "SELECT user_id::text FROM account_user_roles WHERE account_id = tenancy.account_id() AND built_in = 'owner'")).map((r) => r.user_id) : [];
      const notify = owners.length === 0 ? {} : { notify: { userIds: owners, kind: 'handover.requested', title: `${client.name} asks to move to another Account`, body: 'Its Owner asked to move it. Withdraw the request from the handover, or lock handovers to keep moves yours.', recordId: id } };
      context.activity.event({ type: 'handovers.started', schemaVersion: 1, recordKind: HANDOVER_KIND, recordId: id, data: { handoverId: id, kind, toAccountId: input.toAccountId, ...notify } });
      return handoverOut(row);
    },
  });

  const get = accountTool({
    name: 'handovers.get',
    title: 'Read a handover',
    description: "A handover and its preview of what moves and what stays. Either side's Owner reads it; nobody else. A withdrawn offer is gone for the receiving side.",
    input: z.object({ id: Id }),
    output: Handover,
    tables: [],
    actionClass: 'read',
    permission: { module: 'clients', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      if (!(await isOwner(db, context.tenant))) throw notFound();
      const row = await loadHandover(db, input.id);
      if (row.status === 'cancelled' && row.to_account_id === context.tenant.accountId) throw notFound();
      return handoverOut(row);
    },
  });

  const cancel = accountTool({
    name: 'handovers.cancel',
    title: 'Withdraw a handover',
    description: 'The offering side withdraws an open offer, or the receiving side declines it; nothing moves. Either side\'s Owner only.',
    input: z.object({ id: Id }),
    output: Handover,
    tables: ['handovers'],
    actionClass: 'reversible',
    permission: { module: 'clients', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      if (!(await isOwner(db, context.tenant))) throw new ToolError({ code: 'forbidden', message: "Only an Owner of either Account withdraws or declines a handover." });
      await lockKey(db, HANDOVER_KIND, input.id);
      const row = await loadHandover(db, input.id, true);
      if (row.status === 'accepted' || row.status === 'moving') throw invalid('id', 'This handover was already accepted.');
      if (row.status === 'cancelled') return kept(context, handoverOut(row));
      const version = await one<{ v: string | null }>(db, "SELECT public.account_handover_status($1, 'open', 'cancelled')::text AS v", [row.id]);
      if (!version?.v) throw invalid('id', 'This handover is no longer open.');
      await moveRefusal(() => withdrawSubAccountMove(db, { subAccountId: row.client_id }), 'id');
      logHandover(context, row, 'cancelled', Number(version.v));
      return handoverOut({ ...row, status: 'cancelled' });
    },
  });

  const lock = accountTool({
    name: 'handovers.lock.set',
    forAgencies: true,
    title: 'Lock or unlock handovers',
    description: "Locked, a Sub-account's own Owner cannot ask to move it to another Account; the Account's Owner still can offer it, and its data export stays open.",
    input: z.object({ locked: z.boolean() }),
    output: z.object({ locked: z.boolean() }),
    tables: ['account_state'],
    actionClass: 'reversible',
    permission: { module: 'clients', action: 'manage-settings' },
    examples: [{ locked: true }],
    owner: true,
    handler: async (input, context) => {
      const db = dbOf(context);
      await requireOwner(db, context.tenant, 'lock handovers');
      const before = await loadAccount(db, true);
      if (before.handoversLocked === input.locked) return kept(context, { locked: input.locked });
      const after: AccountLine = { ...lineOf(before), handoversLocked: input.locked };
      const version = await writeAccount(db, after);
      logAccount(context, before, after, version);
      return { locked: input.locked };
    },
  });

  const lockGet = accountTool({
    name: 'handovers.lock.get',
    forAgencies: true,
    title: 'Read whether handovers are locked',
    description: "Whether a Sub-account's own Owner may ask to move it to another Account: locked, only the Account's Owner offers handovers.",
    input: z.object({}),
    output: z.object({ locked: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'clients', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => ({ locked: (await loadAccount(dbOf(context))).handoversLocked }),
  });

  const HandoverNames = z.object({ subAccount: z.string().nullable(), fromAccount: z.string().nullable(), toAccount: z.string().nullable() });

  const list = accountTool({
    name: 'handovers.list',
    title: 'List handovers',
    description:
      "The Account's handovers, newest first: offers it made and offers made to it, with what moves and what stays and the Sub-account's and both Accounts' names. Either side's Owner reads them; a withdrawn offer is gone for the receiving side. status narrows them, such as to the open ones.",
    input: z.object({ status: z.enum(['open', 'moving', 'accepted', 'cancelled']).optional(), subAccountId: Id.optional() }),
    output: z.object({ handovers: z.array(Handover.extend({ names: HandoverNames })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'clients', action: 'view' },
    examples: [{ status: 'open' }, {}],
    handler: async (input, context) => {
      const db = dbOf(context);
      if (!(await isOwner(db, context.tenant))) throw new ToolError({ code: 'forbidden', message: "Only an Owner of the Account reads its handovers." });
      const found = await rows<HandoverRow>(
        db,
        `SELECT id, client_id, from_account_id, to_account_id, kind, status, preview, version::text AS version, created_at FROM handovers
          WHERE account_id = tenancy.account_id()
            AND ($1::text IS NULL OR status = $1)
            AND ($2::uuid IS NULL OR client_id = $2)
            AND NOT (status = 'cancelled' AND to_account_id = tenancy.account_id())
          ORDER BY created_at DESC, id DESC LIMIT 500`,
        [input.status ?? null, input.subAccountId ?? null],
      );
      const named = await rows<{ id: string; sub_account_name: string | null; from_account_name: string | null; to_account_name: string | null }>(
        db,
        'SELECT id, sub_account_name, from_account_name, to_account_name FROM public.account_handover_names($1::uuid[])',
        [found.map((h) => h.id)],
      );
      const byId = new Map(named.map((n) => [n.id, n]));
      return {
        handovers: found.map((h) => {
          const n = byId.get(h.id);
          return { ...handoverOut(h), names: { subAccount: n?.sub_account_name ?? null, fromAccount: n?.from_account_name ?? null, toAccount: n?.to_account_name ?? null } };
        }),
      };
    },
  });

  const accept = accountTool({
    name: 'handovers.accept',
    title: 'Accept a Sub-account from another Account',
    description:
      "The receiving Account's Owner accepts a handover, and the Sub-account moves whole in one job. It cannot be undone, only offered back. A Sub-account Wallet balance not settled with the client is refused.",
    input: z.object({ id: Id }),
    output: Handover,
    tables: ['handovers'],
    actionClass: 'irreversible',
    undo: { none: 'A handover is not undone: the Account that received the Sub-account can offer it back, which moves it again.' },
    permission: { module: 'clients', action: 'view' },
    includes: [BILLING_ROOM, WALLET_SETTLED, 'apps.list', 'apps.uninstall'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      if (!(await isOwner(db, context.tenant))) throw new ToolError({ code: 'forbidden', message: "Only the receiving Account's Owner accepts a handover." });
      await lockKey(db, HANDOVER_KIND, input.id);
      const row = await loadHandover(db, input.id, true);
      if (row.to_account_id !== context.tenant.accountId) throw notFound();
      if (row.status === 'cancelled') throw invalid('id', 'This offer was withdrawn.');
      if (row.status !== 'open') return kept(context, handoverOut(row));
      const settled = await context.tools.call(WALLET_SETTLED, { subAccountId: row.client_id });
      if (!settled.ok && settled.error.code !== 'unknown_tool') throw new ToolError(settled.error);
      if (settled.ok && (settled.data as { settled: boolean }).settled === false) {
        throw invalid('id', "This Sub-account's Wallet holds a balance its Account has not settled with the client. Ask the Account that offered it to settle that balance first; nothing moved.");
      }
      await requireRoomForSubAccount(context, 'id');
      await moveRefusal(() => moveSubAccount(db, { subAccountId: row.client_id, action: 'handovers.accept', entryId: uuidv7() }), 'id');
      const accepted = await one<{ v: string | null; apps: string[] }>(db, 'SELECT handover_version::text AS v, app_ids AS apps FROM public.account_handover_accept($1)', [row.id]);
      if (!accepted?.v) throw invalid('id', 'This handover is no longer open.');
      logHandover(context, row, 'accepted', Number(accepted.v));
      await uninstallResold(context, row.client_id, accepted.apps);
      return handoverOut({ ...row, status: 'accepted' });
    },
  });

  const switchToAgency = accountTool({
    name: 'accounts.agency.switch',
    title: 'Switch the Account to an agency',
    description:
      "Makes a single business's own Account an agency's: it can then make more Sub-accounts for its clients, and the tools for agencies (Brands, Client plans, reselling, rebilling, handovers, making and sharing Snapshots) open to it. Only an Owner. An agency's Account stays one: it is not switched back.",
    input: z.object({}),
    output: z.object({ kind: z.literal('agency') }),
    tables: ['accounts'],
    actionClass: 'irreversible',
    undo: { none: "An agency's Account stays one; it is never switched back to a single business." },
    permission: { module: 'account', action: 'manage-settings' },
    owner: true,
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      await requireOwner(db, context.tenant, 'switch it to an agency');
      const changed = await one<{ changed: boolean }>(db, 'SELECT account_switch_to_agency() AS changed');
      if (changed?.changed !== true) return kept(context, { kind: 'agency' as const });
      context.activity.event({ type: 'accounts.agency.switched', schemaVersion: 1, subAccountId: null, data: { accountId: context.tenant.accountId } });
      return { kind: 'agency' as const };
    },
  });

  return [close, reopen, state, closeFinal, start, get, list, cancel, lock, lockGet, accept, switchToAgency];
}
