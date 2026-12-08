// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { OUTCOME, enrolEvents, maintain, publishWorkflowVersion, type Purpose } from '@mados/engine';
import type { OutboxEvent } from '@mados/outbox';
import { newId, type TenantContext } from '@mados/shared';
import pg from 'pg';
import { cloneTemplate, dropDatabase, endPool, type DatabaseTarget } from '../src/database.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export interface EngineConfig {
  leaseSeconds: number;
  stallLimitMs: number;
  lookupLagSeconds: number;
  sendTimeoutMs: number;
  quarantineSeconds?: number;
  loops?: number;
  batchSize?: number;
}

export const SHORT: EngineConfig = { leaseSeconds: 7, stallLimitMs: 1_200, lookupLagSeconds: 0.5, sendTimeoutMs: 200 };

export const LAG_MS = 500;

export type ProviderLine =
  | { type: 'write' | 'checked' | 'held' | 'lookup' | 'released'; ref: string; worker: string; at: number; found?: boolean }
  | { type: 'probe'; ref: string; worker: string; at: number; ok: boolean };

export function providerLines(file: string): ProviderLine[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as ProviderLine);
}

export function recordLine(file: string, line: ProviderLine): void {
  appendFileSync(file, `${JSON.stringify(line)}\n`);
}

export function freezeLoop(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function childrenOf(pid: number): number[] {
  if (existsSync('/proc/self/stat')) {
    const found: number[] = [];
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (Number(fields[1]) === pid) found.push(Number(name));
      } catch {
      }
    }
    return found;
  }
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  return out
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([child, parent]) => parent === pid && child !== undefined && Number.isFinite(child))
    .map(([child]) => child ?? 0);
}

export function processState(pid: number): string | null {
  if (existsSync('/proc/self/stat')) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    } catch {
      return null;
    }
  }
  try {
    const state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return state === '' ? null : state.slice(0, 1);
  } catch {
    return null;
  }
}

export function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
  }
}

export async function waitFor<T>(what: string, probe: () => T | undefined | Promise<T | undefined>, timeoutMs: number, everyMs = 20): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(everyMs);
  }
}

export interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  at: number;
}

export interface Child {
  readonly name: string;
  readonly pid: number;
  readonly lines: Record<string, unknown>[];
  readonly stderr: string[];
  readonly exited: Promise<Exit>;
  exit: Exit | null;
}

const children = new Set<number>();

function spawnScript(script: string, name: string, env: Record<string, string>): Child {
  const child: ChildProcess = spawn(process.execPath, [path.join(HERE, script)], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (child.pid === undefined) throw new Error(`${script} did not start`);
  const pid = child.pid;
  children.add(pid);
  const lines: Record<string, unknown>[] = [];
  const stderr: string[] = [];
  let buffer = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    buffer += chunk;
    let n = buffer.indexOf('\n');
    while (n >= 0) {
      const line = buffer.slice(0, n);
      buffer = buffer.slice(n + 1);
      try {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        lines.push({ raw: line });
      }
      n = buffer.indexOf('\n');
    }
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => stderr.push(chunk));
  const handle: Child = {
    name,
    pid,
    lines,
    stderr,
    exit: null,
    exited: new Promise<Exit>((resolve) => {
      child.on('exit', (code, sig) => {
        children.delete(pid);
        handle.exit = { code, signal: sig, at: Date.now() };
        resolve(handle.exit);
      });
    }),
  };
  return handle;
}

export function killAll(): void {
  for (const pid of children) {
    for (const grandchild of childrenOf(pid)) signal(grandchild, 'SIGKILL');
    signal(pid, 'SIGKILL');
  }
}

export interface Stage {
  target: DatabaseTarget;
  admin: pg.Pool;
  system: pg.Pool;
  accountId: string;
  subAccountId: string;
  providerFile: string;
  extraPids: number[];
  runners: Runner[];
  enrol(count: number): Promise<string[]>;
  close(): Promise<void>;
}

const TRIGGER = 'attack.lead';

