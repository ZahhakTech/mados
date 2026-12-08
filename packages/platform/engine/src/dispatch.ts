// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantDatabase } from '@mados/db';
import { PRINCIPAL_KINDS, sendLimitMayHold, type TenantContext } from '@mados/shared';
import {
  NeedsPerson,
  ToolError,
  createRuntime,
  walletRefusalText,
  type OperationStore,
  type PermissionCheck,
  type Registry,
  type Reservations,
  type Runtime,
  type ToolContext,
  type ToolErrorBody,
  type WalletRefusal,
} from '@mados/tools';
import type pg from 'pg';
import * as z from 'zod';
import { createSendBound, eachLimited, type SendWindow } from './bound.ts';
import { wallNow } from './wall.ts';
import { drainWithin, waitBetweenPasses } from './runner-wait.ts';
import { WEBHOOK_CHANNEL, foundProviderId, type SendProvider, type SendRequest, type SendResult } from './send.ts';
import { recordSendIssue } from './operations.ts';
import { PARKED, frozenWhy, type Frozen } from './frozen.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const DISPATCHER: TenantContext['principal'] = { kind: 'system', id: 'dispatcher' };

export function dispatchTools(module: string): { prepare: string; settle: string; wait: string } {
  return { prepare: `${module}.dispatch.prepare`, settle: `${module}.dispatch.settle`, wait: `${module}.dispatch.wait` };
}

export const DispatchWait = z.object({ id: z.uuid(), retryAfterSeconds: z.number().nonnegative() });

export const DispatchMessage = z.object({
  channel: z.string().min(1),
  to: z.string().min(1),
  body: z.string(),
  from: z.string().optional(),
  account: z.string().optional(),
  subject: z.string().optional(),
  html: z.string().optional(),
  fromName: z.string().optional(),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  replyTo: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  media: z.array(z.object({ fileName: z.string(), contentType: z.string(), contentBase64: z.string() })).optional(),
  template: z.object({ name: z.string(), language: z.string().optional(), variables: z.record(z.string(), z.string()) }).optional(),
  tag: z.string().optional(),
  reply: z.enum(['public', 'private']).optional(),
  answers: z
    .object({ providerId: z.string().min(1), threadId: z.string().optional(), messageId: z.string().optional(), references: z.array(z.string()).optional() })
    .optional(),
  tracking: z.object({ opens: z.boolean(), clicks: z.boolean() }).optional(),
});
export type DispatchMessage = z.infer<typeof DispatchMessage>;

export const DispatchSender = z.object({
  kind: z.enum(PRINCIPAL_KINDS),
  id: z.string().min(1),
  onBehalfOf: z.string().min(1).optional(),
  tool: z.string().min(1),
});
export type DispatchSender = z.infer<typeof DispatchSender>;

export const DispatchDestination = z.union([
  z.object({ phone: z.string().min(1) }).strict(),
  z.object({ email: z.string().min(1) }).strict(),
  z.object({ handle: z.object({ channel: z.string().min(1), value: z.string().min(1) }).strict() }).strict(),
]);
export type DispatchDestination = z.infer<typeof DispatchDestination>;

export const DispatchConsent = z.union([
  z.object({
    channel: z.string().min(1),
    purpose: z.string().min(1),
    checks: z
      .array(z.object({ destination: DispatchDestination, contactId: z.uuid().optional() }))
      .min(1)
      .max(100),
  }),
  z.object({ none: z.string().min(1) }),
]);
export type DispatchConsent = z.infer<typeof DispatchConsent>;

const DispatchChargeItem = z.object({ item: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/), units: z.number().int().positive().max(100_000) });
export const DispatchCharge = z.union([DispatchChargeItem, z.object({ none: z.string().min(1) })]);
export type DispatchCharge = z.infer<typeof DispatchCharge>;

export const DispatchPrepared = z.object({
  dispatch: z.union([
    z.object({ send: DispatchMessage, sender: DispatchSender.optional(), consent: DispatchConsent.optional(), charge: DispatchCharge.optional() }),
    z.object({ stop: z.object({ status: z.string().min(1), reason: z.string(), code: z.string().min(1).optional() }) }),
    z.object({ later: z.object({ at: BoundedOffsetInstant, reason: z.string() }) }),
    z.object({ gone: z.object({ reason: z.string() }) }),
  ]),
});
export type DispatchPrepared = z.infer<typeof DispatchPrepared>;

export const DISPATCH_OUTCOMES = ['sent', 'refused', 'failed', 'unknown', 'stopped'] as const;
export const DispatchSettlement = z.object({
  id: z.uuid(),
  outcome: z.enum(DISPATCH_OUTCOMES),
  providerId: z.string().min(1).optional(),
  recipient: z.string().min(1).max(200).optional(),
  reason: z.string().optional(),
  code: z.string().optional(),
  status: z.string().optional(),
  reservationId: z.uuid().optional(),
  charge: DispatchChargeItem.optional(),
  destination: DispatchDestination.optional(),
});
export type DispatchSettlement = z.infer<typeof DispatchSettlement>;

export const DispatchRef = z.object({ id: z.uuid() });

