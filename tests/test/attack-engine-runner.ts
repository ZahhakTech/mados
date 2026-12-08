// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createTenantDatabase } from '@mados/db';
import {
  WorkflowVersions,
  createEngine,
  createSampleMessageTool,
  workflowAiStepSource,
  workflowSource,
  type SendProvider,
  type SendResult,
} from '@mados/engine';
import { createPermissionCheck } from '@mados/roles';
import { createPostgresOperationStore, createRegistry } from '@mados/tools';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { RESEND_WAIT_MS, childrenOf, freezeLoop, processState, providerLines, recordLine, type ProviderLine, type RunnerConfig } from './attack-engine.ts';

const config = JSON.parse(process.env['ATTACK_RUNNER'] ?? '{}') as RunnerConfig;
const { worker, providerFile, lagMs, fault } = config;
const out = (entry: Record<string, unknown>) => process.stdout.write(`${JSON.stringify({ worker, ...entry })}\n`);

const timeouts = { statement_timeout: 10_000, idle_in_transaction_session_timeout: 10_000 };
const system = new pg.Pool({ connectionString: config.migrator, max: config.poolMax ?? 4, application_name: `${config.tag}-system`, ...timeouts });
const app = new pg.Pool({ connectionString: config.app, max: config.poolMax ?? 4, application_name: `${config.tag}-app`, ...timeouts });

let faultsLeft = fault?.sends ?? 1;

function killWatchdogUnheard(): void {
  for (const pid of childrenOf(process.pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      continue;
    }
    for (let n = 0; n < 400; n++) {
      const state = processState(pid);
      if (state === null || state === 'Z') break;
      freezeLoop(5);
    }
  }
}

async function untilResent(ref: string): Promise<void> {
  const until = Date.now() + RESEND_WAIT_MS;
  const resent = () => providerLines(providerFile).some((line) => line.type === 'write' && line.ref === ref);
  while (!resent() && Date.now() < until) await sleep(20);
  recordLine(providerFile, { type: 'released', ref, worker, at: Date.now(), found: resent() });
}

const provider: SendProvider = {
  retryWithoutReceipt: true,
  async send(request, { mayWrite }): Promise<SendResult> {
    const faulty = faultsLeft > 0 ? fault : undefined;
    if (faulty) faultsLeft--;
    const line = (type: Exclude<ProviderLine['type'], 'probe'>) => recordLine(providerFile, { type, ref: request.ref, worker, at: Date.now() });
    const sent: SendResult = { status: 'sent', providerId: `${worker}-${Date.now()}` };
    const passed = () => {
      line('checked');
      if (faulty?.freezeAfterCheckMs) freezeLoop(faulty.freezeAfterCheckMs);
    };
    switch (faulty?.kind) {
      case 'hang':
        return new Promise<SendResult>(() => undefined);
      case 'ignores-check':
        await sleep(faulty.beforeWriteMs ?? 0);
        line('write');
        return sent;
      case 'checks-at-queue': {
        if (!mayWrite()) {
          line('held');
          return { status: 'not_written' };
        }
        passed();
        await sleep(faulty.beforeWriteMs ?? 0);
        if (faulty.afterResend) await untilResent(request.ref);
        line('write');
        return sent;
      }
      case 'retry-after-cut': {
        if (!mayWrite()) return { status: 'not_written' };
        passed();
        line('write');
        await sleep(faulty.beforeWriteMs ?? 0);
        if (!mayWrite()) {
          line('held');
          return { status: 'not_written' };
        }
        line('write');
        return sent;
      }
      case 'watchdog-dies-before-check': {
        await sleep(faulty.beforeWriteMs ?? 0);
        killWatchdogUnheard();
        const ok = mayWrite();
        recordLine(providerFile, { type: 'probe', ref: request.ref, worker, at: Date.now(), ok });
        if (!ok) return { status: 'not_written' };
        passed();
        line('write');
        return sent;
      }
      default: {
        await sleep(faulty?.beforeWriteMs ?? 0);
        if (faulty?.afterResend) await untilResent(request.ref);
        if (!mayWrite()) {
          line('held');
          return { status: 'not_written' };
        }
        passed();
        line('write');
        return sent;
      }
    }
  },
  lookup(ref) {
    const now = Date.now();
    const found = providerLines(providerFile).some((line) => line.type === 'write' && line.ref === ref && line.at + lagMs <= now);
    recordLine(providerFile, { type: 'lookup', ref, worker, at: now, found });
    return Promise.resolve(found);
  },
};

const db = createTenantDatabase(app);
const versions = new WorkflowVersions(system);
const engine = createEngine({
  system,
  database: db,
  registry: createRegistry([createSampleMessageTool()]),
  permissions: createPermissionCheck({ db, sources: { workflows: workflowSource(versions), workflowAiSteps: workflowAiStepSource(versions) } }),
  operations: createPostgresOperationStore(),
  provider,
  versions,
  workerId: worker,
  loops: config.engine.loops ?? 1,
  batchSize: config.engine.batchSize ?? 10,
  concurrency: 4,
  leaseSeconds: config.engine.leaseSeconds,
  stallLimitMs: config.engine.stallLimitMs,
  lookupLagSeconds: config.engine.lookupLagSeconds,
  sendTimeoutMs: config.engine.sendTimeoutMs,
  ...(config.engine.quarantineSeconds === undefined ? {} : { quarantineSeconds: config.engine.quarantineSeconds }),
  log: out,
});

const pools = () => ({
  system: { total: system.totalCount, idle: system.idleCount, waiting: system.waitingCount },
  app: { total: app.totalCount, idle: app.idleCount, waiting: app.waitingCount },
});
setInterval(() => out({ ev: 'stats', ...engine.stats, pools: pools() }), 250).unref();
process.on('SIGTERM', () => {
  void engine.stop(2_000).then(() => process.exit(0));
});
await engine.start();