export async function stage(purpose: Purpose = 'transactional'): Promise<Stage> {
  const target = await cloneTemplate();
  const admin = new pg.Pool({ connectionString: target.admin, max: 3 });
  const system = new pg.Pool({ connectionString: target.migrator, max: 3 });
  const dir = mkdtempSync(path.join(tmpdir(), 'attack-engine-'));
  const accountId = newId();
  const brandId = newId();
  const subAccountId = newId();
  await system.query(`INSERT INTO accounts (id, name, kind) VALUES ($1, 'Attack Agency', 'agency')`, [accountId]);
  await system.query(`INSERT INTO brands (account_id, id, name, is_default) VALUES ($1, $2, 'Attack', true)`, [accountId, brandId]);
  await system.query(`INSERT INTO sub_accounts (id, account_id, brand_id, name) VALUES ($1, $2, $3, 'Attack Sub')`, [subAccountId, accountId, brandId]);
  await maintain(system);
  await publishWorkflowVersion(system, {
    accountId,
    subAccountId,
    publisherRole: { builtIn: 'admin' },
    definition: {
      format: 1,
      trigger: { event: TRIGGER },
      steps: [{ kind: 'send', tool: 'sample-messages.compose', input: { recordId: '{{record.id}}', to: '+15550100', text: 'Thanks' }, purpose }],
    },
  });
  const s: Stage = {
    target,
    admin,
    system,
    accountId,
    subAccountId,
    providerFile: path.join(dir, 'provider.jsonl'),
    extraPids: [],
    runners: [],
    async enrol(count) {
      const events: OutboxEvent[] = Array.from({ length: count }, () => ({
        kind: 'business',
        eventId: newId(),
        accountId,
        subAccountId,
        orderingKey: subAccountId,
        activityId: null,
        createdAt: new Date(),
        type: TRIGGER,
        schemaVersion: 1,
        recordKind: 'contact',
        recordId: newId(),
        data: {},
      }));
      await enrolEvents(system, events);
      const { rows } = await system.query<{ enrollment_id: string }>(
        `SELECT enrollment_id FROM engine.pending WHERE event_id = ANY($1::uuid[]) ORDER BY vt`,
        [events.map((event) => event.eventId)],
      );
      return rows.map((row) => row.enrollment_id);
    },
    async close() {
      for (const runner of s.runners) {
        for (const pid of childrenOf(runner.pid)) signal(pid, 'SIGKILL');
        signal(runner.pid, 'SIGKILL');
      }
      for (const pid of s.extraPids) signal(pid, 'SIGKILL');
      await Promise.all(s.runners.map((runner) => Promise.race([runner.exited, sleep(5_000)])));
      await Promise.all([endPool(system), endPool(admin)]);
      await dropDatabase(target).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return s;
}

export const refOf = (enrollmentId: string) => `${enrollmentId}:0`;

export interface PendingRow {
  state: number;
  attempts: number;
  send_state: number;
  lease_owner: string | null;
}

export async function pendingRow(s: Stage, enrollmentId: string): Promise<PendingRow | null> {
  const { rows } = await s.system.query<PendingRow>(
    `SELECT state, attempts, send_state, lease_owner FROM engine.pending WHERE enrollment_id = $1`,
    [enrollmentId],
  );
  return rows[0] ?? null;
}

export async function sendOutcomes(s: Stage, enrollmentId: string): Promise<number[]> {
  const { rows } = await s.system.query<{ outcome: number }>(
    `SELECT outcome FROM engine.history WHERE enrollment_id = $1 AND kind = 2 ORDER BY seq, finished_at`,
    [enrollmentId],
  );
  return rows.map((row) => row.outcome);
}

export type FaultKind =
  | 'compliant'
  | 'ignores-check'
  | 'checks-at-queue'
  | 'retry-after-cut'
  | 'hang'
  | 'watchdog-dies-before-check';

export interface Fault {
  kind: FaultKind;
  beforeWriteMs?: number;
  freezeAfterCheckMs?: number;
  sends?: number;
  afterResend?: boolean;
}

export const RESEND_WAIT_MS = 60_000;

export interface RunnerConfig {
  worker: string;
  tag: string;
  migrator: string;
  app: string;
  providerFile: string;
  lagMs: number;
  engine: EngineConfig;
  fault?: Fault;
  poolMax?: number;
}

export interface Runner extends Child {
  config: RunnerConfig;
}

export async function startRunner(s: Stage, worker: string, engine: EngineConfig, fault?: Fault, poolMax?: number): Promise<Runner> {
  const config: RunnerConfig = {
    worker,
    tag: `attack-${s.target.name.slice(-8)}-${worker}`,
    migrator: s.target.migrator,
    app: s.target.app,
    providerFile: s.providerFile,
    lagMs: LAG_MS,
    engine,
    ...(fault === undefined ? {} : { fault }),
    ...(poolMax === undefined ? {} : { poolMax }),
  };
  const runner: Runner = Object.assign(spawnScript('attack-engine-runner.ts', worker, { ATTACK_RUNNER: JSON.stringify(config) }), { config });
  s.runners.push(runner);
  await Promise.race([
    waitFor(`runner ${worker} to start`, () => (runner.lines.some((line) => line['ev'] === 'start') ? true : undefined), 30_000),
    runner.exited.then((exit) => {
      throw new Error(`runner ${worker} exited before it started (${JSON.stringify(exit)}): ${runner.stderr.join('')}`);
    }),
  ]);
  return runner;
}

export function watchdogOf(runner: Runner): Promise<number> {
  return waitFor(`the watchdog of ${runner.name}`, () => childrenOf(runner.pid)[0], 5_000);
}

export function linesBy(s: Stage, worker: string, ref: string, type: ProviderLine['type']): ProviderLine[] {
  return providerLines(s.providerFile).filter((line) => line.worker === worker && line.ref === ref && line.type === type);
}

export function writesOf(s: Stage, ref: string): ProviderLine[] {
  return providerLines(s.providerFile).filter((line) => line.ref === ref && line.type === 'write');
}

export interface SendRun {
  ref: string;
  writes: ProviderLine[];
  outcomes: number[];
  sender: Exit | null;
  claimedAt: number;
  probe: boolean | null;
}

export interface SendScenario {
  sender?: Partial<EngineConfig>;
  reclaimer?: Partial<EngineConfig>;
  fault: Fault;
  beforeEnrol?: (s: Stage, sender: Runner) => Promise<void>;
  afterCheck?: (s: Stage, sender: Runner) => Promise<void>;
}

export async function sendWithReclaim(scenario: SendScenario): Promise<SendRun> {
  const s = await stage();
  try {
    const sender = await startRunner(s, 'A', { ...SHORT, ...scenario.sender }, scenario.fault);
    await scenario.beforeEnrol?.(s, sender);
    const [enrollment] = await s.enrol(1);
    if (enrollment === undefined) throw new Error('nothing was enrolled');
    const ref = refOf(enrollment);
    await waitFor(
      'runner A to claim the send',
      async () => ((await pendingRow(s, enrollment))?.lease_owner === 'A' || providerLines(s.providerFile).some((line) => line.worker === 'A') ? true : undefined),
      15_000,
      10,
    );
    const claimedAt = Date.now();
    if (scenario.afterCheck) {
      await waitFor("runner A's check", () => (linesBy(s, 'A', ref, 'checked').length > 0 ? true : undefined), 15_000, 10);
      await scenario.afterCheck(s, sender);
    }
    await startRunner(s, 'B', { ...SHORT, ...scenario.reclaimer });
    await waitFor('the Enrollment to finish', async () => ((await pendingRow(s, enrollment)) === null ? true : undefined), 60_000, 100);
    const lateUntil = claimedAt + (scenario.fault.beforeWriteMs ?? 0) + (scenario.fault.freezeAfterCheckMs ?? 0) + 1_500;
    if (Date.now() < lateUntil) await sleep(lateUntil - Date.now());
    if (scenario.fault.afterResend) {
      await waitFor(
        "runner A's request held for the resend to land",
        () => {
          if (sender.exit) return true;
          const lines = providerLines(s.providerFile);
          const released = lines.findIndex((line) => line.type === 'released' && line.worker === 'A' && line.ref === ref);
          if (released < 0) return undefined;
          return lines.slice(released + 1).some((line) => line.worker === 'A' && line.ref === ref && (line.type === 'write' || line.type === 'held')) ? true : undefined;
        },
        RESEND_WAIT_MS + 15_000,
        50,
      );
    }
    const probe = providerLines(s.providerFile).find((line) => line.type === 'probe');
    return {
      ref,
      writes: writesOf(s, ref),
      outcomes: await sendOutcomes(s, enrollment),
      sender: sender.exit,
      claimedAt,
      probe: probe?.type === 'probe' ? probe.ok : null,
    };
  } finally {
    await s.close();
  }
}

export const FROZEN_AFTER_CHECK: SendScenario = { fault: { kind: 'compliant', freezeAfterCheckMs: 11_000 } };

export const LATE_TO_THE_WRITE: SendScenario = { fault: { kind: 'compliant', beforeWriteMs: 11_000, afterResend: true } };

export function stoppedWatchdog(): Pick<SendScenario, 'beforeEnrol' | 'afterCheck'> {
  let watchdog = 0;
  return {
    async beforeEnrol(s, sender) {
      watchdog = await watchdogOf(sender);
      s.extraPids.push(watchdog);
    },
    afterCheck() {
      signal(watchdog, 'SIGSTOP');
      return Promise.resolve();
    },
  };
}

const RECORDED_SENT =new Set<number>([OUTCOME.sent, OUTCOME.foundSent, OUTCOME.resent]);

export function sendProblems(run: SendRun): string[] {
  const problems: string[] = [];
  if (run.writes.length !== 1) {
    problems.push(`the provider received ${run.ref} ${run.writes.length} times (${run.writes.map((w) => w.worker).join(', ')})`);
  }
  if (run.outcomes.length !== 1) problems.push(`the engine recorded ${run.outcomes.length} outcomes for the send`);
  const [outcome] = run.outcomes;
  if (outcome !== undefined && !RECORDED_SENT.has(outcome)) problems.push(`the engine recorded outcome ${outcome} for a send that went`);
  return problems;
}

export async function terminate(admin: pg.Pool | pg.Client, tag: string): Promise<number> {
  const { rows } = await admin.query<{ n: string }>(
    `SELECT count(pg_terminate_backend(pid))::text AS n FROM pg_stat_activity WHERE application_name LIKE $1 AND datname = current_database() AND pid <> pg_backend_pid()`,
    [`${tag}%`],
  );
  return Number(rows[0]?.n ?? 0);
}

export interface DropConfig {
  mode: 'drizzle-borrowed' | 'client-storm';
  impl?: 'product' | 'unheard';
  admin: string;
  app: string;
  tag: string;
  ctx: TenantContext;
}

export interface DropSummary {
  survived: true;
  failures?: number;
  calls?: number;
  totalCount?: number;
  idleCount?: number;
  waitingCount?: number;
  recovered?: boolean;
  idleInTransaction?: number;
  error?: string;
}

export async function runDrops(config: DropConfig): Promise<{ exit: Exit; summary: DropSummary | null; stderr: string }> {
  const child = spawnScript('attack-engine-drops.ts', config.mode, { ATTACK_DROPS: JSON.stringify(config) });
  const exit = await Promise.race([
    child.exited,
    sleep(60_000).then(() => {
      signal(child.pid, 'SIGKILL');
      return child.exited;
    }),
  ]);
  const summary = (child.lines.find((line) => line['survived'] === true) as DropSummary | undefined) ?? null;
  return { exit, summary, stderr: child.stderr.join('') };
}

export function workflowContext(s: Stage): TenantContext {
  return { accountId: s.accountId, subAccountId: s.subAccountId, principal: { kind: 'workflow', id: newId() }, permissionVersion: 0 };
}
