// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { FieldProblem } from '@mados/tools';
import ipaddr from 'ipaddr.js';
import { isHeldHosts, type HeldHosts } from './hold.ts';
import { Refused, reachOut, type Network } from './network.ts';

export interface CodeLimits {
  timeMs: number;
  memoryBytes: number;
  heapMb: number;
  outputBytes: number;
  printLines: number;
  printBytes: number;
  lineBytes: number;
  errorBytes: number;
  responseBytes: number;
  requestBytes: number;
  fetchesAtOnce: number;
  fetchesWaiting: number;
  pollMs: number;
}

export const DEFAULT_LIMITS: CodeLimits = {
  timeMs: 5_000,
  memoryBytes: 256 * 1024 * 1024,
  heapMb: 128,
  outputBytes: 1024 * 1024,
  printLines: 200,
  printBytes: 64 * 1024,
  lineBytes: 2_000,
  errorBytes: 4_000,
  responseBytes: 5 * 1024 * 1024,
  requestBytes: 1024 * 1024,
  fetchesAtOnce: 4,
  fetchesWaiting: 32,
  pollMs: 20,
};

export const MASK = '•••';

export class ToolFailure extends Error {
  readonly code: string;
  readonly fields: FieldProblem[] | undefined;
  constructor(code: string, message: string, fields?: FieldProblem[]) {
    super(message);
    this.code = code;
    this.fields = fields;
  }
}

export class StopRun extends Error {}

export interface CodeRun {
  tenant: string;
  source: string;
  inputs: Record<string, unknown>;
  sharedInputs?: Readonly<Record<string, Uint8Array>>;
  nodeThreads?: false;
  secrets: Record<string, string>;
  reach: HeldHosts;
  callTool(name: string, input: unknown, stopped: AbortSignal): Promise<unknown>;
  limits?: Partial<CodeLimits>;
}

export interface CodeRunResult {
  ok: boolean;
  outputs: Record<string, unknown> | null;
  error: string | null;
  limit: 'time' | 'memory' | 'output' | null;
  printed: string[];
  refused: CodeRefusal[];
  cpuMs: number;
  wallMs: number;
  meteredMs: number;
}

export interface CodeRefusal {
  request: string;
  reason: string;
}

export const REFUSED_LISTED = 20;

