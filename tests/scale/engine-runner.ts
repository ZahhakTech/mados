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
import { NoteStore, createNotesTools, createPostgresOperationStore, createRegistry } from '@mados/tools';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

const env = (key: string, fallback: string): string => process.env[key] ?? fallback;
const num = (key: string, fallback: number): number => Number(process.env[key] ?? fallback);

const WORKER = process.argv[2] ?? `w${process.pid}`;
const PROVIDER = env('LOAD_PROVIDER_URL', 'http://127.0.0.1:8080');
const STALL_MS = num('LOAD_STALL_MS', 90_000);
const log = (entry: Record<string, unknown>) => process.stdout.write(`${JSON.stringify({ t: Date.now(), worker: WORKER, ...entry })}\n`);

const timeouts = { statement_timeout: 30_000, idle_in_transaction_session_timeout: 15_000 };
const system = new pg.Pool({ connectionString: env('LOAD_MIGRATOR_URL', ''), max: num('LOAD_SYSTEM_POOL', 12), application_name: `load-${WORKER}-system`, ...timeouts });
const app = new pg.Pool({ connectionString: env('LOAD_APP_URL', ''), max: num('LOAD_APP_POOL', 40), application_name: `load-${WORKER}-app`, ...timeouts });
system.on('error', (e) => log({ ev: 'pool_error', pool: 'system', msg: e.message }));
app.on('error', (e) => log({ ev: 'pool_error', pool: 'app', msg: e.message }));

let stallNext = false;
process.on('SIGUSR2', () => {
  stallNext = true;
  log({ ev: 'stall_armed', ms: STALL_MS });
});

const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });
type Posted = { kind: 'not_written' } | { kind: 'failed' } | { kind: 'response'; status: number; text: string };

function post(path: string, body: string, timeoutMs: number, mayWrite: () => boolean): Promise<Posted> {
  return new Promise((resolve) => {
    let written = false;
    let settled = false;
    const finish = (posted: Posted) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(posted);
    };
    const req = http.request(`${PROVIDER}${path}`, {
      method: 'POST',
      agent,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    });
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    req.on('socket', (socket) => {
      const write = () => {
        if (settled) return;
        if (!mayWrite()) {
          finish({ kind: 'not_written' });
          req.destroy();
          return;
        }
        if (stallNext) {
          stallNext = false;
          log({ ev: 'stall_after_check', ms: STALL_MS, request: body });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, STALL_MS);
          log({ ev: 'stall_woke', request: body });
        }
        written = true;
        req.end(body);
      };
      if (socket.connecting) socket.once('connect', write);
      else write();
    });
    req.on('response', (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => finish({ kind: 'response', status: res.statusCode ?? 0, text }));
      res.on('error', () => finish({ kind: 'failed' }));
    });
    req.on('error', () => finish(written ? { kind: 'failed' } : { kind: 'not_written' }));
  });
}

const provider: SendProvider = {
  async send(request, options): Promise<SendResult> {
    const body = JSON.stringify({ ref: request.ref, channel: request.channel, purpose: request.purpose });
    const posted = await post('/send', body, options.timeoutMs, options.mayWrite);
    if (posted.kind === 'not_written') return { status: 'not_written' };
    if (posted.kind === 'failed') return { status: 'uncertain' };
    if (posted.status === 200) return { status: 'sent', providerId: (JSON.parse(posted.text) as { id: string }).id };
    if (posted.status >= 400 && posted.status < 500) return { status: 'refused', reason: posted.text };
    return { status: 'uncertain' };
  },
  async lookup(ref) {
    try {
      const r = await fetch(`${PROVIDER}/lookup?ref=${encodeURIComponent(ref)}`, { signal: AbortSignal.timeout(3_000) });
      if (r.status !== 200) return null;
      return ((await r.json()) as { found: boolean }).found;
    } catch {
      return null;
    }
  },
};

const db = createTenantDatabase(app);
const versions = new WorkflowVersions(system);
const engine = createEngine({
  system,
  database: db,
  registry: createRegistry([...createNotesTools(new NoteStore()), createSampleMessageTool()]),
  permissions: createPermissionCheck({ db, sources: { workflows: workflowSource(versions), workflowAiSteps: workflowAiStepSource(versions) } }),
  operations: createPostgresOperationStore(),
  provider,
  versions,
  workerId: WORKER,
  loops: num('LOAD_LOOPS', 4),
  batchSize: num('LOAD_BATCH', 100),
  concurrency: num('LOAD_CONCURRENCY', 8),
  groupSize: num('LOAD_GROUP', 25),
  log: (entry) => log(entry),
});

for (;;) {
  try {
    await engine.start();
    break;
  } catch (error) {
    log({ ev: 'start_failed', msg: (error as Error).message });
    await sleep(1_000);
  }
}
log({ ev: 'started', pid: process.pid });
const timer = setInterval(() => log({ ev: 'stats', ...engine.stats }), 5_000);
const stop = async () => {
  clearInterval(timer);
  await engine.stop();
  log({ ev: 'stats', final: true, ...engine.stats });
  await system.end().catch(() => undefined);
  await app.end().catch(() => undefined);
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
