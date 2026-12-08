// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantDatabase } from '@mados/db';
import { pruneOutbox, pruneReceipts, withinRetention, type OutboxEvent } from '@mados/outbox';
import { BUILT_IN_ROLE_VERSION, findRole, type RoleRef } from '@mados/roles';
import type { TenantContext } from '@mados/shared';
import { createRuntime, type OperationStore, type PermissionCheck, type Registry, type Reservations, type Runtime, type ToolErrorBody } from '@mados/tools';
import type pg from 'pg';
import { checkout } from './checkout.ts';
import { KIND, OUTCOME, STATE, type Outcome } from './codes.ts';
import { PreparedMessage, renderInput, stepControl, STEP_CONTROL, WORKFLOW_CONTACT_COPY, without, type ProgramStep, type Purpose, type Step } from './definition.ts';
import { enrolEvents } from './enrol.ts';
import { PARKED, frozenAmong } from './frozen.ts';
import { createTriggerRunner, TRIGGER_TOOL } from './triggers.ts';
import { addDemand, takeTags, type TagDemand } from './fairness.ts';
import { maintain, type MaintenanceResult } from './maintenance.ts';
import { createSendBound, eachLimited, SAFETY_MS, type SendWindow } from './bound.ts';
import { wallNow } from './wall.ts';
import { drainWithin, waitBetweenPasses } from './runner-wait.ts';
import { foundProviderId, sendRef, type SendProvider } from './send.ts';
import { stepPrincipal, WorkflowVersions, type WorkflowVersion } from './workflows.ts';

export interface EngineOptions {
  system: pg.Pool;
  database: TenantDatabase;
  registry: Registry;
  permissions: PermissionCheck;
  operations: OperationStore;
  reservations?: Reservations;
  provider?: SendProvider;
  versions?: WorkflowVersions;
  workerId?: string;
  loops?: number;
  batchSize?: number;
  concurrency?: number;
  groupSize?: number;
  aloneAtOnce?: number;
  alonePerPlace?: number;
  leaseSeconds?: number;
  sendTimeoutMs?: number;
  stallLimitMs?: number;
  lookupLagSeconds?: number;
  quarantineSeconds?: number;
  promoteBatch?: number;
  maxAttempts?: number;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
  stepContracts?: { handles(kind: string, contract: number): boolean };
  triggerTool?: string;
}

export interface EngineStats {
  claimed: number;
  completed: number;
  sends: number;
  refused: number;
  unknown: number;
  foundSent: number;
  resent: number;
  withheld: number;
  timedOut: number;
  deferred: number;
  stopped: number;
  skipped: number;
  fencedOut: number;
  promoted: number;
  enrolled: number;
  errors: number;
}

export interface Engine {
  readonly versions: WorkflowVersions;
  readonly stats: Readonly<EngineStats>;
  start(): Promise<void>;
  stop(graceMs?: number): Promise<void>;
  runOnce(): Promise<number>;
  drain(): Promise<number>;
  promoteOnce(): Promise<number>;
  enrol(events: readonly OutboxEvent[]): Promise<number>;
  raiseDue(): Promise<number>;
  redeliver(claimed?: (eventIds: readonly string[]) => void): Promise<number>;
  maintain(now?: Date): Promise<MaintenanceResult>;
}

const MAX_BACKOFF_S = 300;
const ALONE_FULL_S = 1;

const MAX_ATTEMPTS = 20;

const LOGGED_AND_ON = new Set<ToolErrorBody['code']>(['forbidden', 'not_found', 'invalid_input']);

const NEEDS_ATTENTION = new Set<ToolErrorBody['code']>([
  'approval_required',
  'closed_to_surface',
  'unknown_tool',
  'operation_conflict',
  'unauthenticated',
]);

interface Claimed {
  sub_account_id: string;
  account_id: string;
  enrollment_id: string;
  workflow_version_id: string;
  event_id: string | null;
  record_id: string | null;
  step: number;
  seq: number;
  outputs: Record<string, unknown> | null;
  vt: number | null;
  fence: string;
  attempts: number;
  send_state: number;
  send_started_at: Date | null;
  send_quarantine_s: number | null;
  approval_id: string | null;
  db_now: Date;
  lease_until: Date;
  enrolled_at: Date;
}

interface Item extends Claimed {
  version: WorkflowVersion;
  def: ProgramStep;
  principal: TenantContext['principal'];
  rights: RoleRef;
  vtNext: number | null;
}

interface Next {
  step: number | null;
  state: number;
  delayS: number;
  save: Record<string, unknown> | null;
}

type Settlement =
  | {
      type: 'advance';
      item: Item;
      kind: number;
      outcome: Outcome;
      detail: Record<string, unknown> | null;
      next: Next;
      unknown?: { ref: string; purpose: Purpose };
    }
  | { type: 'defer'; item: Item; delayS: number; unmark: boolean; stop: boolean; error: Record<string, unknown> | null };

