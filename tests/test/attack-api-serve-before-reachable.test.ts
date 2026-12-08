// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request, type Server } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ClientFetch } from '../src/client.ts';
import { boot, restDriver, type Harness } from '../src/index.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MINUTE = 60_000;
const REACHED = '"message":"outside reachable"';
const GAVE_UP = '"message":"outside not reachable, starting anyway"';
const settledIn = (output: string): boolean => output.includes(REACHED) || output.includes(GAVE_UP);

interface OutsideCheck {
  readonly ready: Promise<void>;
  settled(): boolean;
}
interface Network {
  lookup(host: string): Promise<string[]>;
  send(address: string, request: Request): Promise<Response>;
}
interface Outside {
  checkOutside(options?: { host?: string; port?: number; opens?: () => Promise<boolean>; pauseMs?: number; giveUpMs?: number; log?: (message: string, fields: Record<string, unknown>) => void }): OutsideCheck;
  throughNat(host: string): boolean;
  gated<C, A>(send: (call: C) => Promise<A>, hostOf: (call: C) => string, check: OutsideCheck, signalOf?: (call: C) => AbortSignal | null | undefined): (call: C) => Promise<A>;
  gatedFetch(send: typeof fetch, check: OutsideCheck): typeof fetch;
  gatedNetwork(network: Network, check: OutsideCheck): Network;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function door(outside: Outside) {
  let open = false;
  let attempts = 0;
  const logged: { message: string; fields: Record<string, unknown> }[] = [];
  const check = outside.checkOutside({
    opens: () => {
      attempts++;
      return Promise.resolve(open);
    },
    pauseMs: 10,
    giveUpMs: 10 * MINUTE,
    log: (message, fields) => logged.push({ message, fields }),
  });
  return {
    check,
    logged,
    attempts: () => attempts,
    async open() {
      open = true;
      await check.ready;
    },
  };
}

function recorder() {
  const sent: string[] = [];
  const send = ((input: Parameters<typeof fetch>[0]) => {
    sent.push(input instanceof Request ? input.url : String(input));
    return Promise.resolve(new Response('sent'));
  }) as typeof fetch;
  return { sent, send };
}

describe('outside.ts: the check and its gates', () => {
  let outside: Outside;
  beforeAll(async () => {
    outside = (await import(join(ROOT, 'apps/api/src/outside.ts'))) as Outside;
  });

  it('the check settles once, on the first attempt that opens, and logs outside reachable with its time and tries; it never tries again', async () => {
    let attempts = 0;
    const answers = [false, false, true];
    const logged: { message: string; fields: Record<string, unknown> }[] = [];
    const check = outside.checkOutside({ opens: () => Promise.resolve(answers[attempts++] ?? true), pauseMs: 20, giveUpMs: MINUTE, log: (message, fields) => logged.push({ message, fields }) });
    expect(check.settled()).toBe(false);
    await check.ready;
    expect(check.settled()).toBe(true);
    await pause(150);
    expect(attempts).toBe(3);
    expect(logged.map((l) => l.message)).toEqual(['outside reachable']);
    expect(logged[0]?.fields).toMatchObject({ tries: 3 });
    expect(typeof logged[0]?.fields['ms']).toBe('number');
  });

  it('an attempt that throws counts as not open; a check never opening gives up at its limit, logs it, and settles without rejecting', async () => {
    const logged: { message: string; fields: Record<string, unknown> }[] = [];
    const started = Date.now();
    const check = outside.checkOutside({ opens: () => Promise.reject(new Error('ECONNREFUSED')), pauseMs: 20, giveUpMs: 300, log: (message, fields) => logged.push({ message, fields }) });
    await expect(check.ready).resolves.toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(check.settled()).toBe(true);
    expect(logged.map((l) => l.message)).toEqual(['outside not reachable, starting anyway']);
    expect(Number(logged[0]?.fields['ms'])).toBeGreaterThanOrEqual(300);
  });

  it("global fetch: a call to the internet waits until the check settles, then goes; the cell's own addresses go at once; after it settles nothing waits", async () => {
    const d = door(outside);
    const { sent, send } = recorder();
    const fetch = outside.gatedFetch(send, d.check);
    const inside = [
      'http://10.20.0.5:7700/indexes',
      'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',
      'http://metadata.google.internal/computeMetadata/v1/project/project-id',
      'https://sqladmin.googleapis.com/v1/projects',
      'https://mados-zitadel-123.us-central1.run.app/oauth/v2/keys',
      'http://localhost:9801/startup',
      'http://127.0.0.1:5432/',
      'http://meili:7700/health',
      'http://[::1]:8080/',
      'http://[fd20::5]/',
    ];
    const outsideCalls = ['https://email.mail-provider.example/v2/email/outbound-emails', 'https://1.1.1.1/', 'https://[2606:4700::6810:84e5]/'];
    const waiting = outsideCalls.map((url) => fetch(url));
    for (const url of inside) await expect(fetch(url)).resolves.toBeInstanceOf(Response);
    expect(sent).toEqual(inside);
    await pause(150);
    expect(sent).toEqual(inside);
    await d.open();
    await Promise.all(waiting);
    expect(sent.slice(inside.length).sort()).toEqual([...outsideCalls].sort());
    const after = Date.now();
    await fetch('https://api.provider.example/after');
    expect(Date.now() - after).toBeLessThan(50);
    expect(sent.at(-1)).toBe('https://api.provider.example/after');
  });

  it("a caller's signal ends the wait: a deadline that passes rejects with its TimeoutError and nothing is sent, before or after the check settles; a signal already aborted rejects at once, a Request's own signal counts", async () => {
    const d = door(outside);
    const { sent, send } = recorder();
    const fetch = outside.gatedFetch(send, d.check);
    const started = Date.now();
    const timedOut = await fetch('https://api.provider.example/short', { signal: AbortSignal.timeout(200) }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(timedOut).toBeInstanceOf(Error);
    expect((timedOut as Error).name).toBe('TimeoutError');
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(Date.now() - started).toBeLessThan(5_000);
    const aborted = new AbortController();
    aborted.abort(new Error('the caller went away'));
    await expect(fetch('https://api.provider.example/aborted', { signal: aborted.signal })).rejects.toThrow('the caller went away');
    const own = new AbortController();
    const fromRequest = fetch(new Request('https://api.provider.example/request', { signal: own.signal }));
    own.abort(new Error('the Request was aborted'));
    await expect(fromRequest).rejects.toThrow('the Request was aborted');
    await d.open();
    await pause(50);
    expect(sent).toEqual([]);
  });

  it("the AWS and Twilio transports (gated) wait for a public host and go at once for a private one; the code steps' network (gatedNetwork) holds its sends, not its lookups", async () => {
    const d = door(outside);
    const calls: string[] = [];
    const transport = outside.gated(
      (call: { host: string }) => {
        calls.push(call.host);
        return Promise.resolve('ok');
      },
      (call) => call.host,
      d.check,
    );
    const ses = transport({ host: 'email.mail-provider.example' });
    await transport({ host: '10.0.0.9' });
    expect(calls).toEqual(['10.0.0.9']);
    const lookups: string[] = [];
    const sends: string[] = [];
    const network = outside.gatedNetwork(
      {
        lookup: (host) => {
          lookups.push(host);
          return Promise.resolve(['93.184.215.14']);
        },
        send: (address) => {
          sends.push(address);
          return Promise.resolve(new Response('sent'));
        },
      },
      d.check,
    );
    await expect(network.lookup('hooks.customer.example')).resolves.toEqual(['93.184.215.14']);
    const step = network.send('93.184.215.14', new Request('https://hooks.customer.example/'));
    const deadline = network.send('93.184.215.15', new Request('https://hooks.customer.example/late', { signal: AbortSignal.timeout(100) }));
    await expect(deadline).rejects.toMatchObject({ name: 'TimeoutError' });
    await pause(100);
    expect(lookups).toEqual(['hooks.customer.example']);
    expect(sends).toEqual([]);
    expect(calls).toEqual(['10.0.0.9']);
    await d.open();
    await Promise.all([ses, step]);
    expect(calls).toEqual(['10.0.0.9', 'email.mail-provider.example']);
    expect(sends).toEqual(['93.184.215.14']);
  });

  it('which hosts leave through the NAT: names and public addresses do, with or without a port; private, link-local, loopback, single-label, *.internal, *.googleapis.com and *.run.app do not', () => {
    const through = ['api.payments.example', 'api.payments.example:443', 'API.Payments.example.', '1.1.1.1', '1.1.1.1:443', '[2606:4700::6810:84e5]', '[2606:4700::6810:84e5]:443', 'evilgoogleapis.com', 'run.app.example'];
    const notThrough = ['10.0.0.5', '172.16.3.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '127.0.0.1', 'localhost', 'app.localhost', 'meili', 'metadata.google.internal', 'sqladmin.googleapis.com', 'x-123.us-central1.run.app', '[::1]', '[::1]:80', '[fd00::1]'];
    expect(Object.fromEntries(through.map((h) => [h, outside.throughNat(h)]))).toEqual(Object.fromEntries(through.map((h) => [h, true])));
    expect(Object.fromEntries(notThrough.map((h) => [h, outside.throughNat(h)]))).toEqual(Object.fromEntries(notThrough.map((h) => [h, false])));
  });

  it('waits for startup readiness on 6to4 and well-known NAT64 literals', async () => {
    const translated = ['2002:c000:027b::1', '64:ff9b::c000:027b'];
    expect(translated.map(host => outside.throughNat(host))).toEqual([true, true]);
    expect(translated.map(host => outside.throughNat('[' + host + ']:443'))).toEqual([true, true]);
    const paused = door(outside);
    const sent: string[] = [];
    const send = outside.gated((host: string) => {
      sent.push(host);
      return Promise.resolve(host);
    }, host => host, paused.check);
    const pending = translated.map(host => send(host));
    try {
      expect(await send('localhost')).toBe('localhost');
      expect(sent).toEqual(['localhost']);
    } finally {
      await paused.open();
    }
    expect(await Promise.all(pending)).toEqual(translated);
    expect(sent).toEqual(['localhost', ...translated]);
  });

  it('regression: a code step sent to a public IPv6 address ending in a group of digits (2606:4700:4700::1111) is held until the check settles, then sent', async () => {
    const d = door(outside);
    const sends: string[] = [];
    const network = outside.gatedNetwork(
      {
        lookup: () => Promise.resolve(['2606:4700:4700::1111']),
        send: (address) => {
          sends.push(address);
          return Promise.resolve(new Response('sent'));
        },
      },
      d.check,
    );
    const step = network.send('2606:4700:4700::1111', new Request('https://hooks.customer.example/'));
    await pause(100);
    const heldBeforeSettling = sends.length === 0;
    await d.open();
    await step;
    expect(outside.throughNat('2606:4700:4700::1111')).toBe(true);
    expect(heldBeforeSettling).toBe(true);
    expect(sends).toEqual(['2606:4700:4700::1111']);
  });

  it('each way a host is written, at each gate: [v6]:port, a bare IPv6 address ending in digits, a public v4:port and name:port wait; a private, link-local, loopback or mapped private IPv6 address, bare or [v6]:port, and a private v4:port, single-label, *.internal, *.googleapis.com or *.run.app name:port go at once', async () => {
    const d = door(outside);
    const sent = new Set<string>();
    const transport = outside.gated(
      (call: { host: string }) => {
        sent.add(`transport ${call.host}`);
        return Promise.resolve('ok');
      },
      (call) => call.host,
      d.check,
    );
    const network = outside.gatedNetwork(
      {
        lookup: () => Promise.resolve([]),
        send: (address) => {
          sent.add(`network ${address}`);
          return Promise.resolve(new Response('sent'));
        },
      },
      d.check,
    );
    const fetch = outside.gatedFetch((input: Parameters<typeof globalThis.fetch>[0]) => {
      sent.add(`fetch ${input instanceof Request ? input.url : String(input)}`);
      return Promise.resolve(new Response('sent'));
    }, d.check);
    const calls: { label: string; waits: boolean; go: () => Promise<unknown> }[] = [];
    const hosts: [string, boolean][] = [
      ['[2606:4700:4700::1111]:8443', true],
      ['[2001:4860:4860::8888]:443', true],
      ['2606:4700:4700::1111', true],
      ['2001:4860:4860::8888', true],
      ['1.1.1.1:443', true],
      ['8.8.8.8:8443', true],
      ['api.payments.example:443', true],
      ['API.Payments.Example.:8443', true],
      ['[::1]:8080', false],
      ['[fd12:3456:789a::1]:7700', false],
      ['[fe80::1]:80', false],
      ['::1', false],
      ['fd12:3456:789a::1', false],
      ['10.0.0.5:5432', false],
      ['127.0.0.1:9801', false],
      ['localhost:9801', false],
      ['meili:7700', false],
      ['metadata.google.internal:80', false],
      ['sqladmin.googleapis.com:443', false],
      ['x-123.us-central1.run.app:443', false],
    ];
    for (const [host, waits] of hosts) calls.push({ label: `transport ${host}`, waits, go: () => transport({ host }) });
    const addresses: [string, boolean][] = [
      ['2606:4700:4700::1111', true],
      ['2001:4860:4860::8888', true],
      ['2606:4700::6810:443', true],
      ['::ffff:1.1.1.1', true],
      ['1.1.1.1', true],
      ['::1', false],
      ['fd12:3456:789a::1', false],
      ['fe80::1', false],
      ['::ffff:10.0.0.1', false],
      ['::ffff:127.0.0.1', false],
      ['10.0.0.5', false],
    ];
    for (const [address, waits] of addresses) calls.push({ label: `network ${address}`, waits, go: () => network.send(address, new Request('https://hooks.customer.example/')) });
    const urls: [string, boolean][] = [
      ['https://[2606:4700:4700::1111]:8443/v1/charges', true],
      ['https://[2001:4860:4860::8888]/', true],
      ['https://1.1.1.1:8443/', true],
      ['https://api.payments.example:8443/v1/charges', true],
      ['http://[::1]:8080/', false],
      ['http://[fd12:3456:789a::1]:7700/indexes', false],
      ['http://[fe80::1]:80/', false],
      ['http://[::ffff:10.0.0.1]:9000/', false],
      ['http://10.0.0.5:7700/health', false],
      ['http://localhost:9801/startup', false],
      ['http://meili:7700/health', false],
    ];
    for (const [url, waits] of urls) calls.push({ label: `fetch ${url}`, waits, go: () => fetch(url) });

    const pending = calls.map((c) => c.go());
    await pause(150);
    const seen = (held: boolean) => (held ? 'held until the check settles' : 'sent at once');
    expect(Object.fromEntries(calls.map((c) => [c.label, seen(!sent.has(c.label))]))).toEqual(Object.fromEntries(calls.map((c) => [c.label, seen(c.waits)])));
    await d.open();
    await Promise.all(pending);
    expect(calls.filter((c) => !sent.has(c.label)).map((c) => c.label)).toEqual([]);
  });
});

const MARKER = 'mados-web-app-before-reachable-5d1c';
const NEUTRAL_DOMAIN = 'brand-host.net';
const HOOK_BASE = 'https://hooks.mados.test';
const FILE_ORIGIN = 'https://files.mados.localhost';
const PROVIDER_HOST = 'provider.outside.example';

const PRELOAD = `
import dns from 'node:dns';
import { createServer } from 'node:http';
import { isMainThread } from 'node:worker_threads';

const realLookup = dns.lookup;
const local = (name) => !name.includes('.') || name === 'localhost' || name.endsWith('.localhost') || /^[0-9.]+$/.test(name) || name.includes(':');
dns.lookup = function (host, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  if (typeof options === 'number') options = { family: options };
  const name = String(host).toLowerCase();
  if (local(name)) return realLookup.call(dns, host, options, callback);
  if (options && options.all) return process.nextTick(callback, null, [{ address: '127.0.0.1', family: 4 }]);
  return process.nextTick(callback, null, '127.0.0.1', 4);
};

const port = process.env.OUTSIDE_TEST_CALLS_PORT;
if (isMainThread && port) {
  delete process.env.OUTSIDE_TEST_CALLS_PORT;
  delete process.env.NODE_OPTIONS;
  createServer(async (req, res) => {
    const asked = new URL(req.url ?? '/', 'http://calls');
    const url = asked.searchParams.get('url') ?? '';
    const timeoutMs = asked.searchParams.get('timeoutMs');
    const startedAt = Date.now();
    let answer;
    try {
      const got = await globalThis.fetch(url, timeoutMs ? { signal: AbortSignal.timeout(Number(timeoutMs)) } : {});
      answer = { ok: true, status: got.status, body: await got.text(), startedAt, endedAt: Date.now() };
    } catch (error) {
      answer = { ok: false, name: error && error.name, message: String(error && error.message), startedAt, endedAt: Date.now() };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer));
  }).listen(Number(port), '127.0.0.1');
}
`;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function send(port: number, url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, method: init.method ?? 'GET', path: `${target.pathname}${target.search}`, headers: { ...init.headers, host: target.host, ...(init.body === undefined ? {} : { 'content-length': String(Buffer.byteLength(init.body)) }) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const headers = new Headers();
          for (const [key, value] of Object.entries(res.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
          resolve(new Response(res.statusCode === 204 || res.statusCode === 304 ? null : Buffer.concat(chunks), { status: res.statusCode ?? 0, headers }));
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(150_000, () => req.destroy(new Error(`${init.method ?? 'GET'} ${url} timed out`)));
    req.end(init.body);
  });
}

interface Child {
  child: ChildProcess;
  port: number;
  output: () => string;
  settledAt: () => number | null;
  stop: () => Promise<void>;
}

function startChild(h: Harness, role: 'api' | 'worker', env: Record<string, string>, port: number): Child {
  let output = '';
  let settledAt: number | null = null;
  const child = spawn(process.execPath, [join(ROOT, 'apps/api/src/main.ts'), role], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      MADOS_ENVIRONMENT: 'local',
      DATABASE_APP_URL: h.database.app,
      DATABASE_MIGRATOR_URL: h.database.migrator,
      MADOS_NEUTRAL_DOMAIN: NEUTRAL_DOMAIN,
      MADOS_HOOK_BASE: HOOK_BASE,
      MADOS_FILE_ORIGIN: FILE_ORIGIN,
      MADOS_FIRST_RUN_AGENCY: '',
      MADOS_FIRST_OPERATOR_EMAIL: '',
      MADOS_RELAY_URL: '',
      MADOS_RELAY_KEY: '',
      K_SERVICE: `mados-test-${role}`,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const take = (chunk: Buffer) => {
    output += chunk.toString('utf8');
    if (settledAt === null && settledIn(output)) settledAt = Date.now();
  };
  child.stdout?.on('data', take);
  child.stderr?.on('data', take);
  const stop = () =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
    });
  return { child, port, output: () => output, settledAt: () => settledAt, stop };
}

async function until(what: string, ms: number, test: () => boolean | Promise<boolean>, said: () => string): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await test()) return;
    if (Date.now() > end) throw new Error(`${what}, not within ${Math.round(ms / 1000)} s; the child said: ${said().slice(-3000)}`);
    await pause(250);
  }
}