interface Queryable {
  query<R extends object = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

const PLATFORM_OWN: ReadonlySet<string> = new Set(['system', 'provider']);

export function scheduledBy(tenant: Pick<TenantContext, 'principal'>, tool: string): DispatchSender | null {
  const { kind, id, onBehalfOf } = tenant.principal;
  if (PLATFORM_OWN.has(kind)) return null;
  return { kind, id, ...(onBehalfOf === undefined ? {} : { onBehalfOf }), tool };
}

export async function enqueueSend(
  tx: Queryable,
  send: {
    id: string;
    module: string;
    channel: string;
    purpose: string;
    afterSeconds?: number | null;
    reservationId?: string | null;
    sender?: DispatchSender | null;
    contactId?: string | null;
  },
): Promise<boolean> {
  const sender = send.sender === undefined || send.sender === null ? null : JSON.stringify(DispatchSender.parse(send.sender));
  const { rows } = await tx.query<{ queued: boolean }>('SELECT engine.dispatch_enqueue($1, $2, $3, $4, $5, $6, $7::jsonb, $8) AS queued', [
    send.id,
    send.module,
    send.channel,
    send.purpose,
    send.afterSeconds ?? null,
    send.reservationId ?? null,
    sender,
    send.contactId ?? null,
  ]);
  return rows[0]?.queued === true;
}

export async function moveSendContacts(tx: Queryable, module: string, ids: readonly string[], contactId: string): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await tx.query<{ id: string }>('SELECT engine.move_send_contacts($1, $2::uuid[], $3::uuid) AS id', [module, [...ids], contactId]);
  return rows.map((row) => row.id);
}

export const SEND_LIMIT_CHECK = 'send-limits.check';

export async function holdOutsideSendLimit(context: ToolContext, send: { to: readonly string[]; handleOf?: string }): Promise<void> {
  const live = context.tenant.principal.kind === 'live-ai-agent';
  if ((send.to.length === 0 && send.handleOf === undefined) || (!live && (context.approved === true || !sendLimitMayHold(context.tenant, context.grantId)))) return;
  const judged = await context.tools.call(SEND_LIMIT_CHECK, { to: [...new Set(send.to)], ...(send.handleOf === undefined ? {} : { handleOf: send.handleOf }) });
  if (!judged.ok) {
    if (judged.error.code === 'unknown_tool') return;
    if (live) throw new ToolError({ code: 'forbidden', message: `Not sent: where this Live AI agent may send could not be read (${judged.error.message}).` });
    throw new NeedsPerson('send-outside-limit', `The Send limit could not be read (${judged.error.message}), so this send waits for a person to approve it.`);
  }
  const { holds, outside } = judged.data as { holds: boolean; outside: string[] };
  if (!holds) return;
  const named = `${outside.slice(0, 5).join(', ')}${outside.length > 5 ? ' and others' : ''}`;
  if (live) throw new ToolError({ code: 'forbidden', message: `A Live AI agent sends only to the Contact it is talking to, at what is stored for them: not to ${named}.` });
  const where = context.tenant.startedOn === undefined ? "the Sub-account's Users" : "the Sub-account's Users and the stored addresses its Record had when the run started";
  throw new NeedsPerson('send-outside-limit', `The Send limit is on, so a send to ${named} waits for a person to approve it: an agent sends without one only to ${where}.`);
}

async function dispatchDone(tx: Queryable, id: string, fence: string, unknown: boolean): Promise<boolean> {
  const { rows } = await tx.query<{ ok: boolean }>('SELECT engine.dispatch_done($1, $2, $3) AS ok', [id, fence, unknown]);
  return rows[0]?.ok === true;
}

export async function dispatchState(tx: Queryable, id: string): Promise<{ state: 'queued' | 'sending' | 'unknown'; sendingSeconds: number | null } | null> {
  const { rows } = await tx.query<{ state: number; send_state: number; sending_s: number | null }>(
    `SELECT state, send_state, extract(epoch FROM now() - send_started_at)::float8 AS sending_s FROM engine.dispatch
      WHERE sub_account_id = tenancy.sub_account_id() AND account_id = tenancy.account_id() AND id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.state === 1) return { state: 'unknown', sendingSeconds: row.sending_s };
  return row.send_state === 1 ? { state: 'sending', sendingSeconds: row.sending_s } : { state: 'queued', sendingSeconds: null };
}

export async function unsettledSends(tx: Queryable, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const { rows } = await tx.query<{ n: string }>(
    `SELECT count(*) AS n FROM engine.dispatch
      WHERE sub_account_id = tenancy.sub_account_id() AND account_id = tenancy.account_id() AND id = ANY ($1::uuid[]) AND state = 0`,
    [[...ids]],
  );
  return Number(rows[0]?.n ?? 0);
}

export async function notYetSent(tx: Queryable, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM engine.dispatch
      WHERE sub_account_id = tenancy.sub_account_id() AND account_id = tenancy.account_id() AND id = ANY ($1::uuid[]) AND state = 0 AND send_state = 0`,
    [[...ids]],
  );
  return rows.map((r) => r.id);
}

export async function withdrawSends(tx: Queryable, module: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await tx.query<{ id: string }>('SELECT engine.withdraw_sends($1, $2::uuid[]) AS id', [module, [...ids]]);
  return rows.map((r) => r.id);
}