class StepProblem extends Error {
  override name = 'StepProblem';
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const HISTORY_OUTPUT_MAX = 4_096;

type CallOutcome = { ok: true; data: unknown } | { ok: false; fenced: true } | { ok: false; fenced: false; error: ToolErrorBody };

interface StepCall {
  item: Item;
  tool: string;
  input: Record<string, unknown>;
  version: number;
  finish(client: pg.ClientBase, data: unknown): Promise<boolean>;
  fenced: boolean;
  finished: boolean;
  problem: StepProblem | null;
  then(outcome: CallOutcome): Promise<Settlement | null>;
}

type Planned = { type: 'settled'; settlement: Settlement | null } | { type: 'call'; call: StepCall };

class FencedOut extends Error {
  override name = 'FencedOut';
}

export function createEngine(options: EngineOptions): Engine {
  const { system, database, provider } = options;
  const versions = options.versions ?? new WorkflowVersions(system);
  const workerId = options.workerId ?? `engine-${process.pid}`;
  const loops = options.loops ?? 4;
  const batchSize = options.batchSize ?? 100;
  const concurrency = options.concurrency ?? 8;
  const groupSize = options.groupSize ?? 25;
  const aloneAtOnce = options.aloneAtOnce ?? 64;
  const alonePerPlace = options.alonePerPlace ?? Math.max(1, Math.floor(aloneAtOnce / 4));
  const log = options.log ?? (() => undefined);
  const alone = new Set<Promise<void>>();
  const aloneIn = new Map<string, number>();
  const bound = createSendBound({
    workerId,
    sends: provider !== undefined,
    log,
    ...(options.leaseSeconds === undefined ? {} : { leaseSeconds: options.leaseSeconds }),
    ...(options.sendTimeoutMs === undefined ? {} : { sendTimeoutMs: options.sendTimeoutMs }),
    ...(options.stallLimitMs === undefined ? {} : { stallLimitMs: options.stallLimitMs }),
    ...(options.lookupLagSeconds === undefined ? {} : { lookupLagSeconds: options.lookupLagSeconds }),
    ...(options.quarantineSeconds === undefined ? {} : { quarantineSeconds: options.quarantineSeconds }),
  });
  const { leaseSeconds, sendTimeoutMs, stallLimitMs, quarantineSeconds } = bound;
  const promoteBatch = options.promoteBatch ?? 5_000;
  const maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS;
  const now = options.now ?? Date.now;
  system.on('error', (error) => log({ ev: 'system_pool_error', msg: error.message }));

  const stats: EngineStats = {
    claimed: 0,
    completed: 0,
    sends: 0,
    refused: 0,
    unknown: 0,
    foundSent: 0,
    resent: 0,
    withheld: 0,
    timedOut: 0,
    deferred: 0,
    stopped: 0,
    skipped: 0,
    fencedOut: 0,
    promoted: 0,
    enrolled: 0,
    errors: 0,
  };

  let virtualTime = 0;

  const runtime: Runtime = createRuntime({
    registry: options.registry,
    permissions: options.permissions,
    operations: options.operations,
    database,
    now,
    ...(options.reservations ? { reservations: options.reservations } : {}),
    onUnexpectedError: (error, tool) => {
      if (error instanceof FencedOut || error instanceof StepProblem) return;
      stats.errors++;
      log({ ev: 'step_error', tool, msg: error instanceof Error ? error.message : String(error) });
    },
  });
  const triggers = createTriggerRunner({
    system,
    runtime,
    tool: options.triggerTool ?? TRIGGER_TOOL,
    registered: (name) => options.registry.get(name) !== undefined,
    settling: () => options.registry.tools.filter((t) => t.settles === true).map((t) => t.name),
    eventTools: (type) => options.registry.tools.filter((t) => t.onEvents?.includes(type) === true).map((t) => t.name),
    workflowVersion: async (accountId, subAccountId, workflowId) => {
      const newest = await versions.current(accountId, workflowId);
      return newest ? roleVersionOf(newest.publisherRole, { accountId, subAccountId, workflowId }) : BUILT_IN_ROLE_VERSION;
    },
    now,
    log,
  });

  const sending = new Map<string, number>();
  let lastMessageBatch = Number.NEGATIVE_INFINITY;

  async function claim(): Promise<Claimed[]> {
    const activeSenders = [...sending.keys()];
    const continuingWave = activeSenders.length === 0 && performance.now() - lastMessageBatch < 1_000;
    const excluded = [...new Set([...activeSenders, ...[...aloneIn].flatMap(([place, n]) => (n >= alonePerPlace ? [place] : []))])];
    const available = excluded.length > 0 ? 'AND sub_account_id <> ALL($5::uuid[])' : '';
    const { rows } = await system.query<Claimed>(
      `WITH c AS (
         SELECT sub_account_id, account_id, enrollment_id FROM engine.pending
          WHERE state = 1 AND lease_until < now() ${available}
          ORDER BY vt LIMIT $1 FOR UPDATE SKIP LOCKED)
       UPDATE engine.pending p
          SET fence = p.fence + 1, lease_until = now() + make_interval(secs => $2), lease_owner = $3,
              attempts = least(p.attempts + 1, 32000), claim_quarantine_s = $4
         FROM c
        WHERE p.sub_account_id = c.sub_account_id AND p.account_id = c.account_id AND p.enrollment_id = c.enrollment_id
       RETURNING p.sub_account_id, p.account_id, p.enrollment_id, p.workflow_version_id, p.event_id, p.record_id,
                 p.step, p.seq, p.outputs, p.vt, p.fence::text AS fence, p.attempts, p.send_state, p.send_started_at, p.send_quarantine_s,
                 p.last_error ->> 'approvalId' AS approval_id, now() AS db_now, p.lease_until, p.enrolled_at`,
      [continuingWave ? Math.min(batchSize, 12) : batchSize, leaseSeconds, workerId, quarantineSeconds, ...(excluded.length > 0 ? [excluded] : [])],
    );
    return rows;
  }

  async function runOnce(): Promise<number> {
    await bound.arm();
    const claimedAt = performance.now();
    const claimedWall = wallNow();
    const claimed = await claim();
    if (claimed.length === 0) return 0;
    stats.claimed += claimed.length;
    const rows = await working(claimed);
    if (rows.length > 0) {
      const places = new Set<string>();
      try {
        await processBatch(rows, claimedAt, claimedWall, places);
      } finally {
        for (const place of places) {
          const remaining = (sending.get(place) ?? 1) - 1;
          if (remaining === 0) sending.delete(place);
          else sending.set(place, remaining);
        }
        if (places.size > 0) lastMessageBatch = performance.now();
      }
    }
    return claimed.length;
  }

  async function working(rows: Claimed[]): Promise<Claimed[]> {
    const frozen = await frozenAmong(system, rows);
    if (frozen.size === 0) return rows;
    const parked = rows.filter((row) => frozen.has(row.sub_account_id));
    await system.query(
      `UPDATE engine.pending p
          SET state = 0, run_at = '${PARKED}', fence = p.fence + 1, lease_until = '-infinity', lease_owner = NULL, attempts = greatest(p.attempts - 1, 0)
         FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::bigint[]) AS u(sub, acc, enr, fence)
        WHERE p.sub_account_id = u.sub AND p.account_id = u.acc AND p.enrollment_id = u.enr AND p.fence = u.fence AND p.state = 1`,
      [parked.map((row) => row.sub_account_id), parked.map((row) => row.account_id), parked.map((row) => row.enrollment_id), parked.map((row) => row.fence)],
    );
    await system.query(`UPDATE engine.pending SET run_at = '${PARKED}' WHERE sub_account_id = ANY ($1::uuid[]) AND state = 0 AND run_at <= now()`, [[...frozen.keys()]]);
    return rows.filter((row) => !frozen.has(row.sub_account_id));
  }

  async function processBatch(rows: Claimed[], claimedAt: number, claimedWall: number, places: Set<string>): Promise<void> {
    for (const row of rows) if (row.vt !== null && row.vt > virtualTime) virtualTime = row.vt;
    const first = rows[0];
    if (!first) return;
    const sendDeadline: SendWindow = bound.window(claimedAt, claimedWall, first.lease_until.getTime() - first.db_now.getTime());

    const loaded = await versions.load(rows.map((row) => row.workflow_version_id));
    const current = new Map<string, WorkflowVersion>();
    const byAccount = new Map<string, Set<string>>();
    for (const version of loaded.values()) {
      let ids = byAccount.get(version.accountId);
      if (!ids) byAccount.set(version.accountId, (ids = new Set()));
      ids.add(version.workflowId);
    }
    for (const [accountId, ids] of byAccount) {
      for (const [workflowId, version] of await versions.refreshCurrent(accountId, ids)) current.set(`${accountId}/${workflowId}`, version);
    }
    const actsFor = await publishersHere(rows, loaded, current);
    const items: Item[] = [];
    const settlements: Settlement[] = [];
    for (const row of rows) {
      const version = loaded.get(row.workflow_version_id);
      const def = version?.program.steps[row.step];
      if (!version || !def) {
        log({ ev: 'missing_step', enrollment: row.enrollment_id, version: row.workflow_version_id, step: row.step });
        continue;
      }
      const newest = current.get(`${version.accountId}/${version.workflowId}`) ?? version;
      const publisher = newest.publisherUserId !== null && actsFor.has(`${newest.publisherUserId}/${row.sub_account_id}`) ? newest.publisherUserId : null;
      if (def.contract?.kind === 'send' && !places.has(row.sub_account_id)) {
        places.add(row.sub_account_id);
        sending.set(row.sub_account_id, (sending.get(row.sub_account_id) ?? 0) + 1);
      }
      items.push({ ...row, version, def, principal: stepPrincipal(version, row.step, publisher), rights: newest.publisherRole, vtNext: null });
    }

    const demand: TagDemand = new Map();
    const continues = (item: Item) => item.def.kind !== 'wait' && (item.def.next !== null || item.def.branches !== null);
    for (const item of items) if (continues(item)) addDemand(demand, item.sub_account_id, item.account_id);
    const tags = await takeTags(system, demand, virtualTime);
    for (const item of items) if (continues(item)) item.vtNext = tags.get(item.sub_account_id)?.next() ?? virtualTime;

    const roleVersions = new Map<string, Promise<number>>();
    const permissionVersion = (item: Item): Promise<number> => {
      const key = `${item.sub_account_id}/${JSON.stringify(item.rights)}`;
      let found = roleVersions.get(key);
      if (!found) {
        found = readRoleVersion(item);
        roleVersions.set(key, found);
      }
      return found;
    };

    const failed = (item: Item, error: unknown): Settlement => {
      stats.errors++;
      log({ ev: 'step_failed', enrollment: item.enrollment_id, msg: error instanceof Error ? error.message : String(error) });
      return retryOrStop(item, { code: 'internal', message: 'The engine could not run this step.' });
    };

    const calls: StepCall[] = [];
    await eachLimited(items, concurrency, async (item) => {
      try {
        const planned = await planStep(item, sendDeadline, permissionVersion);
        if (planned.type === 'call') calls.push(planned.call);
        else if (planned.settlement) settlements.push(planned.settlement);
      } catch (error) {
        settlements.push(failed(item, error));
      }
    });

    const together: StepCall[][] = [];
    const back: { item: Item; seconds: number }[] = [];
    for (const group of groupCalls(calls, await recordKinds(calls))) {
      const call = group[0];
      if (group.length !== 1 || !call || call.item.def.kind !== 'tool' || call.item.def.alone !== true) {
        together.push(group);
        continue;
      }
      const place = call.item.sub_account_id;
      const there = aloneIn.get(place) ?? 0;
      if (there >= alonePerPlace || alone.size >= aloneAtOnce) {
        back.push({ item: call.item, seconds: there >= alonePerPlace ? 0 : ALONE_FULL_S });
        continue;
      }
      aloneIn.set(place, there + 1);
      const running: Promise<void> = runAlone(call, failed).finally(() => {
        alone.delete(running);
        const left = (aloneIn.get(place) ?? 1) - 1;
        if (left > 0) aloneIn.set(place, left);
        else aloneIn.delete(place);
      });
      alone.add(running);
    }
    await giveBack(back);
    const after: Promise<void>[] = [];
    await eachLimited(together, concurrency, async (group) => {
      const outcomes = await callTools(group);
      for (const [n, call] of group.entries()) {
        const outcome = outcomes[n] ?? { ok: false, fenced: false, error: { code: 'internal', message: 'No result.' } };
        after.push(
          call.then(outcome).then(
            (settlement) => {
              if (settlement) settlements.push(settlement);
            },
            (error: unknown) => {
              settlements.push(failed(call.item, error));
            },
          ),
        );
      }
    });
    await Promise.all(after);
    await settle(settlements);
  }

  async function giveBack(back: readonly { item: Item; seconds: number }[]): Promise<void> {
    if (back.length === 0) return;
    await system.query(
      `UPDATE engine.pending p
          SET state = CASE WHEN p.state = 3 THEN 3 ELSE 0 END, held_from = CASE WHEN p.state = 3 THEN 0 END,
              run_at = now() + make_interval(secs => u.seconds), vt = NULL, fence = p.fence + 1, lease_until = '-infinity', lease_owner = NULL,
              attempts = greatest(p.attempts - 1, 0)
         FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::bigint[], $5::float8[]) AS u(sub, acc, enr, fence, seconds)
        WHERE p.sub_account_id = u.sub AND p.account_id = u.acc AND p.enrollment_id = u.enr AND p.fence = u.fence
          AND (p.state = 1 OR (p.state = 3 AND p.held_from = 1 AND p.lease_until > '-infinity'))`,
      [back.map((b) => b.item.sub_account_id), back.map((b) => b.item.account_id), back.map((b) => b.item.enrollment_id), back.map((b) => b.item.fence), back.map((b) => b.seconds)],
    );
  }

  async function runAlone(call: StepCall, failed: (item: Item, error: unknown) => Settlement): Promise<void> {
    let settlement: Settlement | undefined;
    try {
      const [outcome] = await callTools([call]);
      settlement = (await call.then(outcome ?? { ok: false, fenced: false, error: { code: 'internal', message: 'No result.' } })) ?? undefined;
    } catch (error) {
      settlement = failed(call.item, error);
    }
    try {
      if (settlement) await settle([settlement]);
    } catch (error) {
      stats.errors++;
      log({ ev: 'alone_settle_error', enrollment: call.item.enrollment_id, msg: error instanceof Error ? error.message : String(error) });
    }
  }

  async function drain(): Promise<number> {
    let n = 0;
    while (alone.size > 0) {
      n += alone.size;
      await Promise.all(alone);
    }
    return n;
  }

  async function publishersHere(rows: readonly Claimed[], loaded: Map<string, WorkflowVersion>, current: Map<string, WorkflowVersion>): Promise<Set<string>> {
    const asked = new Map<string, { account: string; user: string; sub: string }>();
    for (const row of rows) {
      const version = loaded.get(row.workflow_version_id);
      const newest = version && (current.get(`${version.accountId}/${version.workflowId}`) ?? version);
      if (!newest?.publisherUserId) continue;
      asked.set(`${newest.publisherUserId}/${row.sub_account_id}`, { account: row.account_id, user: newest.publisherUserId, sub: row.sub_account_id });
    }
    if (asked.size === 0) return new Set();
    const list = [...asked.values()];
    const { rows: found } = await system.query<{ user_id: string; sub: string }>(
      `SELECT u.user_id, u.sub FROM unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS u(account, user_id, sub)
        WHERE engine.publisher_reaches(u.account, u.user_id, u.sub)`,
      [list.map((a) => a.account), list.map((a) => a.user), list.map((a) => a.sub)],
    );
    return new Set(found.map((row) => `${row.user_id}/${row.sub}`));
  }

  function groupCalls(calls: readonly StepCall[], kinds: ReadonlyMap<string, string>): StepCall[][] {
    const rank = (call: StepCall): number => {
      if (call.item.record_id === null) return -1;
      const kind = kinds.get(call.item.record_id);
      return kind === 'company' ? 0 : kind === 'contact' ? 1 : 2;
    };
    const inLockOrder = (a: StepCall, b: StepCall): number =>
      rank(a) - rank(b) || (a.item.record_id ?? '').localeCompare(b.item.record_id ?? '') || a.item.enrollment_id.localeCompare(b.item.enrollment_id);
    return claimGroups([...calls].sort(inLockOrder));
  }

  async function recordKinds(calls: readonly StepCall[]): Promise<Map<string, string>> {
    const on = calls.flatMap(({ item }) => (item.record_id === null ? [] : [item]));
    if (on.length === 0) return new Map();
    const { rows } = await system.query<{ id: string; kind: string }>(
      `SELECT r.id::text AS id, r.kind FROM unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS u(sub_account_id, account_id, id)
         JOIN public.records r ON r.sub_account_id = u.sub_account_id AND r.account_id = u.account_id AND r.id = u.id`,
      [on.map((i) => i.sub_account_id), on.map((i) => i.account_id), on.map((i) => i.record_id)],
    );
    return new Map(rows.map((row) => [row.id, row.kind]));
  }

  function claimGroups(calls: readonly StepCall[]): StepCall[][] {
    const byTenant = new Map<string, StepCall[][]>();
    const groups: StepCall[][] = [];
    for (const call of calls) {
      const { item } = call;
      if (item.def.kind === 'tool' && item.def.alone) {
        groups.push([call]);
        continue;
      }
      const { principal } = item;
      const key = [item.account_id, item.sub_account_id, principal.kind, principal.id, principal.onBehalfOf ?? '', call.version, startedOn(item)?.recordId ?? ''].join('|');
      let chunks = byTenant.get(key);
      if (!chunks) byTenant.set(key, (chunks = []));
      let last = chunks.at(-1);
      const message = item.def.contract?.kind === 'send';
      const size = message ? Math.min(groupSize, 4) : groupSize;
      if (!last || last.length >= size || (last[0]?.item.def.contract?.kind === 'send') !== message) {
        last = [];
        chunks.push(last);
        groups.push(last);
      }
      last.push(call);
    }
    return groups;
  }

  async function callTools(group: readonly StepCall[]): Promise<CallOutcome[]> {
    const first = group[0];
    if (!first) return [];
    const finishOf = (call: StepCall) => async (client: pg.ClientBase, data: unknown) => {
      let finished: boolean;
      try {
        const accountCopy = call.item.def.kind === 'tool' && call.item.def.tool === WORKFLOW_CONTACT_COPY && tenant.subAccountId === null;
        if (accountCopy) {
          const { rows } = await client.query<{ entered: boolean }>('SELECT tenancy.enter_sub_account($1::uuid) AS entered', [call.item.sub_account_id]);
          if (!rows[0]?.entered) throw new Error('The originating business is no longer available for this workflow step.');
        }
        finished = await call.finish(client, data);
        if (accountCopy) await client.query('SELECT tenancy.leave_sub_account()');
      } catch (error) {
        if (error instanceof StepProblem) call.problem = error;
        throw error;
      }
      call.finished = true;
      if (finished) return;
      call.fenced = true;
      throw new FencedOut('a later claim raised the fence');
    };
    const tenant = tenantFor(first.item, first.version);
    const alone = first.item.def.kind === 'tool' && first.item.def.alone === true;
    const approval = (item: Item) => (item.approval_id === null ? {} : { approvalId: item.approval_id });
    const results = alone
      ? [await runtime.run(first.tool, first.input, { tenant, surface: 'workflow', operationId: operationId(first.item), beforeRelease: finishOf(first), ...approval(first.item) })]
      : await runtime.runBatch(
          group.map((call) => ({ name: call.tool, input: call.input, operationId: operationId(call.item), beforeRelease: finishOf(call), ...approval(call.item) })),
          { tenant, surface: 'workflow' },
        );
    return group.map((call, n): CallOutcome => {
      const result = results[n];
      if (result?.ok) return { ok: true, data: result.data };
      if (call.fenced) {
        stats.fencedOut++;
        return { ok: false, fenced: true };
      }
      return { ok: false, fenced: false, error: result?.error ?? { code: 'internal', message: 'No result.' } };
    });
  }

  function nextOf(item: Item, data: unknown): Next {
    const { def } = item;
    let step = def.next;
    const ends = stepControl(data);
    if (ends !== null && ends !== 'invalid' && ends.end === true) return { step: null, state: STATE.ready, delayS: 0, save: def.keepsOutput && data !== undefined ? { [def.id]: ownOutput(data) } : null };
    if (ends !== null && ends !== 'invalid' && ends.goto !== undefined) {
      const at = item.version.program.indexOf(ends.goto);
      if (at === undefined) throw new StepProblem('no_step', `The step's tool named a step this version does not have (${ends.goto}).`);
      return { step: at, state: STATE.ready, delayS: 0, save: def.keepsOutput && data !== undefined ? { [def.id]: ownOutput(data) } : null };
    }
    if (def.branches) {
      const control = stepControl(data);
      const branch = control === 'invalid' || control === null ? undefined : control.branch;
      const skippedWithout = branch === undefined && control !== 'invalid' && control !== null && control.skipped !== undefined;
      if (skippedWithout) return { step: null, state: STATE.ready, delayS: 0, save: def.keepsOutput && data !== undefined ? { [def.id]: ownOutput(data) } : null };
      if (branch === undefined || !def.branches.has(branch)) {
        const who = def.kind === 'tool' ? def.tool : 'The step';
        throw new StepProblem('no_branch', `${who} did not name one of the step's branches (${[...def.branches.keys()].join(', ')}).`);
      }
      step = def.branches.get(branch) ?? null;
    }
    const save = def.keepsOutput && data !== undefined ? { [def.id]: ownOutput(data) } : null;
    if (step === null) return { step: null, state: STATE.ready, delayS: 0, save };
    if (def.kind === 'wait') return { step, state: STATE.timer, delayS: waitSeconds(item, def), save };
    return { step, state: STATE.ready, delayS: 0, save };
  }

  function waitSeconds(item: Item, def: Extract<Step, { kind: 'wait' }>): number {
    if (def.seconds !== undefined) return def.seconds;
    const until = renderInput({ until: def.until }, templateValues(item))['until'];
    const at = typeof until === 'string' || until instanceof Date ? new Date(until).getTime() : Number.NaN;
    if (Number.isNaN(at)) throw new StepProblem('invalid_wait', `The wait's time "${String(until)}" is not a date and time.`);
    return Math.max(0, (at - now()) / 1000);
  }

  function ownOutput(data: unknown): unknown {
    if (data === null || typeof data !== 'object' || Array.isArray(data) || !(STEP_CONTROL in data)) return data;
    return without(data, [STEP_CONTROL]);
  }

  function toolDetail(data: unknown): Record<string, unknown> | null {
    const control = stepControl(data);
    const detail: Record<string, unknown> = {};
    if (control && control !== 'invalid') {
      if (control.branch !== undefined) detail['branch'] = control.branch;
      if (control.skipped) detail['reason'] = control.skipped.reason;
    }
    const output = ownOutput(data);
    if (output !== undefined && output !== null) {
      const text = JSON.stringify(output);
      if (text !== undefined && text.length <= HISTORY_OUTPUT_MAX) detail['output'] = output;
    }
    return Object.keys(detail).length ? detail : null;
  }

  function outcomeOf(data: unknown): Outcome {
    const control = stepControl(data);
    return control && control !== 'invalid' && control.skipped ? OUTCOME.skipped : OUTCOME.done;
  }

  async function completeInCall(client: pg.ClientBase, item: Item, kind: number, outcome: Outcome, detail: Record<string, unknown> | null, next: Next): Promise<boolean> {
    const { rows } = await client.query<{ ok: boolean }>({
      name: 'engine.step_complete.2',
      text: 'SELECT engine.step_complete($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) AS ok',
      values: [
        item.enrollment_id,
        item.fence,
        kind,
        outcome,
        detail === null ? null : JSON.stringify(detail),
        next.step,
        next.state,
        next.delayS,
        item.vtNext,
        item.db_now,
        next.save === null ? null : JSON.stringify(next.save),
      ],
    });
    return rows[0]?.ok === true;
  }

  function readRoleVersion(item: Item): Promise<number> {
    return roleVersionOf(item.rights, { accountId: item.account_id, subAccountId: item.sub_account_id, workflowId: item.version.workflowId });
  }

  async function roleVersionOf(ref: RoleRef, at: { accountId: string; subAccountId: string | null; workflowId: string }): Promise<number> {
    if ('builtIn' in ref) return BUILT_IN_ROLE_VERSION;
    const ctx: TenantContext = {
      accountId: at.accountId,
      subAccountId: at.subAccountId,
      principal: { kind: 'workflow', id: at.workflowId },
      permissionVersion: BUILT_IN_ROLE_VERSION,
    };
    const role = await database.withTenant(ctx, (tx) => findRole(tx, ref));
    return role?.version ?? BUILT_IN_ROLE_VERSION;
  }

  function tenantFor(item: Item, version: number): TenantContext {
    const run = startedOn(item);
    const target = item.def.kind === 'tool' && item.def.tool === WORKFLOW_CONTACT_COPY && item.version.subAccountId === null ? item.def.input['toSubAccountId'] : null;
    const copy = typeof target === 'string';
    return {
      accountId: item.account_id,
      subAccountId: copy && item.principal.onBehalfOf ? null : item.sub_account_id,
      ...(copy ? { workflowContactCopy: { enrollmentId: item.enrollment_id, stepId: item.def.id, sourceBusinessId: item.sub_account_id, destinationBusinessId: target } } : {}),
      principal: item.principal,
      permissionVersion: version,
      ...(run === undefined ? {} : { startedOn: run }),
    };
  }

  function startedOn(item: Item): TenantContext['startedOn'] {
    if (item.record_id === null) return undefined;
    if (item.principal.kind !== 'workflow-ai-step' && item.version.publisherGrant === null) return undefined;
    return { recordId: item.record_id, at: item.enrolled_at.toISOString() };
  }

  const operationId = (item: Item) => `wf.${item.enrollment_id}.${item.seq}`;

  function templateValues(item: Item) {
    return {
      enrollmentId: item.enrollment_id,
      recordId: item.record_id,
      eventId: item.event_id,
      workflowId: item.version.workflowId,
      outputs: item.outputs ?? {},
    };
  }

  function inputFor(item: Item, step: Extract<Step, { input: unknown }>): Record<string, unknown> {
    return renderInput(step.input, templateValues(item));
  }

  async function planStep(item: Item, sendDeadline: SendWindow, permissionVersion: (item: Item) => Promise<number>): Promise<Planned> {
    const step = item.def;
    if (step.contract && options.stepContracts && !options.stepContracts.handles(step.contract.kind, step.contract.number)) {
      const message = `This step was published on ${step.contract.kind} step contract ${step.contract.number}, which the deployed code no longer runs.`;
      return { type: 'settled', settlement: stop(item, { code: 'step_contract', message }) };
    }
    switch (step.kind) {
      case 'wait':
        try {
          return { type: 'settled', settlement: { type: 'advance', item, kind: KIND.wait, outcome: OUTCOME.done, detail: null, next: nextOf(item, undefined) } };
        } catch (error) {
          if (error instanceof StepProblem) return { type: 'settled', settlement: stop(item, { code: error.code, message: error.message }) };
          throw error;
        }
      case 'tool':
        return { type: 'call', call: toolStepCall(item, step, await permissionVersion(item)) };
      case 'send':
        return planSendStep(item, step, sendDeadline, permissionVersion);
    }
  }

  function failedCall(call: StepCall, outcome: Exclude<CallOutcome, { ok: true }>, unmark = false): Settlement | null {
    if (outcome.fenced) return null;
    if (call.problem) return stop(call.item, { code: call.problem.code, message: call.problem.message }, unmark);
    return retryOrStop(call.item, outcome.error);
  }

  function toolStepCall(item: Item, step: Extract<Step, { kind: 'tool' }>, version: number): StepCall {
    const call: StepCall = {
      item,
      tool: step.tool,
      input: inputFor(item, step),
      version,
      fenced: false,
      finished: false,
      problem: null,
      finish(client, data) {
        return completeInCall(client, item, KIND.tool, outcomeOf(data), toolDetail(data), nextOf(item, data));
      },
      then(outcome) {
        if (!outcome.ok) return Promise.resolve(failedCall(call, outcome));
        if (outcomeOf(outcome.data) === OUTCOME.skipped) stats.skipped++;
        if (call.finished) {
          stats.completed++;
          return Promise.resolve(null);
        }
        try {
          const next = nextOf(item, outcome.data);
          return Promise.resolve<Settlement>({ type: 'advance', item, kind: KIND.tool, outcome: outcomeOf(outcome.data), detail: toolDetail(outcome.data), next });
        } catch (error) {
          if (error instanceof StepProblem) return Promise.resolve(stop(item, { code: error.code, message: error.message }));
          throw error;
        }
      },
    };
    return call;
  }

  async function planSendStep(
    item: Item,
    step: Extract<Step, { kind: 'send' }>,
    sendDeadline: SendWindow,
    permissionVersion: (item: Item) => Promise<number>,
  ): Promise<Planned> {
    const settled = (settlement: Settlement): Planned => ({ type: 'settled', settlement });
    if (!provider) return settled(stop(item, { code: 'no_provider', message: 'No provider is set up for this channel.' }));
    const ref = sendRef(item.enrollment_id, item.seq);

    if (item.send_state === 0) {
      return { type: 'call', call: prepareCall(item, step, await permissionVersion(item), ref, sendDeadline, OUTCOME.sent, true) };
    }

    const startedAt = item.send_started_at?.getTime() ?? item.db_now.getTime();
    const quarantineEnd = bound.quarantineEnd(startedAt, item.send_quarantine_s);
    if (item.db_now.getTime() < quarantineEnd) {
      return settled(defer(item, (quarantineEnd - item.db_now.getTime()) / 1000, false));
    }
    const found = await provider.lookup(ref, { attemptAt: startedAt });
    if (found === null) return settled(defer(item, backoff(item.attempts), false));
    const unknown = typeof found === 'object' && found !== null && 'unknown' in found;
    if (found && !unknown) {
      stats.foundSent++;
      const providerId = foundProviderId(found);
      return settled({ type: 'advance', item, kind: KIND.send, outcome: OUTCOME.foundSent, detail: providerId === undefined ? { ref } : { ref, providerId }, next: nextOf(item, undefined) });
    }
    if (unknown || provider.retryWithoutReceipt !== true || step.purpose !== 'transactional') {
      stats.unknown++;
      return settled({
        type: 'advance',
        item,
        kind: KIND.send,
        outcome: OUTCOME.unknown,
        detail: { ref },
        next: nextOf(item, undefined),
        unknown: { ref, purpose: step.purpose },
      });
    }
    return { type: 'call', call: prepareCall(item, step, await permissionVersion(item), ref, sendDeadline, OUTCOME.resent, false) };
  }

  function prepareCall(
    item: Item,
    step: Extract<Step, { kind: 'send' }>,
    version: number,
    ref: string,
    sendDeadline: SendWindow,
    sentOutcome: Outcome,
    fresh: boolean,
  ): StepCall {
    const call: StepCall = {
      item,
      tool: step.tool,
      input: inputFor(item, step),
      version,
      fenced: false,
      finished: false,
      problem: null,
      async finish(client, data) {
        if (outcomeOf(data) === OUTCOME.skipped) {
          return completeInCall(client, item, KIND.send, OUTCOME.skipped, toolDetail(data), nextOf(item, undefined));
        }
        const { rows } = await client.query<{ ok: boolean }>({
          name: 'engine.step_mark_sending',
          text: 'SELECT engine.step_mark_sending($1, $2) AS ok',
          values: [item.enrollment_id, item.fence],
        });
        return rows[0]?.ok === true;
      },
      async then(outcome) {
        if (!outcome.ok) return failedCall(call, outcome);
        if (outcomeOf(outcome.data) === OUTCOME.skipped) {
          stats.skipped++;
          if (!call.finished) {
            return { type: 'advance', item, kind: KIND.send, outcome: OUTCOME.skipped, detail: toolDetail(outcome.data), next: nextOf(item, undefined) };
          }
          stats.completed++;
          return null;
        }
        const message = PreparedMessage.safeParse(outcome.data);
        if (!message.success || !call.finished) {
          return stop(item, { code: 'invalid_message', message: `${step.tool} did not return a message to send.` }, true);
        }
        return sendNow(item, step, message.data, ref, sendDeadline, sentOutcome, fresh);
      },
    };
    return call;
  }


  async function sendNow(
    item: Item,
    step: Extract<Step, { kind: 'send' }>,
    message: PreparedMessage,
    ref: string,
    sendDeadline: SendWindow,
    sentOutcome: Outcome,
    fresh: boolean,
  ): Promise<Settlement> {
    if (sendDeadline.roomMs <= 0) {
      return stop(
        item,
        {
          code: 'lease_too_short',
          message: `The ${leaseSeconds} s lease leaves no time to send: it must be longer than ${(SAFETY_MS + sendTimeoutMs) / 1000} s.`,
        },
        fresh,
      );
    }
    const sender = provider;
    if (!sender) throw new Error('unreachable: no provider');
    const request = {
      ref,
      channel: message.channel,
      to: message.to,
      body: message.body,
      purpose: step.purpose,
      ...(message.subject === undefined ? {} : { subject: message.subject }),
    };
    if (!bound.allowed(sendDeadline)) {
      stats.withheld++;
      return defer(item, 1, fresh);
    }
    stats.sends++;
    const outcome = await bound.send(sendDeadline, ref, (sendOptions) => sender.send(request, sendOptions));
    if (outcome.kind === 'withheld') {
      stats.withheld++;
      return defer(item, 1, fresh);
    }
    if (outcome.kind === 'timed_out') {
      stats.timedOut++;
      return defer(item, quarantineSeconds, false);
    }
    const { result, saidYes, held } = outcome;
    switch (result.status) {
      case 'sent':
        if (sentOutcome === OUTCOME.resent) stats.resent++;
        return {
          type: 'advance',
          item,
          kind: KIND.send,
          outcome: sentOutcome,
          detail: result.providerId === undefined ? { ref } : { ref, providerId: result.providerId },
          next: nextOf(item, undefined),
        };
      case 'refused':
        stats.refused++;
        return { type: 'advance', item, kind: KIND.send, outcome: OUTCOME.refused, detail: { ref, reason: result.reason }, next: nextOf(item, undefined) };
      case 'uncertain':
        return defer(item, quarantineSeconds, false);
      case 'not_written':
        if (saidYes) {
          log({ ev: 'not_written_after_yes', ref });
          return defer(item, quarantineSeconds, false);
        }
        if (held) {
          stats.withheld++;
          return defer(item, 1, fresh);
        }
        return defer(item, backoff(item.attempts), fresh);
      case 'throttled':
      case 'unavailable':
        return defer(item, backoff(item.attempts, result.retryAfterSeconds), fresh);
    }
  }

  function backoff(attempts: number, hint?: number): number {
    return Math.max(hint ?? 0, Math.min(2 ** Math.max(attempts, 1), MAX_BACKOFF_S));
  }

  function defer(item: Item, delayS: number, unmark: boolean): Settlement {
    return { type: 'defer', item, delayS, unmark, stop: false, error: null };
  }

  function stop(item: Item, error: Record<string, unknown>, unmark = false): Settlement {
    return { type: 'defer', item, delayS: 0, unmark, stop: true, error };
  }

  function retryOrStop(item: Item, error: ToolErrorBody): Settlement {
    const detail = { code: error.code, message: error.message, ...(error.approval ? { approvalId: error.approval.id } : {}) };
    if (error.waitsFor !== undefined || (error.code === 'approval_required' && error.approval !== undefined)) {
      return { type: 'defer', item, delayS: backoff(item.attempts, error.retryAfterSeconds), unmark: false, stop: false, error: { ...detail, ...(error.waitsFor ? { waitsFor: error.waitsFor } : {}) } };
    }
    if (error.stoppedOutside !== undefined) return stop(item, { code: error.code, message: mayHaveRun(error.stoppedOutside), mayHaveRun: true });
    if (LOGGED_AND_ON.has(error.code)) return loggedAndOn(item, detail);
    if (NEEDS_ATTENTION.has(error.code) || item.attempts >= maxAttempts) return stop(item, detail);
    return { type: 'defer', item, delayS: backoff(item.attempts, error.retryAfterSeconds), unmark: false, stop: false, error: detail };
  }

  function mayHaveRun(stopped: NonNullable<ToolErrorBody['stoppedOutside']>): string {
    const why = stopped.never === null ? '' : ` (${stopped.never.replace(/\.$/, '')})`;
    return `This step may have run once: it stopped part-way, and what it does cannot safely run twice${why}, so it was not run again. Check whether it took effect, then retry it or remove the Enrollment. A retry runs it again only once its first try's time is up (within a day).`;
  }

  function loggedAndOn(item: Item, error: { code: string; message: string }): Settlement {
    try {
      const kind = item.def.kind === 'send' ? KIND.send : KIND.tool;
      return { type: 'advance', item, kind, outcome: OUTCOME.skipped, detail: { reason: error.message, error }, next: nextOf(item, undefined) };
    } catch (problem) {
      if (problem instanceof StepProblem) return stop(item, error);
      throw problem;
    }
  }

  async function settle(settlements: Settlement[]): Promise<void> {
    if (settlements.length === 0) return;
    settlements.sort((a, b) =>
      a.item.sub_account_id === b.item.sub_account_id
        ? a.item.enrollment_id.localeCompare(b.item.enrollment_id)
        : a.item.sub_account_id.localeCompare(b.item.sub_account_id),
    );
    const json = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));
    const column = <T>(of: (s: Settlement) => T): T[] => settlements.map(of);
    const advance = (s: Settlement) => (s.type === 'advance' ? s : null);
    const deferral = (s: Settlement) => (s.type === 'defer' ? s : null);
    const { rows } = await system.query<{ ok: boolean[] }>({
      name: 'engine.settle_all',
      text: `SELECT engine.settle_all($1::uuid[], $2::uuid[], $3::uuid[], $4::bigint[], $5::boolean[], $6::smallint[], $7::smallint[], $8::jsonb[],
               $9::smallint[], $10::smallint[], $11::float8[], $12::float8[], $13::timestamptz[], $14::jsonb[], $15::text[], $16::text[],
               $17::smallint[], $18::timestamptz[], $19::boolean[], $20::boolean[], $21::jsonb[]) AS ok`,
      values: [
        column((s) => s.item.sub_account_id),
        column((s) => s.item.account_id),
        column((s) => s.item.enrollment_id),
        column((s) => s.item.fence),
        column((s) => s.type === 'advance'),
        column((s) => advance(s)?.kind ?? null),
        column((s) => advance(s)?.outcome ?? null),
        column((s) => json(advance(s)?.detail)),
        column((s) => advance(s)?.next.step ?? null),
        column((s) => advance(s)?.next.state ?? null),
        column((s) => advance(s)?.next.delayS ?? deferral(s)?.delayS ?? null),
        column((s) => (s.type === 'advance' ? s.item.vtNext : null)),
        column((s) => (s.type === 'advance' ? s.item.db_now : null)),
        column((s) => json(advance(s)?.next.save)),
        column((s) => advance(s)?.unknown?.ref ?? null),
        column((s) => advance(s)?.unknown?.purpose ?? null),
        column((s) => s.item.step),
        column((s) => s.item.send_started_at),
        column((s) => deferral(s)?.unmark ?? null),
        column((s) => deferral(s)?.stop ?? null),
        column((s) => json(deferral(s)?.error)),
      ],
    });
    const ok = rows[0]?.ok ?? [];
    for (const [n, s] of settlements.entries()) {
      if (ok[n] !== true) stats.fencedOut++;
      else if (s.type === 'advance') stats.completed++;
      else if (s.stop) stats.stopped++;
      else stats.deferred++;
    }
  }

  async function promoteOnce(): Promise<number> {
    const { client, done } = await checkout(system);
    try {
      await client.query('BEGIN');
      const { rows: timers } = await client.query<{ sub_account_id: string; account_id: string; enrollment_id: string }>(
        `SELECT sub_account_id, account_id, enrollment_id FROM engine.pending
          WHERE state = 0 AND run_at <= now()
          ORDER BY run_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [promoteBatch],
      );
      const frozen = await frozenAmong(client, timers);
      if (frozen.size > 0) {
        await client.query(`UPDATE engine.pending SET run_at = '${PARKED}' WHERE sub_account_id = ANY ($1::uuid[]) AND state = 0 AND run_at <= now()`, [[...frozen.keys()]]);
      }
      const due = timers.filter((row) => !frozen.has(row.sub_account_id));
      if (due.length === 0) {
        await client.query('COMMIT');
        return 0;
      }
      const demand: TagDemand = new Map();
      for (const row of due) addDemand(demand, row.sub_account_id, row.account_id);
      const tags = await takeTags(system, demand, virtualTime);
      await client.query(
        `UPDATE engine.pending p SET state = 1, vt = u.vt
           FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::float8[]) AS u(sub, acc, enr, vt)
          WHERE p.sub_account_id = u.sub AND p.account_id = u.acc AND p.enrollment_id = u.enr`,
        [
          due.map((row) => row.sub_account_id),
          due.map((row) => row.account_id),
          due.map((row) => row.enrollment_id),
          due.map((row) => tags.get(row.sub_account_id)?.next() ?? virtualTime),
        ],
      );
      await client.query('COMMIT');
      stats.promoted += due.length;
      return due.length;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      done();
    }
  }

  async function syncVirtualTime(): Promise<void> {
    const { rows } = await system.query<{ v: number }>('SELECT engine.sync_virtual_time($1) AS v', [virtualTime]);
    const stored = rows[0]?.v;
    if (stored !== undefined && stored > virtualTime) virtualTime = stored;
  }

  let shutdown = new AbortController();
  let running: Promise<void>[] = [];

  async function loop(signal: AbortSignal, name: string, body: () => Promise<number>, idleMs: number, maxIdleMs: number): Promise<void> {
    let idle = idleMs;
    while (!signal.aborted) {
      try {
        const n = await body();
        if (n > 0) {
          idle = idleMs;
          continue;
        }
        await waitBetweenPasses(idle, signal);
        idle = Math.min(idle * 2, maxIdleMs);
      } catch (error) {
        stats.errors++;
        log({ ev: `${name}_error`, msg: error instanceof Error ? error.message : String(error) });
        await waitBetweenPasses(500, signal);
      }
    }
  }

  async function every(signal: AbortSignal, name: string, ms: number, body: () => Promise<unknown>): Promise<void> {
    while (!signal.aborted) {
      await waitBetweenPasses(ms, signal);
      if (signal.aborted) return;
      try {
        await body();
      } catch (error) {
        stats.errors++;
        log({ ev: `${name}_error`, msg: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  return {
    versions,
    stats,
    async start() {
      if (running.length) return;
      if (shutdown.signal.aborted) shutdown = new AbortController();
      const { signal } = shutdown;
      await bound.arm();
      await maintain(system);
      await syncVirtualTime();
      if (signal.aborted) return;
      log({ ev: 'start', worker: workerId, loops, batchSize, leaseSeconds, stallLimitMs, quarantineSeconds, virtualTime });
      running = [
        loop(signal, 'promote', promoteOnce, 100, 100),
        loop(signal, 'due', () => triggers.raiseDue(), 1_000, 1_000),
        loop(signal, 'redeliver', () => triggers.redeliver(), 1_000, 1_000),
        every(signal, 'virtual_time', 1_000, syncVirtualTime),
        every(signal, 'maintain', 3_600_000, () => maintain(system)),
        every(signal, 'retention', 3_600_000, async () => {
          await pruneOutbox(system);
          await pruneReceipts(system);
        }),
        ...Array.from({ length: loops }, (_, n) => loop(signal, `work${n}`, runOnce, 10, 200)),
      ];
    },
    async stop(graceMs = 20_000) {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      log({ ev: 'stopping', worker: workerId });
      await drainWithin(Promise.all(running).then(drain), graceMs);
      running = [];
      bound.stop();
      await syncVirtualTime().catch(() => undefined);
      log({ ev: 'stopped', worker: workerId, ...stats });
    },
    runOnce,
    drain,
    promoteOnce,
    async enrol(events) {
      const fresh = await withinRetention(system, events);
      const n = await enrolEvents(system, fresh, virtualTime);
      stats.enrolled += n;
      return n + (await triggers.fire(fresh));
    },
    raiseDue: () => triggers.raiseDue(),
    redeliver: (claimed) => triggers.redeliver(claimed),
    maintain: (now) => maintain(system, now),
  };
}

export async function moveTimers(system: pg.Pool, seconds: number): Promise<number> {
  const { rowCount } = await system.query('UPDATE engine.pending SET run_at = run_at - make_interval(secs => $1) WHERE state IN (0, 3)', [seconds]);
  const { rowCount: due } = await system.query(
    'UPDATE engine.scheduled_event SET run_at = run_at - make_interval(secs => $1), missed_at = missed_at - make_interval(secs => $1)',
    [seconds],
  );
  return (rowCount ?? 0) + (due ?? 0);
}