function refusedRequest(method: unknown, url: unknown): string {
  const verb = typeof method === 'string' && /^[A-Za-z]{1,16}$/.test(method) ? method.toUpperCase() : 'GET';
  let where = 'an address that is not a web address';
  if (typeof url === 'string') {
    try {
      const parsed = new URL(url);
      where = parsed.host === '' ? `a ${parsed.protocol} address` : `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
    }
  }
  return `${verb} ${where}`.slice(0, 300);
}

export interface CodeRuntime {
  run(run: CodeRun): Promise<CodeRunResult>;
  maxMeteredMs(limits?: Partial<CodeLimits>): number;
  close(): Promise<void>;
}

export interface CodeRuntimeOptions {
  network: Network;
  limits?: Partial<CodeLimits>;
  blockedRanges?: readonly string[];
  perTenant?: number;
  total?: number;
  deno?: string;
}

const RUNNER = new URL('../sandbox/runner.js', import.meta.url);

export function denoExecutable(): string {
  const require = createRequire(import.meta.url);
  const api = require('deno/install_api.cjs') as { runInstall(): string };
  return api.runInstall();
}

const CLOCK_TICKS = 100;

export function processCpuMs(pid: number | undefined): number | null {
  if (pid === undefined || process.platform !== 'linux') return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const user = Number(fields[11]);
    const system = Number(fields[12]);
    if (!Number.isFinite(user) || !Number.isFinite(system)) return null;
    return ((user + system) * 1000) / CLOCK_TICKS;
  } catch {
    return null;
  }
}

export function meter(cpuMs: number, wallMs: number): number {
  return Math.max(1, Math.ceil(cpuMs) + Math.ceil(wallMs / 20));
}

export function maxMetered(limits: CodeLimits): number {
  const wall = limits.timeMs + 2_000;
  return meter(4 * wall, wall);
}

function writeStart(stdin: NodeJS.WritableStream, start: { inputs: Record<string, unknown> } & Record<string, unknown>, shared: Readonly<Record<string, Uint8Array>> = {}): void {
  const line = JSON.stringify(start);
  const extra = Object.entries(shared).filter(([name]) => !(name in start.inputs));
  if (extra.length === 0) {
    stdin.write(`${line}\n`);
    return;
  }
  let open = line.slice(0, -2);
  for (const [name, json] of extra) {
    stdin.write(`${open}${open.endsWith('{') ? '' : ','}${JSON.stringify(name)}:`);
    stdin.write(json);
    open = '';
  }
  stdin.write('}}\n');
}

function places(size: number) {
  let used = 0;
  const waiting: (() => void)[] = [];
  return {
    async take(): Promise<() => void> {
      if (used >= size) await new Promise<void>((resolve) => waiting.push(resolve));
      else used++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const next = waiting.shift();
        if (next) next();
        else used--;
      };
    },
  };
}

export function masker(secrets: Record<string, string>): (text: string) => string {
  const values = [...new Set(Object.values(secrets))].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length);
  const forms = [...new Set(values.flatMap((v) => [v, JSON.stringify(v).slice(1, -1)]))].sort((a, b) => b.length - a.length);
  return (text) => forms.reduce((t, v) => t.split(v).join(MASK), text);
}

function maskDeep(value: unknown, mask: (text: string) => string): unknown {
  return JSON.parse(mask(JSON.stringify(value ?? null))) as unknown;
}

interface EndReport {
  t: 'end';
  ok: boolean;
  json?: string;
  error?: string;
  limit?: 'time' | 'memory' | 'output';
  size?: number;
  printed?: string[];
  cpuMs?: number;
}

const LIMIT_TEXT = {
  time: (l: CodeLimits) => `The code was stopped at its time limit of ${l.timeMs / 1000} seconds.`,
  memory: (l: CodeLimits) => `The code was stopped at its memory limit of ${Math.round(l.memoryBytes / 1024 / 1024)} MB.`,
  output: (l: CodeLimits, size?: number) =>
    `The code's output is too large: ${size ? `${(size / 1024 / 1024).toFixed(1)} MB, ` : ''}over the limit of ${Math.round(l.outputBytes / 1024)} KB. Return less, or keep large data outside the workflow.`,
};

export function createCodeRuntime(options: CodeRuntimeOptions): CodeRuntime {
  const base: CodeLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const blocked = (options.blockedRanges ?? []).map((cidr) => ipaddr.parseCIDR(cidr));
  const deno = options.deno ?? denoExecutable();
  const total = places(options.total ?? 16);
  const tenants = new Map<string, ReturnType<typeof places>>();
  const running = new Set<() => void>();
  let closed = false;

  async function runOnce(run: CodeRun, limits: CodeLimits): Promise<CodeRunResult> {
    const mask = masker(run.secrets);
    const nonce = randomBytes(24).toString('base64url');
    const allowHosts = new Set(run.reach.hosts);
    const outside = new AbortController();
    const started = performance.now();
    const child = spawn(
      '/bin/bash',
      [
        '-c',
        'ulimit -f 0 && ulimit -c 0 && trap "" XFSZ && exec -a deno "$0" "$@"',
        deno,
        'run',
        '--quiet',
        '--no-prompt',
        '--no-config',
        '--no-lock',
        '--no-npm',
        '--no-remote',
        '--deny-net',
        '--deny-read',
        '--deny-write',
        '--deny-run',
        '--deny-env',
        '--deny-ffi',
        '--deny-sys',
        '--deny-import',
        `--v8-flags=--max-old-space-size=${limits.heapMb}`,
        RUNNER.pathname,
      ],
      { cwd: '/', env: { DENO_DIR: '/dev/null', NO_COLOR: '1', DENO_NO_UPDATE_CHECK: '1' }, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const kill = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    };
    running.add(kill);

    let end: EndReport | null = null;
    let lastCpu = 0;
    let hostCpu: number | null = null;
    const sample = () => {
      const now = processCpuMs(child.pid);
      if (now !== null) hostCpu = Math.max(hostCpu ?? 0, now);
    };
    let stderr = '';
    let pending = '';
    let unframed = 0;
    let overflow = false;

    const reply = (message: unknown): Promise<void> =>
      new Promise((resolve) => {
        if (!child.stdin.writable) return resolve();
        child.stdin.write(`${JSON.stringify(message)}\n`, () => resolve());
      });
    const fetchPlaces = places(limits.fetchesAtOnce);
    let fetchesHeld = 0;
    const refused: CodeRefusal[] = [];
    let refusedMore = 0;
    const refuse = (request: { url?: unknown; method?: unknown }, reason: string) => {
      if (refused.length < REFUSED_LISTED) refused.push({ request: mask(refusedRequest(request.method, request.url)), reason: mask(reason).slice(0, 500) });
      else refusedMore++;
    };
    const calls = new Set<Promise<void>>();
    const answerFetch = async (id: number, request: { url?: unknown; method?: unknown; headers?: unknown; body?: unknown }) => {
      if (fetchesHeld >= limits.fetchesAtOnce + limits.fetchesWaiting) {
        const message = `Refused: this code has ${fetchesHeld} requests going out or waiting already; await some before sending more.`;
        refuse(request, message);
        await reply({ id, ok: false, error: { message } });
        return;
      }
      if (typeof request.body === 'string' && (request.body.length * 3) / 4 > limits.requestBytes) {
        const message = `Refused: a request body is at most ${Math.round(limits.requestBytes / 1024)} KB.`;
        refuse(request, message);
        await reply({ id, ok: false, error: { message } });
        return;
      }
      fetchesHeld++;
      const release = await fetchPlaces.take();
      try {
        if (outside.signal.aborted) return;
        const answer = await reachOut(
          { network: options.network, allowHosts, blocked, maxResponseBytes: limits.responseBytes, signal: outside.signal },
          {
            url: typeof request.url === 'string' ? request.url : '',
            method: typeof request.method === 'string' ? request.method : 'GET',
            headers: Array.isArray(request.headers) ? (request.headers as [string, string][]).map(([k, v]) => [String(k), String(v)]) : [],
            body: typeof request.body === 'string' ? Buffer.from(request.body, 'base64') : null,
          },
        );
        await reply({ id, ok: true, value: { status: answer.status, statusText: answer.statusText, headers: answer.headers, body: Buffer.from(answer.body).toString('base64') } });
      } catch (error) {
        if (error instanceof Refused) refuse(request, error.message);
        const message = error instanceof Refused ? error.message : `The request to ${typeof request.url === 'string' ? request.url : 'its address'} failed: ${error instanceof Error ? error.message : String(error)}`;
        await reply({ id, ok: false, error: { message: mask(message) } });
      } finally {
        release();
        fetchesHeld--;
      }
    };
    const answerCall = async (id: number, tool: unknown, input: unknown) => {
      if (outside.signal.aborted) return;
      try {
        const value = await run.callTool(String(tool), maskDeep(input, mask), outside.signal);
        await reply({ id, ok: true, value: value ?? null });
      } catch (error) {
        if (error instanceof StopRun) {
          outside.abort();
          kill();
          return;
        }
        const failure = error instanceof ToolFailure ? error : new ToolFailure('internal', error instanceof Error ? error.message : String(error));
        await reply({ id, ok: false, error: { code: failure.code, message: failure.message, fields: failure.fields } });
      }
    };
    const onLine = (line: string) => {
      const at = line.indexOf(`${nonce} `);
      unframed += at === -1 ? line.length : at;
      if (unframed > limits.printBytes * 16) overflow = true;
      if (at === -1) return;
      let message: { t?: unknown; id?: unknown; cpuMs?: unknown; tool?: unknown; input?: unknown } & Record<string, unknown>;
      try {
        message = JSON.parse(line.slice(at + nonce.length + 1)) as typeof message;
      } catch {
        return;
      }
      if (message.t === 'cpu' && typeof message.cpuMs === 'number') {
        lastCpu = Math.max(lastCpu, message.cpuMs);
        sample();
      } else if (message.t === 'end') {
        end = message as unknown as EndReport;
        sample();
      }
      else if (message.t === 'fetch' && typeof message.id === 'number') void answerFetch(message.id, { url: message['url'], method: message['method'], headers: message['headers'], body: message['body'] });
      else if (message.t === 'call' && typeof message.id === 'number') {
        const call = answerCall(message.id, message.tool, message.input);
        calls.add(call);
        void call.finally(() => calls.delete(call));
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      pending += chunk;
      let at: number;
      while ((at = pending.indexOf('\n')) !== -1) {
        onLine(pending.slice(0, at));
        pending = pending.slice(at + 1);
      }
      if (pending.length > limits.outputBytes * 8 + limits.printBytes * 4) overflow = true;
      if (overflow) kill();
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 8_192) stderr += chunk;
    });
    child.stdin.on('error', () => undefined);

    const backstop = setTimeout(kill, limits.timeMs + 2_000);
    const sampling = setInterval(sample, limits.pollMs);
    writeStart(child.stdin, { nonce, source: run.source, secrets: run.secrets, limits, ...(run.nodeThreads === false ? { nodeThreads: false } : {}), inputs: run.inputs }, run.sharedInputs);

    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.on('close', (code, signal) => resolve({ code, signal }));
      child.on('error', () => resolve({ code: null, signal: null }));
    });
    clearTimeout(backstop);
    clearInterval(sampling);
    outside.abort();
    await Promise.allSettled([...calls]);
    running.delete(kill);
    const wallMs = performance.now() - started;

    const report = end as EndReport | null;
    const reported = typeof report?.cpuMs === 'number' ? Math.max(report.cpuMs, lastCpu) : lastCpu;
    const cpuMs = Math.max(reported, hostCpu ?? 0);
    const unmeasured = report === null && hostCpu === null;
    const meteredMs = unmeasured ? maxMetered(limits) : Math.min(meter(cpuMs, wallMs), maxMetered(limits));
    const printed = (report?.printed ?? []).map((line) => mask(String(line)));
    if (refusedMore > 0) refused.push({ request: `${refusedMore} more requests`, reason: `refused too; a run lists its first ${REFUSED_LISTED} refusals` });
    const result = (fields: Pick<CodeRunResult, 'ok' | 'outputs' | 'error' | 'limit'>): CodeRunResult => ({ ...fields, printed, refused, cpuMs, wallMs, meteredMs });

    if (report === null) {
      const memory = /out of memory|allocation failed|heap limit/i.test(stderr) || exit.signal === 'SIGABRT' || exit.signal === 'SIGTRAP';
      if (memory) return result({ ok: false, outputs: null, error: LIMIT_TEXT.memory(limits), limit: 'memory' });
      if (overflow) return result({ ok: false, outputs: null, error: 'The code wrote too much to standard output; print with console.log instead.', limit: 'output' });
      if (wallMs >= limits.timeMs) return result({ ok: false, outputs: null, error: LIMIT_TEXT.time(limits), limit: 'time' });
      return result({ ok: false, outputs: null, error: 'The code runtime stopped before the code finished.', limit: null });
    }
    if (report.limit) return result({ ok: false, outputs: null, error: LIMIT_TEXT[report.limit](limits, report.size), limit: report.limit });
    if (!report.ok) return result({ ok: false, outputs: null, error: mask(String(report.error ?? 'The code failed.')).slice(0, limits.errorBytes), limit: null });
    let outputs: Record<string, unknown>;
    try {
      outputs = JSON.parse(mask(report.json ?? '{}')) as Record<string, unknown>;
    } catch {
      return result({ ok: false, outputs: null, error: 'The code returned outputs that are not JSON.', limit: null });
    }
    return result({ ok: true, outputs, error: null, limit: null });
  }

  return {
    maxMeteredMs: (limits) => maxMetered({ ...base, ...limits }),
    async run(run) {
      if (closed) throw new Error('the code runtime is closed');
      if (!isHeldHosts(run.reach)) throw new Error('a code run reaches only hosts holdCodeReach held');
      const limits: CodeLimits = { ...base, ...run.limits };
      let tenant = tenants.get(run.tenant);
      if (!tenant) {
        tenant = places(options.perTenant ?? 4);
        tenants.set(run.tenant, tenant);
      }
      const releaseTenant = await tenant.take();
      const releaseTotal = await total.take();
      try {
        return await runOnce(run, limits);
      } finally {
        releaseTotal();
        releaseTenant();
      }
    },
    close() {
      closed = true;
      for (const kill of running) kill();
      return Promise.resolve();
    },
  };
}