export async function awaitingProvider(tx: Queryable, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM engine.dispatch
      WHERE sub_account_id = tenancy.sub_account_id() AND account_id = tenancy.account_id() AND id = ANY ($1::uuid[]) AND state = 0 AND send_state = 1`,
    [[...ids]],
  );
  return new Set(rows.map((r) => r.id));
}

const APP_EVENTS_MODULE = 'webhooks';

const appEvents = (row: { module: string; channel: string }): boolean => row.module === APP_EVENTS_MODULE && row.channel === WEBHOOK_CHANNEL;

export const CONSENT_AT_DISPATCH = 'consent.dispatch.check';

const gateKey = (id: string): string => `send:${id}`;

export function mayResend(purpose: string): boolean {
  return (purpose === 'transactional' || purpose.startsWith('informational:')) && !/remind/.test(purpose);
}

export const DEFAULT_RATES: Readonly<Record<string, number>> = {
  sms: 1,
  mms: 1,
  whatsapp: 80,
  facebook: 40,
  instagram: 40,
  telegram: 30,
  tiktok: 10,
  email: 14,
};

export interface DispatcherOptions {
  system: pg.Pool;
  database: TenantDatabase;
  registry: Registry;
  permissions: PermissionCheck;
  operations: OperationStore;
  providers: Readonly<Partial<Record<string, SendProvider>>>;
  reservations?: Reservations | null;
  workerId?: string;
  loops?: number;
  batchSize?: number;
  concurrency?: number;
  leaseSeconds?: number;
  sendTimeoutMs?: number;
  stallLimitMs?: number;
  lookupLagSeconds?: number;
  quarantineSeconds?: number;
  maxAttempts?: number;
  rates?: Readonly<Record<string, number>>;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
}

export interface DispatcherStats {
  claimed: number;
  sent: number;
  refused: number;
  stopped: number;
  failed: number;
  unknown: number;
  foundSent: number;
  resent: number;
  withheld: number;
  timedOut: number;
  throttled: number;
  deferred: number;
  fencedOut: number;
  errors: number;
}

export interface Dispatcher {
  readonly stats: Readonly<DispatcherStats>;
  start(): Promise<void>;
  stop(graceMs?: number): Promise<void>;
  runOnce(): Promise<number>;
}

interface Claimed {
  sub_account_id: string;
  account_id: string;
  id: string;
  module: string;
  channel: string;
  purpose: string;
  reservation_id: string | null;
  sender: unknown;
  contact_id: string | null;
  fence: string;
  queued_us: string;
  attempts: number;
  send_state: number;
  send_started_at: Date | null;
  send_quarantine_s: number | null;
  outcome: DispatchSettlement | null;
  source: { enrollmentId?: string; stepId?: string } | null;
  resends: number;
  handed?: boolean;
  db_now: Date;
  lease_until: Date;
  frozen: Frozen | null;
  missed: Frozen | null;
  rateBucket: string | null;
}

function opOf(row: Pick<Claimed, 'id' | 'queued_us' | 'fence'>): string {
  return `dispatch.${row.id}.${row.queued_us}.${row.fence}`;
}

const MISSED: Record<Frozen, string> = {
  trash: 'Not sent: its Sub-account was in the trash when it was due to go.',
  paused: 'Not sent: its Sub-account was paused when it was due to go.',
};

type Settle =
  | { type: 'settle'; settlement: DispatchSettlement; walletRefused?: WalletRefusal }
  | { type: 'defer'; delayS: number; unmark: boolean; resetAttempts?: boolean; error?: Record<string, unknown> | null; outcome?: DispatchSettlement; resent?: boolean }
  | { type: 'park'; why: Frozen }
  | { type: 'drop'; error: Record<string, unknown> };

class FencedOut extends Error {
  override name = 'FencedOut';
}

const MAX_BACKOFF_S = 300;

export const MAX_RESENDS = 1;

export const LOOKUP_GIVE_UP_SECONDS = 2 * 3_600;

const CANNOT_TELL = 'We cannot tell whether it went, so it is not sent again.';

const LASTING = new Set<ToolErrorBody['code']>(['not_found', 'invalid_input', 'unknown_tool', 'operation_conflict']);

export function createDispatcher(options: DispatcherOptions): Dispatcher {
  const { system, providers } = options;
  const workerId = options.workerId ?? `dispatcher-${process.pid}`;
  const loops = options.loops ?? 2;
  const batchSize = options.batchSize ?? 50;
  const concurrency = options.concurrency ?? 8;
  const maxAttempts = options.maxAttempts ?? 8;
  const rates = options.rates ?? DEFAULT_RATES;
  const log = options.log ?? (() => undefined);
  system.on('error', (error) => log({ ev: 'system_pool_error', msg: error.message }));
  const bound = createSendBound({
    workerId,
    sends: Object.keys(providers).length > 0,
    log,
    ...(options.leaseSeconds === undefined ? {} : { leaseSeconds: options.leaseSeconds }),
    ...(options.sendTimeoutMs === undefined ? {} : { sendTimeoutMs: options.sendTimeoutMs }),
    ...(options.stallLimitMs === undefined ? {} : { stallLimitMs: options.stallLimitMs }),
    ...(options.lookupLagSeconds === undefined ? {} : { lookupLagSeconds: options.lookupLagSeconds }),
    ...(options.quarantineSeconds === undefined ? {} : { quarantineSeconds: options.quarantineSeconds }),
  });
  const stats: DispatcherStats = {
    claimed: 0,
    sent: 0,
    refused: 0,
    stopped: 0,
    failed: 0,
    unknown: 0,
    foundSent: 0,
    resent: 0,
    withheld: 0,
    timedOut: 0,
    throttled: 0,
    deferred: 0,
    fencedOut: 0,
    errors: 0,
  };
  const runtime: Runtime = createRuntime({
    registry: options.registry,
    permissions: options.permissions,
    operations: options.operations,
    database: options.database,
    ...(options.now ? { now: options.now } : {}),
    onUnexpectedError: (error, tool) => {
      if (error instanceof FencedOut) return;
      stats.errors++;
      log({ ev: 'dispatch_tool_error', tool, msg: error instanceof Error ? error.message : String(error) });
    },
  });

  const buckets = new Map<string, { tokens: number; at: number; nextSlot: number }>();
  function take(channel: string, key: string, booked: boolean): number {
    const rate = rates[channel] ?? Number.POSITIVE_INFINITY;
    if (!(rate > 0) || rate === Number.POSITIVE_INFINITY) return 0;
    const now = performance.now();
    const burst = Math.max(1, rate);
    const bucket = buckets.get(key) ?? { tokens: burst, at: now, nextSlot: now };
    bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) / 1000) * rate);
    bucket.at = now;
    buckets.set(key, bucket);
    if (bucket.tokens >= 1 && (booked || bucket.nextSlot <= now)) {
      bucket.tokens -= 1;
      return 0;
    }
    const tokenWait = Math.max(0, (1 - bucket.tokens) / rate);
    if (booked) return tokenWait;
    const slot = Math.max(now + tokenWait * 1000, bucket.nextSlot);
    bucket.nextSlot = slot + 1000 / rate;
    return (slot - now) / 1000;
  }

  const turnSize = Math.min(batchSize, concurrency * 2);
  let lastBusySubAccount: string | undefined;

  async function claim(): Promise<Claimed[]> {
    const extra = extraSeconds();
    const previous = lastBusySubAccount;
    const eligible = `state = 0 AND run_at <= now() AND lease_until < now()
          AND (send_state = 1 OR NOT (held.purposes && ARRAY[purpose, '*']))`;
    const nextBusiness = previous === undefined ? '' : `next_place AS MATERIALIZED (
         (SELECT sub_account_id, 0 AS wrapped FROM engine.dispatch, held
           WHERE ${eligible} AND sub_account_id > $5::uuid ORDER BY sub_account_id LIMIT 1)
         UNION ALL
         (SELECT sub_account_id, 1 AS wrapped FROM engine.dispatch, held
           WHERE ${eligible} AND sub_account_id < $5::uuid ORDER BY sub_account_id LIMIT 1)
         ORDER BY wrapped LIMIT 1),`;
    const inBusiness = previous === undefined ? '' : 'AND sub_account_id = coalesce((SELECT sub_account_id FROM next_place), $5::uuid)';
    const { rows } = await system.query<Claimed>(
      `WITH held AS (SELECT engine.held_purposes() AS purposes),
       ${nextBusiness}
       c AS (
         SELECT sub_account_id, account_id, id FROM engine.dispatch, held
          WHERE ${eligible} ${inBusiness}
          ORDER BY run_at LIMIT $1 FOR UPDATE OF dispatch SKIP LOCKED)
       UPDATE engine.dispatch d
          SET fence = d.fence + 1, lease_until = now() + make_interval(secs => $2), lease_owner = $3,
              attempts = least(d.attempts + 1, 32000), claim_quarantine_s = $4
         FROM c
        WHERE d.sub_account_id = c.sub_account_id AND d.account_id = c.account_id AND d.id = c.id
       RETURNING d.sub_account_id, d.account_id, d.id, d.module, d.channel, d.purpose, d.reservation_id, d.sender, d.contact_id, d.fence::text AS fence,
                 (extract(epoch FROM d.created_at) * 1000000)::bigint::text AS queued_us, d.attempts,
                 d.send_state, d.send_started_at, d.send_quarantine_s, d.outcome, d.source, d.resends, now() AS db_now, d.lease_until,
                 engine.place_frozen(d.account_id, d.sub_account_id) AS frozen,
                 CASE WHEN d.last_error ->> 'code' = 'rate_slot' THEN d.last_error ->> 'bucket' END AS "rateBucket",
                 CASE WHEN d.last_error ->> 'code' = 'missed' THEN coalesce(d.last_error ->> 'why', 'paused') END AS missed`,
      [previous === undefined ? batchSize : turnSize, bound.leaseSeconds + extra, workerId, bound.quarantineSeconds + extra, ...(previous === undefined ? [] : [previous])],
    );
    const first = rows[0];
    if (first && (previous !== undefined || rows.length >= turnSize)) lastBusySubAccount = first.sub_account_id;
    else if (!first && lastBusySubAccount === previous) lastBusySubAccount = undefined;
    return rows;
  }

  function timeoutOf(provider: SendProvider): number {
    const own = provider.timeoutMs;
    return own !== undefined && Number.isFinite(own) && own > 0 ? own : bound.sendTimeoutMs;
  }

  function extraSeconds(): number {
    let slowest = bound.sendTimeoutMs;
    for (const channel of Object.keys(providers)) {
      const provider = providers[channel];
      if (provider) slowest = Math.max(slowest, timeoutOf(provider));
    }
    return Math.ceil((slowest - bound.sendTimeoutMs) / 1000);
  }

  async function runOnce(): Promise<number> {
    await bound.arm();
    const claimedAt = performance.now();
    const claimedWall = wallNow();
    const rows = await claim();
    const first = rows[0];
    if (!first) return 0;
    stats.claimed += rows.length;
    const window = bound.window(claimedAt, claimedWall, first.lease_until.getTime() - first.db_now.getTime());
    await eachLimited(rows, concurrency, async (row) => {
      try {
        const settle = await handle(row, window);
        await apply(row, settle);
      } catch (error) {
        stats.errors++;
        log({ ev: 'dispatch_failed', id: row.id, msg: error instanceof Error ? error.message : String(error) });
        await apply(row, { type: 'defer', delayS: backoff(row.attempts), unmark: false, error: { code: 'internal', message: 'The dispatcher could not handle this send.' } }).catch(
          () => undefined,
        );
      }
    });
    return rows.length;
  }

  const tenantOf = (row: Claimed): TenantContext => ({ accountId: row.account_id, subAccountId: row.sub_account_id, principal: DISPATCHER, permissionVersion: 1 });

  async function handle(row: Claimed, window: SendWindow): Promise<Settle> {
    if (row.frozen !== null && !(row.frozen === 'paused' && appEvents(row))) return { type: 'park', why: row.frozen };
    if (row.outcome) return { type: 'settle', settlement: row.outcome };
    const provider = providers[row.channel];
    if (row.send_state === 1) return foundSending(row, provider);
    return fresh(row, window, provider);
  }

  async function foundSending(row: Claimed, provider: SendProvider | undefined): Promise<Settle> {
    const startedAt = row.send_started_at?.getTime() ?? row.db_now.getTime();
    const end = bound.quarantineEnd(startedAt, row.send_quarantine_s);
    if (row.db_now.getTime() < end) return { type: 'defer', delayS: (end - row.db_now.getTime()) / 1000, unmark: false };
    if (!provider) return { type: 'settle', settlement: { id: row.id, outcome: 'unknown', reason: `No provider is set up for ${row.channel} to look this message up.` } };
    const found = await provider.lookup(row.id, { attemptAt: startedAt }).catch(() => null);
    if (found === null) {
      if (row.db_now.getTime() - startedAt >= LOOKUP_GIVE_UP_SECONDS * 1000) {
        return { type: 'settle', settlement: { id: row.id, outcome: 'unknown', reason: `Its provider could not be asked whether it went. ${CANNOT_TELL}` } };
      }
      return { type: 'defer', delayS: backoff(row.attempts), unmark: false };
    }
    const unknown = typeof found === 'object' && found !== null && 'unknown' in found;
    if (found && !unknown) {
      stats.foundSent++;
      const providerId = foundProviderId(found);
      return { type: 'settle', settlement: { id: row.id, outcome: 'sent', ...(providerId === undefined ? {} : { providerId }) } };
    }
    if (unknown || provider.retryWithoutReceipt !== true || !mayResend(row.purpose) || row.resends >= MAX_RESENDS) {
      return { type: 'settle', settlement: { id: row.id, outcome: 'unknown', reason: CANNOT_TELL } };
    }
    stats.resent++;
    return { type: 'defer', delayS: 0, unmark: true, resent: true };
  }

  async function fresh(row: Claimed, window: SendWindow, provider: SendProvider | undefined): Promise<Settle> {
    const tools = dispatchTools(row.module);
    const prepared = await runtime.run(tools.prepare, { id: row.id }, { tenant: tenantOf(row), surface: 'workflow' });
    if (!prepared.ok) {
      const frozen = await frozenWhy(system, row);
      return frozen !== null && !(frozen === 'paused' && appEvents(row)) ? { type: 'park', why: frozen } : retry(row, prepared.error);
    }
    const parsed = DispatchPrepared.safeParse(prepared.data);
    if (!parsed.success) return giveUp(row, `${tools.prepare} did not answer a message to send.`);
    const answer = parsed.data.dispatch;
    if ('stop' in answer) return { type: 'settle', settlement: { id: row.id, outcome: 'stopped', status: answer.stop.status, reason: answer.stop.reason, ...(answer.stop.code === undefined ? {} : { code: answer.stop.code }) } };
    if ('gone' in answer) return { type: 'drop', error: { code: 'gone', message: answer.gone.reason } };
    if ('later' in answer) {
      const delayS = Math.max(0, (new Date(answer.later.at).getTime() - row.db_now.getTime()) / 1000);
      return { type: 'defer', delayS, unmark: true, resetAttempts: true, error: { code: 'later', message: answer.later.reason } };
    }
    const message = answer.send;
    if (row.missed !== null && !appEvents(row)) return { type: 'settle', settlement: { id: row.id, outcome: 'stopped', status: 'blocked', reason: MISSED[row.missed] } };
    const kept = row.sender === null ? null : DispatchSender.safeParse(row.sender);
    if (kept?.success === false) return giveUp(row, 'Not sent: who it was scheduled by could not be read.');
    const sender = answer.sender ?? kept?.data;
    if (sender !== undefined) {
      const refused = await senderRefusal(row, sender);
      if (refused !== null) return { type: 'settle', settlement: { id: row.id, outcome: 'stopped', status: 'cancelled', reason: refused } };
    }
    if (!provider) return giveUp(row, `No provider is set up to send ${row.channel} messages.`);
    const gated = await gate(row, answer, sender);
    if (gated !== null) return gated;
    const rateBucket = `${message.channel}:${message.account ?? row.sub_account_id}`;
    const wait = take(message.channel, rateBucket, row.rateBucket === rateBucket);
    if (wait > 0) {
      stats.throttled++;
      return { type: 'defer', delayS: wait, unmark: true, resetAttempts: true, error: { code: 'rate_slot', bucket: rateBucket } };
    }
    const timeoutMs = timeoutOf(provider);
    if (!bound.allowed(window, timeoutMs)) {
      stats.withheld++;
      return { type: 'defer', delayS: 1, unmark: true };
    }
    const marked = await markSending(row);
    if (marked === null) return { type: 'drop', error: { code: 'fenced' } };
    const gateHold = heldHere.get(row.id);
    if (gateHold !== undefined && row.reservation_id !== null) {
      heldHere.delete(row.id);
      await options.reservations
        ?.attempted({ tenant: tenantOf(row), subAccountId: row.sub_account_id, key: gateHold, id: row.reservation_id })
        .catch((error: unknown) => log({ ev: 'dispatch_attempted_unrecorded', id: row.id, msg: error instanceof Error ? error.message : String(error) }));
    }
    const given = Object.fromEntries(Object.entries(message).filter(([, value]) => value !== undefined)) as unknown as Omit<SendRequest, "ref" | "purpose">;
    const request: SendRequest = { ...given, ref: row.id, purpose: row.purpose, subAccountId: row.sub_account_id };
    const charge = answer.charge !== undefined && 'item' in answer.charge ? { charge: answer.charge } : {};
    const sentAs = (result: Extract<SendResult, { status: 'sent' }>): DispatchSettlement => ({
      id: row.id,
      outcome: 'sent',
      ...(result.providerId === undefined ? {} : { providerId: result.providerId }),
      ...(result.recipient === undefined ? {} : { recipient: result.recipient }),
      ...charge,
    });
    const refusedAs = (result: Extract<SendResult, { status: 'refused' }>): DispatchSettlement => ({ id: row.id, outcome: 'refused', reason: result.reason, ...(result.code === undefined ? {} : { code: result.code }) });
    const late = (result: SendResult): void => {
      if (result.status === 'sent') void keepLate(row, marked, sentAs(result));
      else if (result.status === 'refused') void keepLate(row, marked, refusedAs(result));
    };
    const outcome = await bound.send(window, row.id, (sendOptions) => provider.send(request, sendOptions), timeoutMs, late);
    switch (outcome.kind) {
      case 'withheld':
        stats.withheld++;
        return { type: 'defer', delayS: 1, unmark: true };
      case 'timed_out':
        stats.timedOut++;
        return { type: 'defer', delayS: bound.quarantineSeconds, unmark: false };
      case 'returned':
        break;
    }
    const { result, saidYes, held } = outcome;
    switch (result.status) {
      case 'sent':
        return { type: 'settle', settlement: sentAs(result) };
      case 'refused':
        return { type: 'settle', settlement: refusedAs(result) };
      case 'uncertain':
        return { type: 'defer', delayS: bound.quarantineSeconds, unmark: false };
      case 'not_written':
        if (saidYes) return { type: 'defer', delayS: bound.quarantineSeconds, unmark: false };
        if (held) {
          stats.withheld++;
          return { type: 'defer', delayS: 1, unmark: true };
        }
        if (row.attempts >= maxAttempts) return giveUp(row, `The ${row.channel} provider could not be reached after ${row.attempts} tries.`);
        return { type: 'defer', delayS: backoff(row.attempts), unmark: true };
      case 'unavailable':
        if (row.attempts >= maxAttempts) return giveUp(row, `The ${row.channel} provider could not take it after ${row.attempts} tries: ${result.reason ?? 'it was unavailable.'}`);
        return { type: 'defer', delayS: backoff(row.attempts, result.retryAfterSeconds), unmark: true };
      case 'throttled': {
        stats.throttled++;
        const delayS = backoff(row.attempts, result.retryAfterSeconds);
        await noteWait(row, delayS);
        return { type: 'defer', delayS, unmark: true };
      }
    }
  }

  const heldHere = new Map<string, string>();

  async function gate(row: Claimed, answer: { consent?: DispatchConsent | undefined; charge?: DispatchCharge | undefined }, sender: DispatchSender | undefined): Promise<Settle | null> {
    const prepare = dispatchTools(row.module).prepare;
    if (answer.consent === undefined) return giveUp(row, `Not sent: ${prepare} did not say whose consent it needs, and nothing leaves without the send gate.`);
    if (answer.charge === undefined) return giveUp(row, `Not sent: ${prepare} did not say what the Wallet holds for it, and nothing leaves without the send gate.`);
    const stopped = await consentRefusal(row, answer.consent);
    if (stopped !== null) {
      const destination = stopped.destination === undefined ? {} : { destination: stopped.destination };
      return { type: 'settle', settlement: { id: row.id, outcome: 'stopped', status: 'blocked', reason: stopped.reason, code: stopped.code, ...destination } };
    }
    return holdWallet(row, answer.charge, sender);
  }

  async function consentRefusal(row: Claimed, consent: DispatchConsent): Promise<{ reason: string; code: string; destination?: DispatchDestination } | null> {
    if ('none' in consent) return null;
    for (const check of consent.checks) {
      const contactId = check.contactId ?? row.contact_id ?? undefined;
      const input = { destination: check.destination, ...(contactId === undefined ? {} : { contactId }), channel: consent.channel, purpose: consent.purpose };
      const decided = await runtime.run(CONSENT_AT_DISPATCH, input, { tenant: tenantOf(row), surface: 'workflow' });
      if (!decided.ok) return { reason: `Not sent: the consent check could not run as it was leaving (${decided.error.message}), and nothing is sent without it.`, code: 'consent-unchecked' };
      const decision = decided.data as { allowed?: unknown; message?: unknown; fix?: unknown; refusal?: unknown };
      if (decision.allowed === true) continue;
      const said = typeof decision.message === 'string' && decision.message !== '' ? decision.message : 'Not sent: the consent check stopped it as it was leaving.';
      const code = typeof decision.refusal === 'string' && decision.refusal !== '' ? decision.refusal : 'consent';
      return { reason: typeof decision.fix === 'string' && decision.fix !== '' ? `${said} ${decision.fix}` : said, code, destination: check.destination };
    }
    return null;
  }

  async function holdWallet(row: Claimed, charge: DispatchCharge, sender: DispatchSender | undefined): Promise<Settle | null> {
    const wallet = options.reservations;
    if ('none' in charge || !wallet) return null;
    const named = row.reservation_id;
    if (named !== null) {
      const at = { tenant: tenantOf(row), subAccountId: row.sub_account_id, id: named };
      let held: { item: string; units: number } | null;
      try {
        held = wallet.held ? await wallet.held(at) : (await wallet.isOpen(at)) ? { item: charge.item, units: charge.units } : null;
      } catch (error) {
        return walletUnanswered(row, error);
      }
      if (held !== null && held.item === charge.item && held.units >= charge.units) {
        heldHere.set(row.id, gateKey(row.id));
        return null;
      }
      if (held !== null) {
        try {
          await wallet.release({ ...at, key: `${gateKey(row.id)}:${named}`, item: held.item });
        } catch (error) {
          return walletUnanswered(row, error);
        }
      }
    }
    const key = named === null ? gateKey(row.id) : `${gateKey(row.id)}:${named}`;
    const principal = sender === undefined ? DISPATCHER : { kind: sender.kind, id: sender.id, ...(sender.onBehalfOf === undefined ? {} : { onBehalfOf: sender.onBehalfOf }) };
    const ask = { tenant: { ...tenantOf(row), principal }, subAccountId: row.sub_account_id, key, item: charge.item, units: charge.units };
    let held: Awaited<ReturnType<Reservations['reserve']>>;
    try {
      held = await wallet.reserve(ask);
    } catch (error) {
      return walletUnanswered(row, error);
    }
    if (held.status === 'refused') {
      const message = walletRefusalText(held);
      row.reservation_id = null;
      return {
        type: 'settle',
        settlement: { id: row.id, outcome: 'stopped', status: 'blocked', reason: message, code: held.reason },
        walletRefused: { reason: held.reason, message, item: charge.item, units: charge.units, subAccountId: row.sub_account_id },
      };
    }
    const { rowCount } = await system.query(
      'UPDATE engine.dispatch SET reservation_id = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND fence = $4 AND state = 0 AND reservation_id IS NOT DISTINCT FROM $6::uuid',
      [row.sub_account_id, row.account_id, row.id, row.fence, held.id, named],
    );
    if (rowCount !== 1) {
      stats.fencedOut++;
      return { type: 'drop', error: { code: 'fenced' } };
    }
    row.reservation_id = held.id;
    heldHere.set(row.id, key);
    return null;
  }

  function walletUnanswered(row: Claimed, error: unknown): Settle {
    log({ ev: 'dispatch_wallet_unanswered', id: row.id, msg: error instanceof Error ? error.message : String(error) });
    if (row.attempts >= maxAttempts) return giveUp(row, `Not sent: the Wallet could not be asked to hold its cost after ${row.attempts} tries.`);
    return { type: 'defer', delayS: backoff(row.attempts), unmark: true, error: { code: 'wallet_unanswered', message: 'The Wallet could not be asked to hold its cost.' } };
  }

  async function senderRefusal(row: Claimed, sender: DispatchSender): Promise<string | null> {
    const tool = options.registry.get(sender.tool);
    if (!tool) return `Not sent: ${sender.tool}, which it was queued with, no longer exists.`;
    const principal = { kind: sender.kind, id: sender.id, ...(sender.onBehalfOf === undefined ? {} : { onBehalfOf: sender.onBehalfOf }) };
    const decision = await options.permissions.check({
      tenant: { accountId: row.account_id, subAccountId: row.sub_account_id, principal, permissionVersion: 1 },
      surface: 'workflow',
      tool: { name: tool.name, permission: tool.permission, actionClass: tool.actionClass },
      input: {},
      sensitive: false,
      costEstimate: null,
      approvalId: null,
      operationId: null,
      db: null,
      queued: true,
    });
    if (decision.outcome === 'deny') return `Not sent: cancelled as it was leaving, because whoever scheduled it may no longer send it. ${decision.reason}`;
    return null;
  }

  async function noteWait(row: Claimed, retryAfterSeconds: number): Promise<void> {
    const name = dispatchTools(row.module).wait;
    if (!options.registry.get(name)) return;
    const [result] = await runtime.runBatch([{ name, input: { id: row.id, retryAfterSeconds }, operationId: `${opOf(row)}.wait` }], { tenant: tenantOf(row), surface: 'workflow' });
    if (!result?.ok) log({ ev: 'dispatch_wait_unrecorded', id: row.id, error: result?.error });
  }

  function retry(row: Claimed, error: ToolErrorBody): Settle {
    const detail = { code: error.code, message: error.message };
    if (error.code === 'not_found' || error.code === 'unknown_tool') return { type: 'drop', error: detail };
    if (LASTING.has(error.code) || row.attempts >= maxAttempts) return giveUp(row, `It could not be prepared: ${error.message}`);
    return { type: 'defer', delayS: backoff(row.attempts, error.retryAfterSeconds), unmark: true, error: detail };
  }

  function giveUp(row: Claimed, reason: string): Settle {
    return { type: 'settle', settlement: { id: row.id, outcome: 'failed', reason } };
  }

  async function markSending(row: Claimed): Promise<string | null> {
    const { rows } = await system.query<{ started: string }>(
      `UPDATE engine.dispatch SET send_state = 1, send_started_at = now(), send_quarantine_s = claim_quarantine_s,
             last_error = CASE WHEN last_error ->> 'code' = 'rate_slot' THEN NULL ELSE last_error END
        WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND fence = $4 AND state = 0
        RETURNING (extract(epoch FROM send_started_at) * 1000000)::bigint::text AS started`,
      [row.sub_account_id, row.account_id, row.id, row.fence],
    );
    const started = rows[0]?.started;
    if (started !== undefined) {
      row.handed = true;
      return started;
    }
    stats.fencedOut++;
    return null;
  }

  async function keepLate(row: Claimed, attempt: string, settlement: DispatchSettlement): Promise<void> {
    try {
      const { rowCount } = await system.query(
        `UPDATE engine.dispatch SET outcome = $5::jsonb, run_at = least(run_at, now())
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND state = 0 AND send_state = 1 AND outcome IS NULL
            AND (extract(epoch FROM send_started_at) * 1000000)::bigint = $4::bigint`,
        [row.sub_account_id, row.account_id, row.id, attempt, JSON.stringify(settlement)],
      );
      log({ ev: 'dispatch_late_answer', id: row.id, outcome: settlement.outcome, kept: rowCount === 1 });
    } catch (error) {
      log({ ev: 'dispatch_late_answer_unkept', id: row.id, msg: error instanceof Error ? error.message : String(error) });
    }
  }

  async function keepOutcome(row: Claimed, settlement: DispatchSettlement): Promise<boolean> {
    const { rowCount } = await system.query(
      'UPDATE engine.dispatch SET outcome = $5::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND fence = $4 AND state = 0',
      [row.sub_account_id, row.account_id, row.id, row.fence, JSON.stringify(settlement)],
    );
    if (rowCount === 1) {
      row.outcome = settlement;
      return true;
    }
    stats.fencedOut++;
    return false;
  }

  async function apply(row: Claimed, settle: Settle): Promise<void> {
    if (settle.type === 'settle') {
      if ((row.send_state === 1 || row.handed === true) && row.outcome === null && !(await keepOutcome(row, settle.settlement))) return;
      let ok: boolean;
      try {
        ok = await settleThroughModule(row, settle.settlement, settle.walletRefused);
      } catch (error) {
        log({ ev: 'dispatch_settle_threw', id: row.id, outcome: settle.settlement.outcome, msg: error instanceof Error ? error.message : String(error) });
        ok = false;
      }
      if (ok) {
        await recordSendIssue(system, row, settle.settlement).catch((error: unknown) => log({ ev: 'dispatch_issue_not_recorded', id: row.id, error: String(error) }));
        return;
      }
      await apply(row, { type: 'defer', delayS: backoff(row.attempts), unmark: false, outcome: settle.settlement, error: { code: 'settle_failed' } });
      return;
    }
    heldHere.delete(row.id);
    if (settle.type === 'park') {
      const mark = `jsonb_build_object('code', 'frozen', 'why', CASE WHEN last_error ->> 'why' = 'trash' THEN 'trash' ELSE $3::text END)`;
      const { rowCount } = await system.query(
        `UPDATE engine.dispatch
            SET run_at = '${PARKED}', lease_until = '-infinity', lease_owner = NULL, fence = fence + 1, attempts = greatest(attempts - 1, 0), last_error = ${mark}
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $4 AND fence = $5 AND state = 0`,
        [row.sub_account_id, row.account_id, settle.why, row.id, row.fence],
      );
      if (rowCount !== 1) stats.fencedOut++;
      await system.query(
        `UPDATE engine.dispatch SET run_at = '${PARKED}', last_error = ${mark}
          WHERE sub_account_id = $1 AND account_id = $2 AND state = 0 AND run_at <= now() AND lease_until < now()
            AND NOT ($3::text = 'paused' AND module = $4 AND channel = $5)`,
        [row.sub_account_id, row.account_id, settle.why, APP_EVENTS_MODULE, WEBHOOK_CHANNEL],
      );
      return;
    }
    if (settle.type === 'drop') {
      log({ ev: 'dispatch_dropped', id: row.id, ...settle.error });
      if (settle.error['code'] === 'fenced') return;
      await system.query('DELETE FROM engine.dispatch WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND fence = $4 AND state = 0', [
        row.sub_account_id,
        row.account_id,
        row.id,
        row.fence,
      ]);
      return;
    }
    const { rowCount } = await system.query(
      `UPDATE engine.dispatch
          SET run_at = now() + make_interval(secs => $5), lease_until = '-infinity', lease_owner = NULL, fence = fence + 1,
              send_state = CASE WHEN $6 THEN 0 ELSE send_state END,
              send_started_at = CASE WHEN $6 THEN NULL ELSE send_started_at END,
              attempts = CASE WHEN $7 THEN 0 ELSE attempts END,
              last_error = coalesce($8::jsonb, last_error), outcome = coalesce($9::jsonb, outcome),
              resends = resends + CASE WHEN $10 THEN 1 ELSE 0 END
        WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND fence = $4 AND state = 0`,
      [
        row.sub_account_id,
        row.account_id,
        row.id,
        row.fence,
        settle.delayS,
        settle.unmark,
        settle.resetAttempts === true,
        settle.error && (row.missed === null || settle.error['code'] === 'later') ? JSON.stringify(settle.error) : null,
        settle.outcome ? JSON.stringify(settle.outcome) : null,
        settle.resent === true,
      ],
    );
    if (rowCount === 1) stats.deferred++;
    else stats.fencedOut++;
  }

  async function settleThroughModule(row: Claimed, settlement: DispatchSettlement, walletRefused?: WalletRefusal): Promise<boolean> {
    const tools = dispatchTools(row.module);
    let fenced = false;
    const [result] = await runtime.runBatch(
      [
        {
          name: tools.settle,
          input: row.reservation_id === null ? settlement : { ...settlement, reservationId: row.reservation_id },
          operationId: opOf(row),
          ...(walletRefused === undefined ? {} : { walletRefused }),
          beforeRelease: async (db) => {
            if (await dispatchDone(db, row.id, row.fence, settlement.outcome === 'unknown')) return;
            fenced = true;
            throw new FencedOut('a later claim raised the fence');
          },
        },
      ],
      { tenant: tenantOf(row), surface: 'workflow' },
    );
    if (fenced) {
      stats.fencedOut++;
      return true;
    }
    if (!result?.ok) {
      const frozen = await frozenWhy(system, row);
      if (frozen === null || (frozen === 'paused' && appEvents(row))) log({ ev: 'dispatch_settle_failed', id: row.id, outcome: settlement.outcome, error: result?.error });
      return false;
    }
    stats[settlement.outcome]++;
    return true;
  }

  function backoff(attempts: number, hint?: number): number {
    return Math.max(hint ?? 0, Math.min(2 ** Math.max(attempts, 1), MAX_BACKOFF_S));
  }

  let shutdown = new AbortController();
  let running: Promise<void>[] = [];

  async function loop(signal: AbortSignal, name: string): Promise<void> {
    let idle = 10;
    while (!signal.aborted) {
      try {
        if ((await runOnce()) > 0) {
          idle = 10;
          continue;
        }
        await waitBetweenPasses(idle, signal);
        idle = Math.min(idle * 2, 200);
      } catch (error) {
        stats.errors++;
        log({ ev: `${name}_error`, msg: error instanceof Error ? error.message : String(error) });
        await waitBetweenPasses(500, signal);
      }
    }
  }

  return {
    stats,
    async start() {
      if (running.length) return;
      if (shutdown.signal.aborted) shutdown = new AbortController();
      const { signal } = shutdown;
      await bound.arm();
      if (signal.aborted) return;
      log({ ev: 'dispatch_start', worker: workerId, loops, batchSize, leaseSeconds: bound.leaseSeconds, quarantineSeconds: bound.quarantineSeconds });
      running = Array.from({ length: loops }, (_, n) => loop(signal, `dispatch${n}`));
    },
    async stop(graceMs = 20_000) {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      await drainWithin(Promise.all(running), graceMs);
      running = [];
      bound.stop();
      log({ ev: 'dispatch_stopped', worker: workerId, ...stats });
    },
    runOnce,
  };
}

export async function moveDispatchTimers(system: pg.Pool, seconds: number): Promise<number> {
  const { rowCount } = await system.query(
    `UPDATE engine.dispatch SET run_at = run_at - make_interval(secs => $1), send_started_at = send_started_at - make_interval(secs => $1) WHERE state = 0`,
    [seconds],
  );
  return rowCount ?? 0;
}