interface CallAnswer {
  ok: boolean;
  status?: number;
  body?: string;
  name?: string;
  message?: string;
  startedAt: number;
  endedAt: number;
}

describe('the server on a new Cloud Run instance whose NAT carries nothing yet', () => {
  let h: Harness;
  let api: Child;
  let worker: Child;
  let provider: Server;
  let providerPort = 0;
  let callsPort = 0;
  let brandHost = '';
  const folders: string[] = [];
  const arrived: { path: string; at: number }[] = [];
  const healthAnswers: number[] = [];
  const arrivedLater: string[] = [];
  let firstHealthy: { at: number; settledBefore: boolean; output: string } | null = null;

  const call = async (url: string, timeoutMs?: number): Promise<CallAnswer> => {
    const response = await send(callsPort, `http://127.0.0.1:${callsPort}/?url=${encodeURIComponent(url)}${timeoutMs === undefined ? '' : `&timeoutMs=${timeoutMs}`}`);
    return (await response.json()) as CallAnswer;
  };
  const providerUrl = (path: string) => `http://${PROVIDER_HOST}:${providerPort}${path}`;
  const sentToProvider = (path: string) => arrived.find((a) => a.path === path) ?? null;

  beforeAll(async () => {
    h = await boot();
    brandHost = h.world.brand('Harbor Digital').host;
    provider = createHttpServer((req, res) => {
      arrived.push({ path: req.url ?? '', at: Date.now() });
      res.writeHead(200, { 'content-type': 'text/plain' }).end('sent');
    });
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    const address = provider.address();
    providerPort = typeof address === 'object' && address !== null ? address.port : 0;

    const preloadDir = mkdtempSync(join(tmpdir(), 'mados-nat-preload-'));
    const webRoot = mkdtempSync(join(tmpdir(), 'mados-nat-web-'));
    folders.push(preloadDir, webRoot);
    const preload = join(preloadDir, 'nat.mjs');
    writeFileSync(preload, PRELOAD);
    mkdirSync(join(webRoot, 'assets'));
    writeFileSync(join(webRoot, 'index.html'), `<!doctype html><html><head><title>${MARKER}</title></head><body><div id="root">${MARKER}</div></body></html>`);
    writeFileSync(join(webRoot, 'assets', 'app.js'), `console.log('${MARKER}');`);

    callsPort = await freePort();
    const nodeOptions = `${process.env['NODE_OPTIONS'] ?? ''} --import=${pathToFileURL(preload).href}`.trim();
    api = startChild(h, 'api', { NODE_OPTIONS: nodeOptions, OUTSIDE_TEST_CALLS_PORT: String(callsPort), MADOS_WEB_ROOT: webRoot }, await freePort());
    worker = startChild(h, 'worker', { NODE_OPTIONS: nodeOptions }, 0);
    await until(
      'the API answered /health with 200',
      4 * MINUTE,
      async () => {
        if (api.child.exitCode !== null) throw new Error(`the API exited with ${api.child.exitCode}: ${api.output().slice(-3000)}`);
        const settledBefore = settledIn(api.output());
        const status = await send(api.port, `http://127.0.0.1:${api.port}/health`, { headers: { accept: 'application/json' } }).then(
          (r) => r.status,
          () => 0,
        );
        if (status !== 200) return false;
        healthAnswers.push(status);
        firstHealthy = { at: Date.now(), settledBefore, output: api.output() };
        return true;
      },
      () => api.output(),
    );
  }, 10 * MINUTE);

  afterAll(async () => {
    await Promise.all([api?.stop(), worker?.stop()]);
    await new Promise<void>((resolve) => (provider ? provider.close(() => resolve()) : resolve()));
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
    await h?.close();
  }, 2 * MINUTE);

  it("serves at once: /health says ready, and the web app's files, its page and a visitor's read on the Brand's host answer, all before the check that the internet can be reached settles", async () => {
    const first = firstHealthy;
    expect(first, 'the API answered /health').not.toBeNull();
    expect(first?.settledBefore, `the API answered /health only after the check settled; it said: ${first?.output.slice(-2000)}`).toBe(false);
    expect(first?.output).toContain('"message":"composed"');
    expect(first?.output).toContain('"message":"listening"');

    const health = await send(api.port, `http://127.0.0.1:${api.port}/health`, { headers: { accept: 'application/json' } });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, service: 'api', database: 'ok' });
    const asset = await send(api.port, `https://${brandHost}/assets/app.js`, { headers: { accept: '*/*' } });
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain(MARKER);
    const page = await send(api.port, `https://${brandHost}/contacts`, { headers: { accept: 'text/html,application/xhtml+xml' } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(MARKER);
    const fetchChild: ClientFetch = (url, init) => send(api.port, url, init);
    const theme = await restDriver({ registry: h.registry, client: h.client, fetch: fetchChild, host: brandHost, subAccountId: null, token: () => Promise.resolve(null) }).call('brands.theme.get', {});
    expect(theme.ok ? 'ok' : `${theme.error.code}: ${theme.error.message}`).toBe('ok');
    expect(theme.ok && (theme.data as { name?: string }).name).toBe('Harbor Digital');
    expect(settledIn(api.output()), `the check settled before these answered; time since the first 200: ${Date.now() - (first?.at ?? 0)} ms`).toBe(false);
  }, 2 * MINUTE);

  it("known risk, pinned as it behaves: a call out whose own deadline (2 s) ends before the check settles fails with TimeoutError at that deadline and is never sent, while /health says ready", async () => {
    expect(settledIn(api.output()), 'the check had not settled when the call was made').toBe(false);
    const path = `/short-deadline-${randomBytes(4).toString('hex')}`;
    const answer = await call(providerUrl(path), 2_000);
    expect(settledIn(api.output()), 'the check had not settled when the call ended').toBe(false);
    expect({ ok: answer.ok, name: answer.name }).toEqual({ ok: false, name: 'TimeoutError' });
    expect(answer.endedAt - answer.startedAt).toBeGreaterThanOrEqual(1_900);
    expect(answer.endedAt - answer.startedAt).toBeLessThan(15_000);
    const health = await send(api.port, `http://127.0.0.1:${api.port}/health`, { headers: { accept: 'application/json' } });
    expect(health.status).toBe(200);
    await pause(500);
    expect(sentToProvider(path)).toBeNull();
    arrivedLater.push(path);
  }, 2 * MINUTE);

  it('a call out with no deadline of its own, taken while /health says ready, is held, not refused, until the check settles, and then sent; a call to a private address goes at once; once settled, a call goes at once', async () => {
    expect(settledIn(api.output()), 'the check had not settled when the calls were made').toBe(false);
    const held = `/no-deadline-${randomBytes(4).toString('hex')}`;
    const heldCall = call(providerUrl(held));
    const privatePath = `/private-${randomBytes(4).toString('hex')}`;
    const inside = await call(`http://127.0.0.1:${providerPort}${privatePath}`);
    expect({ ok: inside.ok, status: inside.status, body: inside.body }).toEqual({ ok: true, status: 200, body: 'sent' });
    expect(inside.endedAt - inside.startedAt).toBeLessThan(5_000);
    await pause(2_000);
    expect(settledIn(api.output()), 'the check had not settled while the call was held').toBe(false);
    expect(sentToProvider(held), 'the call was sent before the check settled').toBeNull();

    const answer = await heldCall;
    const settledAt = api.settledAt();
    expect(settledAt, `the check settled; the API said: ${api.output().slice(-2000)}`).not.toBeNull();
    expect(api.output()).toContain(GAVE_UP);
    expect({ ok: answer.ok, status: answer.status, body: answer.body, name: answer.name }).toEqual({ ok: true, status: 200, body: 'sent', name: undefined });
    const got = sentToProvider(held);
    expect(got).not.toBeNull();
    expect(got?.at ?? 0).toBeGreaterThanOrEqual((settledAt ?? Infinity) - 1_000);
    expect(answer.endedAt - answer.startedAt).toBeGreaterThan(5_000);

    const after = `/after-${randomBytes(4).toString('hex')}`;
    const late = await call(providerUrl(after));
    expect({ ok: late.ok, status: late.status }).toEqual({ ok: true, status: 200 });
    expect(late.endedAt - late.startedAt).toBeLessThan(5_000);
    for (const path of arrivedLater) expect(sentToProvider(path), `${path} was never to be sent`).toBeNull();
  }, 4 * MINUTE);

  it('the worker composes nothing, and answers no health check, until the check settles', async () => {
    await until('the worker logged the check settling', 4 * MINUTE, () => worker.settledAt() !== null || worker.child.exitCode !== null, () => worker.output());
    await until('the worker logged that it listens', 3 * MINUTE, () => worker.output().includes('"message":"listening"') || worker.child.exitCode !== null, () => worker.output());
    const output = worker.output();
    const settled = Math.max(output.indexOf(GAVE_UP), output.indexOf(REACHED));
    expect(settled, output.slice(-2000)).toBeGreaterThanOrEqual(0);
    expect(output.indexOf('"message":"composed"'), output.slice(-2000)).toBeGreaterThan(settled);
    expect(output.indexOf('"message":"listening"'), output.slice(-2000)).toBeGreaterThan(settled);
  }, 8 * MINUTE);
});
