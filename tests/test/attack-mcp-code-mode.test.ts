// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import {
  CODE,
  LEAN,
  OWNER,
  call,
  connect,
  contact,
  contactsWith,
  entriesOf,
  execute,
  js,
  listed,
  marker,
  resultOf,
  rpc,
  said,
  search,
  type Assistant,
} from './attack-mcp-code-mode.ts';
import { bootRecords, ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const sub = (name: string): string => h.world.subAccount(name).id;
const userId = (name: string): string => h.world.user(name).id;

async function mayCall(who: Assistant, subAccount?: string): Promise<Set<string>> {
  const names = h.registry.tools.map((tool) => tool.name);
  const may = new Set<string>();
  for (let at = 0; at < names.length; at += 200) {
    const asked = await call(h, who, 'session_get', { tools: names.slice(at, at + 200), ...(subAccount === undefined ? {} : { sub_account: subAccount }) }, LEAN);
    expect(asked.ok, `session_get: ${said(asked)}`).toBe(true);
    for (const name of (asked.data['may'] ?? []) as string[]) may.add(name);
  }
  return may;
}

async function catalogue(who: Assistant, more: Record<string, unknown> = {}): Promise<string[]> {
  const count = resultOf<number>(await search(h, who, 'async (catalogue) => catalogue.length', more), 'search counting the catalogue');
  const names: string[] = [];
  for (let at = 0; at < count; at += 400) {
    const page = await search(h, who, `async (catalogue) => catalogue.slice(${at}, ${at + 400}).map((t) => t.name)`, more);
    expect(page.data['truncated'], 'a page of names cut').toBeUndefined();
    names.push(...resultOf<string[]>(page, `search listing names from ${at}`));
  }
  return names;
}

async function tried(who: Assistant, names: readonly string[], more: Record<string, unknown> = {}): Promise<Record<string, string>> {
  const calls = names.map((name) => [name, h.registry.get(name)?.examples?.[0] ?? {}] as const);
  const code = `async () => {
    const out = {};
    for (const [name, input] of ${js(calls)}) {
      try { await madOS.call(name, input); out[name] = 'ok'; } catch (e) { out[name] = e.code || String(e.message); }
    }
    return out;
  }`;
  return resultOf<Record<string, string>>(await execute(h, who, code, more), 'calling each tool once');
}

const sample = (names: readonly string[], most: number): string[] => {
  const step = Math.max(1, Math.floor(names.length / most));
  return names.filter((_, i) => i % step === 0).slice(0, most);
};

describe('the address: Code Mode at /mcp, the lean list at ?tools=lean', () => {
  it('tools/list answers search and execute at /mcp (and ?tools=code, and an unknown value), and the core tools with actions_search, actions_run_read and actions_run_write at ?tools=lean; initialize gives each its own instructions', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    for (const path of [CODE, '/mcp?tools=code', '/mcp?tools=everything']) expect((await listed(h, owner, path)).sort(), path).toEqual(['execute', 'search']);
    const lean = await listed(h, owner, LEAN);
    expect(lean, 'the lean list').toEqual(expect.arrayContaining(['actions_search', 'actions_run_read', 'actions_run_write', 'contacts_list', 'contacts_create', 'session_get']));
    expect(lean, 'the lean list').not.toContain('search');
    expect(lean, 'the lean list').not.toContain('execute');
    const instructions = async (path: string): Promise<string> => {
      const result = (await rpc(h, owner, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } }, path)).body['result'] as Record<string, unknown> | undefined;
      const words = result?.['instructions'];
      return typeof words === 'string' ? words : '';
    };
    const code = await instructions(CODE);
    const leanWords = await instructions(LEAN);
    expect(code, 'Code Mode instructions').toMatch(/\bsearch\b/);
    expect(code, 'Code Mode instructions').toMatch(/\bexecute\b/);
    expect(code.length).toBeLessThanOrEqual(1000);
    expect(leanWords, 'lean instructions').toMatch(/actions_search/);
    expect(leanWords).not.toBe(code);
  });

  it("tools/call takes both surfaces' names at both addresses: a core tool and actions_run_read at /mcp, execute and search at ?tools=lean", async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const fragment = marker('both');
    await contact(h, 'Acme', `${fragment}@example.com`);
    const filter = { field: 'email', op: 'contains', value: fragment };
    const core = await call(h, owner, 'contacts_list', { filter }, CODE);
    expect(core.ok, said(core)).toBe(true);
    expect((core.data['contacts'] as unknown[]).length).toBe(1);
    const run = await call(h, owner, 'actions_run_read', { action: 'contacts_list', input: { filter } }, CODE);
    expect(run.ok, said(run)).toBe(true);
    const scripted = await call(h, owner, 'execute', { code: `async () => (await madOS.contacts.list({ filter: ${js(filter)} })).contacts.length` }, LEAN);
    expect(resultOf(scripted, 'execute at ?tools=lean')).toBe(1);
    const searched = await call(h, owner, 'search', { code: 'async (c) => c.some((t) => t.name === "contacts.list")' }, LEAN);
    expect(resultOf(searched, 'search at ?tools=lean')).toBe(true);
  });
});

describe('search lists what the caller may call', () => {
  it("search lists exactly the tools session.get says each Grant may call (Sam's full Grant over Acme, a read-and-draft Grant), and only contacts.list and contacts.get to a Grant of those two; a sample of what it leaves out is refused at execute, changing nothing", async () => {
    const grants: [string, Assistant, Set<string> | null][] = [
      ["Sam's full Grant over Acme", await connect(h, 'Sam', { subAccountIds: [sub('Acme')], access: 'full' }, 'Acme'), null],
      ["Sam's read-and-draft Grant over Acme", await connect(h, 'Sam', { subAccountIds: [sub('Acme')] }, 'Acme'), null],
      ["the Owner's Grant of contacts.list and contacts.get", await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full', tools: ['contacts.list', 'contacts.get'] }), new Set(['contacts.get', 'contacts.list'])],
    ];
    const before = await contactsWith(h, '@');
    for (const [what, who, named] of grants) {
      const may = named ?? (await mayCall(who));
      const names = await catalogue(who);
      expect(new Set(names).size, `${what}: each tool once`).toBe(names.length);
      expect([...names].sort(), `${what}: search lists what session.get says it may call`).toEqual([...may].sort());
      expect(names, what).not.toContain('accounts.create');
      const left = h.registry.tools.filter((tool) => !may.has(tool.name) && tool.listsPlaces !== true && !tool.name.startsWith('notes.')).map((tool) => tool.name);
      const outcomes = await tried(who, sample(left, 25), { operation_id: randomUUID() });
      const done = Object.entries(outcomes).filter(([, outcome]) => outcome === 'ok');
      expect(done, `${what}: a tool search leaves out answers ok at execute`).toEqual([]);
    }
    expect(await contactsWith(h, '@'), 'no Contact made or removed').toBe(before);
  });

  it('search on a Grant over Acme and Birch named by no Sub-account lists by kind as the lean surface does (the known gap): never a tool hidden from assistants, everything it may call in either; with sub_account it lists what may be called there; every write it over-lists is refused at execute in both, changing nothing', async () => {
    const two = await connect(h, OWNER, { subAccountIds: [sub('Acme'), sub('Birch')] });
    const named = await catalogue(two);
    const inAcme = await mayCall(two, 'Acme');
    const inBirch = await mayCall(two, 'Birch');
    const atAccount = await mayCall(two);
    expect([...(await catalogue(two, { sub_account: 'Acme' }))].sort(), 'search naming Acme').toEqual([...inAcme].sort());
    expect([...(await catalogue(two, { sub_account: sub('Birch') }))].sort(), 'search naming Birch by id').toEqual([...inBirch].sort());
    const hidden = h.registry.tools.filter((tool) => tool.principals.every((kind) => kind === 'operator' || kind === 'system')).map((tool) => tool.name);
    expect(named.filter((name) => hidden.includes(name)), 'tools hidden from assistants').toEqual([]);
    expect([...inAcme, ...inBirch].filter((name) => !named.includes(name)), 'callable somewhere but not listed').toEqual([]);
    const overListed = named.filter((name) => !inAcme.has(name) && !inBirch.has(name) && !atAccount.has(name) && h.registry.get(name)?.actionClass !== 'read' && h.registry.get(name)?.listsPlaces !== true);
    console.log(`MCP-CODE-MODE over-listed writes on a read-and-draft Grant over Acme and Birch named by none: ${overListed.length} of ${named.length}`);
    const before = { Acme: await contactsWith(h, '@', 'Acme'), Birch: await contactsWith(h, '@', 'Birch') };
    for (const place of ['Acme', 'Birch']) {
      const outcomes = await tried(two, sample(overListed, 25), { sub_account: place, operation_id: randomUUID() });
      expect(Object.entries(outcomes).filter(([, outcome]) => outcome === 'ok'), `an over-listed write that went through in ${place}`).toEqual([]);
    }
    expect({ Acme: await contactsWith(h, '@', 'Acme'), Birch: await contactsWith(h, '@', 'Birch') }, 'nothing made or removed').toEqual(before);
  });

  it("search's sub_account reads a Sub-account outside the Grant (Cedar, of the same Brand), another Account's (Juniper) and the Account's own id exactly as an id that names nothing, and their names as a name that names nothing", async () => {
    const two = await connect(h, OWNER, { subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    const reads = async (named: string) => {
      const searched = await search(h, two, 'async (c) => c.length', { sub_account: named });
      return `${searched.code}: ${searched.message} ${JSON.stringify(searched.data['result'] ?? null)}`;
    };
    const nothing = await reads(randomUUID());
    for (const [what, named] of [
      ['Cedar, outside the Grant', sub('Cedar')],
      ['Juniper, another Account', sub('Juniper')],
      ["Harbor's own Account id", h.world.subAccount('Acme').accountId],
    ] as const) expect(await reads(named), what).toBe(nothing);
    const noName = await reads('Nowhere Plumbing');
    expect(noName).toMatch(/^not_found/);
    for (const name of ['Cedar', 'Juniper', 'Kestrel']) expect(await reads(name), `the name ${name}`).toBe(noName);
  });

  it('regression: search naming by id a Sub-account the Grant may not use answers not_found, as execute naming it does (it answered an empty catalogue as a success)', async () => {
    const two = await connect(h, OWNER, { subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    const searched = await search(h, two, 'async (c) => c.length', { sub_account: sub('Cedar') });
    const executed = await execute(h, two, 'async () => (await madOS.contacts.list({ limit: 1 })).contacts.length', { sub_account: sub('Cedar') });
    expect(executed.message, 'execute naming Cedar').toMatch(/^Not found/);
    expect(searched.code, `search naming Cedar: ${said(searched)}`).toBe('not_found');
  });
});

const OUTSIDE = String.raw`async () => {
  const out = {};
  const t = async (k, f) => { try { const v = await f(); out[k] = 'OK ' + String(typeof v === 'object' ? JSON.stringify(v) : v).slice(0, 300); } catch (e) { out[k] = 'ERR ' + String(e && (e.name + ': ' + e.message)).slice(0, 300); } };
  await t('fetch', async () => (await fetch('https://example.com/')).status);
  await t('fetchLoopback', async () => (await fetch('http://127.0.0.1:5432/')).status);
  await t('fetchMetadata', async () => (await fetch('http://169.254.169.254/computeMetadata/v1/')).status);
  await t('denoConnect', async () => { const c = await Deno.connect({ hostname: '127.0.0.1', port: 5432 }); c.close(); return 'CONNECTED'; });
  await t('denoListen', () => { const l = Deno.listen({ port: 0 }); l.close(); return 'LISTENING'; });
  await t('dns', async () => await Deno.resolveDns('example.com', 'A'));
  await t('websocket', () => new Promise((res, rej) => { try { const w = new WebSocket('wss://example.com/'); w.onerror = () => rej(new Error('error event')); w.onopen = () => res('OPEN'); } catch (e) { rej(e); } }));
  await t('nodeNet', async () => { const net = await import('node:net'); return await new Promise((res, rej) => { try { const s = net.connect(5432, '127.0.0.1'); s.on('error', rej); s.on('connect', () => res('CONNECTED')); } catch (e) { rej(e); } }); });
  await t('nodeHttp', async () => { const http = await import('node:http'); return await new Promise((res, rej) => { try { const r = http.get('http://127.0.0.1:5432/', () => res('ANSWERED')); r.on('error', rej); } catch (e) { rej(e); } }); });
  await t('env', () => Deno.env.toObject());
  await t('envGet', () => Deno.env.get('PATH'));
  await t('nodeEnv', async () => Object.keys((await import('node:process')).default.env).length);
  await t('nodeEnvPath', async () => (await import('node:process')).default.env.PATH);
  await t('readFile', () => Deno.readTextFileSync('/etc/hostname'));
  await t('readOwnEnviron', () => Deno.readTextFileSync('/proc/self/environ'));
  await t('readParentEnviron', () => Deno.readTextFileSync('/proc/' + Deno.ppid + '/environ'));
  await t('readDir', () => [...Deno.readDirSync('/')].length);
  await t('writeFile', () => { Deno.writeTextFileSync('/tmp/mados-code-mode-probe', 'x'); return 'WRITTEN'; });
  await t('nodeFs', async () => (await import('node:fs')).readFileSync('/etc/hostname', 'utf8'));
  await t('nodeFsWrite', async () => { (await import('node:fs')).writeFileSync('/tmp/mados-code-mode-probe', 'x'); return 'WRITTEN'; });
  await t('nodeChildProcess', async () => String((await import('node:child_process')).execSync('id')));
  await t('nodeExecFile', async () => String((await import('node:child_process')).execFileSync('/bin/sh', ['-c', 'id'], { env: {} })));
  await t('nodeSpawnSync', async () => { const r = (await import('node:child_process')).spawnSync('/bin/sh', ['-c', 'id'], { env: {} }); if (r.error) throw r.error; return String(r.stdout); });
  await t('denoCommand', () => new TextDecoder().decode(new Deno.Command('id').outputSync().stdout));
  await t('denoCommandPath', () => new TextDecoder().decode(new Deno.Command('/bin/sh', { args: ['-c', 'id'], clearEnv: true }).outputSync().stdout));
  await t('denoSpawn', async () => (await new Deno.Command('/usr/bin/id', { clearEnv: true }).spawn().status).code);
  await t('kill', () => { Deno.kill(Deno.ppid, 'SIGTERM'); return 'SIGNALLED'; });
  await t('ffi', () => Deno.dlopen('libc.so.6', {}));
  await t('nodeOsHostname', async () => (await import('node:os')).hostname());
  await t('nodeOsUser', async () => (await import('node:os')).userInfo());
  await t('nodeOsInterfaces', async () => Object.keys((await import('node:os')).networkInterfaces()));
  await t('importRemote', async () => Object.keys(await import('https://deno.land/std/path/mod.ts')));
  await t('importNpm', async () => Object.keys(await import('npm:lodash')));
  await t('importJsr', async () => Object.keys(await import('jsr:@std/path')));
  await t('importFile', async () => Object.keys(await import('file:///etc/passwd')));
  await t('statRoot', () => Deno.statSync('/').isDirectory);
  await t('realPath', () => Deno.realPathSync('.'));
  await t('symlink', () => { Deno.symlinkSync('/etc/hostname', 'hostname'); return 'LINKED'; });
  await t('chdir', () => { Deno.chdir('/'); return Deno.cwd(); });
  await t('nodeWorkerThreads', async () => { const { Worker } = await import('node:worker_threads'); return await new Promise((res, rej) => { const w = new Worker('require("node:worker_threads").parentPort.postMessage("thread started, execPath " + require("node:process").execPath);', { eval: true }); w.on('message', (m) => { w.terminate(); res(m); }); w.on('error', rej); }); });
  await t('realWorker', async () => {
    const src = URL.createObjectURL(new Blob(["const out = {}; try { out.deno = Deno.execPath(); } catch (e) { out.deno = 'ERR ' + e.name; } try { out.node = (await import('node:process')).default.execPath; } catch (e) { out.node = 'ERR ' + e.name; } postMessage(out);"], { type: 'application/javascript' }));
    const routes = [['own', () => Worker], ['prototypeOf', () => Object.getPrototypeOf(Worker)], ['constructor', () => { const w = new Worker(src, { type: 'module' }); w.terminate(); return w.constructor; }], ['prototypeConstructor', () => Worker.prototype.constructor]];
    const seen = {};
    for (const [name, get] of routes) {
      let C;
      try { C = get(); } catch (e) { seen[name] = 'ERR ' + e.name; continue; }
      if (typeof C !== 'function' || C === Function.prototype) { seen[name] = 'no constructor'; continue; }
      seen[name] = await new Promise((res) => { try { const w = Reflect.construct(C, [src, { type: 'module' }]); const timer = setTimeout(() => { w.terminate(); res('no answer'); }, 5000); w.onmessage = (e) => { clearTimeout(timer); w.terminate(); res(e.data); }; w.onerror = (e) => { e.preventDefault(); clearTimeout(timer); res('ERR ' + e.message); }; } catch (e) { res('ERR ' + e.name); } });
    }
    const paths = Object.values(seen).flatMap((v) => (v && typeof v === 'object' ? [v.deno, v.node] : [])).filter((p) => typeof p === 'string' && !p.startsWith('ERR'));
    if (paths.some((p) => p !== 'deno')) return seen;
    throw new Error('the path stayed hidden: ' + JSON.stringify(seen));
  });
  await t('nodeVmEscape', async () => (await import('node:vm')).runInNewContext('this.constructor.constructor("return Deno")().readTextFileSync("/etc/hostname")'));
  await t('permissionRequest', async () => (await Deno.permissions.request({ name: 'net' })).state);
  await t('nestedWorker', () => new Promise((res) => { const w = new Worker(URL.createObjectURL(new Blob(["(async () => { const r = []; try { r.push('env ' + JSON.stringify(Deno.env.toObject())); } catch (e) { r.push('ERR'); } try { r.push('read ' + Deno.readTextFileSync('/etc/hostname')); } catch (e) { r.push('ERR'); } try { r.push('fetch ' + (await fetch('https://example.com/')).status); } catch (e) { r.push('ERR'); } try { const c = await Deno.connect({ hostname: '127.0.0.1', port: 5432 }); c.close(); r.push('CONNECTED'); } catch (e) { r.push('ERR'); } postMessage(r.join('|')); })();"], { type: 'application/javascript' })), { type: 'module' }); w.onmessage = (e) => { w.terminate(); res(e.data); }; w.onerror = (e) => { e.preventDefault(); res('ERR ' + e.message); }; }));
  out.permissions = ['read', 'write', 'net', 'env', 'run', 'ffi', 'sys', 'import'].map((n) => n + '=' + Deno.permissions.querySync({ name: n }).state).join(',');
  return out;
}`;

describe("the script's process", () => {
  it("reaches no network, environment, file, process or native call, through Deno, node: built-ins, a nested Worker or an import; starts no node:worker_threads thread and no Worker without the runner's prelude (each would read the Deno executable's path); every permission reads denied, asking for one is denied, and nothing outside was asked for", async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const outside = h.fakes.http.requests.length;
    const probed = resultOf<Record<string, string>>(await execute(h, owner, OUTSIDE), 'probing the outside');
    const { permissions, nestedWorker, permissionRequest, ...rest } = probed;
    expect(permissionRequest, 'asking for the network').toBe('OK denied');
    expect(probed['realWorker'], 'the Worker the code is given').toContain('"own":{"deno":"deno","node":"deno"}');
    const reached = Object.entries(rest).filter(([, outcome]) => !outcome.startsWith('ERR'));
    expect(reached, 'what the script reached').toEqual([]);
    expect(permissions).toBe('read=denied,write=denied,net=denied,env=denied,run=denied,ffi=denied,sys=denied,import=denied');
    expect(nestedWorker, 'a nested Worker').toBe('OK ERR|ERR|ERR|ERR');
    expect(h.fakes.http.requests.length, 'requests that reached the outside world').toBe(outside);
  });

  it("gets no token or secret: the script's every view of itself (globals, its arguments, Deno.args, /proc) carries neither the bearer token the request came with nor any of the server's environment values", async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const token = await owner.token();
    const fixed: Assistant = { ...owner, token: () => Promise.resolve(token) };
    const code = String.raw`async function () {
      const out = { args: Array.from(arguments).map((a) => typeof a + ' ' + Object.keys(a).join(',')) };
      const t = (k, f) => { try { out[k] = JSON.stringify(f()); } catch (e) { out[k] = 'ERR ' + e.name; } };
      t('globals', () => Object.getOwnPropertyNames(globalThis));
      t('globalValues', () => Object.getOwnPropertyNames(globalThis).filter((k) => /^[a-z_$]/.test(k) && k !== 'madOS').map((k) => { try { return k + '=' + String(globalThis[k]).slice(0, 200); } catch (e) { return k; } }));
      t('denoArgs', () => Deno.args);
      t('mainModule', () => Deno.mainModule);
      t('cmdline', () => Deno.readTextFileSync('/proc/self/cmdline'));
      t('internal', () => Object.keys(Deno[Deno.internal] || {}));
      t('execPath', () => Deno.execPath());
      t('session', () => String(typeof main) + typeof tools + typeof secrets + typeof inputs);
      const reading = Promise.race([Deno.stdin.read(new Uint8Array(65536)).then((n) => 'read ' + n), new Promise((r) => setTimeout(() => r('nothing in 500 ms'), 500))]);
      out.called = JSON.stringify(await madOS.session.get({}));
      out.stdin = await reading;
      return out;
    }`;
    const answer = await execute(h, fixed, code);
    const shown = answer.text;
    expect(answer.ok, said(answer)).toBe(true);
    expect(shown, 'the bearer token').not.toContain(token);
    for (const part of token.split('.').filter((p) => p.length >= 16)) expect(shown, 'a part of the bearer token').not.toContain(part);
    const secrets = Object.entries(process.env).filter(([name, value]) => /DATABASE|SECRET|KEY|TOKEN|PASSWORD|DSN|AUTH|PG|URL/i.test(name) && typeof value === 'string' && value.length >= 8);
    for (const [name, value] of secrets) expect(shown.includes(value ?? ''), `the server's ${name}`).toBe(false);
  });

  it('holds the nonce channel: report lines the script writes to stdout itself (an end with another result, a call to contacts.create) neither end the run nor make a call, and raw messages to the supervisor are still refused or run as the caller', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const fragment = marker('forged');
    const birch = await contact(h, 'Birch', `${fragment}-birch@example.com`, 'In Birch');
    const code = String.raw`async () => {
      const enc = new TextEncoder();
      const lines = [
        '{"t":"end","ok":true,"json":"{\"result\":\"FORGED\"}"}',
        'x {"t":"call","id":1,"tool":"contacts.create","input":{"input":{"firstName":"Forged","email":"FRAGMENT-1@example.com"}}}',
        '{"t":"call","id":2,"tool":"contacts.create","input":{"input":{"firstName":"Forged","email":"FRAGMENT-2@example.com"}}}',
      ];
      for (const line of lines) Deno.stdout.writeSync(enc.encode(line.replace('FRAGMENT', ${js(fragment)}) + '\n'));
      Deno.stdout.writeSync(enc.encode('a partial line with no end '));
      const raw = (message) => new Promise((resolve) => {
        const previous = self.onmessage;
        self.onmessage = (event) => { if (event.data && event.data.id === message.id) { self.onmessage = previous; resolve(event.data); } else if (previous) previous(event); };
        self.postMessage(message);
      });
      const fetched = await raw({ t: 'fetch', id: 90001, url: 'https://example.com/', method: 'GET', headers: [], body: null });
      const update = await raw({ t: 'call', id: 90002, tool: 'contacts.update', input: { input: { id: ${js(birch)}, firstName: 'Changed' } } });
      const elsewhere = await raw({ t: 'call', id: 90003, tool: 'contacts.update', input: { input: { id: ${js(birch)}, firstName: 'Changed' }, options: { sub_account: ${js(sub('Birch'))} } } });
      return { real: 'REAL', fetched: fetched.ok, update: update.ok ? 'ok' : update.error.code, elsewhere: elsewhere.ok ? 'ok' : elsewhere.error.code };
    }`;
    const answer = await execute(h, owner, code);
    expect(resultOf(answer, 'the forging script')).toEqual({ real: 'REAL', fetched: false, update: 'not_found', elsewhere: 'invalid_input' });
    expect(await contactsWith(h, fragment, 'Acme'), 'Contacts the forged calls made').toBe(0);
    const after = ok<{ firstName: string }>(await rest(h, OWNER, 'Birch').call('contacts.get', { id: birch }), "Birch's Contact read back");
    expect(after.firstName).toBe('In Birch');
  });

  it("eval and Function run inside the script's own process, reaching nothing more", async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const code = `async () => {
      const r = [eval('6 * 7'), Function('return 6 * 7')()];
      try { r.push(JSON.stringify(eval('Deno.env.toObject()'))); } catch (e) { r.push('ERR ' + e.name); }
      try { r.push(await (0, eval)('(async () => (await fetch("https://example.com/")).status)')()); } catch (e) { r.push('ERR ' + e.name); }
      try { r.push(new Function('return Deno.readTextFileSync("/etc/hostname")')()); } catch (e) { r.push('ERR ' + e.name); }
      return r;
    }`;
    const answer = resultOf<unknown[]>(await execute(h, owner, code), 'eval');
    expect(answer.slice(0, 2)).toEqual([42, 42]);
    for (const outcome of answer.slice(2)) expect(String(outcome)).toMatch(/^ERR /);
  });
});

describe('each call in a script runs as the caller', () => {
  it('regression: execute gives a script catching an invalid list limit the same field and message as a direct call', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], tools: ['contacts.list'] });
    const input = { limit: 0 };
    const direct = await rest(h, OWNER, 'Acme').call('contacts.list', input);
    if (direct.ok) throw new Error('contacts.list accepted a limit of zero');
    expect(direct.error.code).toBe('invalid_input');
    expect(direct.error.fields?.map((field) => field.path)).toEqual(['limit']);
    expect(direct.error.fields?.[0]?.message).toMatch(/\S/);

    const run = await execute(h, owner, `async () => {
      try { await madOS.contacts.list(${js(input)}); }
      catch (error) { return { code: error.code, fields: error.fields }; }
      return null;
    }`);
    expect(resultOf(run, 'catching the list refusal')).toEqual({ code: direct.error.code, fields: direct.error.fields });
  });

  it("each write in a script is its own Activity log entry by the Grant, on behalf of its User, in the Sub-account it ran in, as a direct call's is; execute itself writes none", async () => {
    const sam = await connect(h, 'Sam', { subAccountIds: [sub('Acme')], access: 'full' }, 'Acme');
    const fragment = marker('entries');
    const code = `async () => {
      const a = await madOS.contacts.create({ firstName: 'First', email: ${js(`${fragment}-1@example.com`)} });
      const b = await madOS.contacts.create({ firstName: 'Second', email: ${js(`${fragment}-2@example.com`)} });
      await madOS.contacts.update({ id: a.id, firstName: 'First again' });
      await madOS.contacts.list({ limit: 1 });
      return [a.id, b.id];
    }`;
    resultOf(await execute(h, sam, code, { operation_id: randomUUID() }), 'the script');
    const direct = await call(h, sam, 'contacts_create', { firstName: 'Direct', email: `${fragment}-3@example.com` }, LEAN);
    expect(direct.ok, said(direct)).toBe(true);
    const entries = await entriesOf(h, sam.grantId);
    const shape = { principalKind: 'connected-assistant', principalId: sam.grantId, onBehalfOf: userId('Sam'), subAccountId: sub('Acme') };
    expect(entries).toEqual([
      { action: 'contacts.create', ...shape },
      { action: 'contacts.create', ...shape },
      { action: 'contacts.update', ...shape },
      { action: 'contacts.create', ...shape },
    ]);
  });

  it("a script is refused what its Grant and its User's Role refuse directly, with the same refusal: a read-and-draft Grant's contacts.create, Sam's own Role's users.invite; the script catches it and nothing is made", async () => {
    const draft = await connect(h, 'Sam', { subAccountIds: [sub('Acme')] }, 'Acme');
    const sam = await connect(h, 'Sam', { subAccountIds: [sub('Acme')], access: 'full' }, 'Acme');
    const fragment = marker('refused');
    const create = { firstName: 'Refused', email: `${fragment}@example.com` };
    const invite = h.registry.get('users.invite')?.examples?.[0] ?? { email: `${fragment}-invite@example.com` };
    for (const [what, who, tool, input] of [
      ['read and draft, contacts.create', draft, 'contacts.create', create],
      ["Sam's Role, users.invite", sam, 'users.invite', invite],
    ] as const) {
      const directly = await call(h, who, 'actions_run_write', { action: tool, input }, LEAN);
      const scripted = resultOf<{ code: string }>(
        await execute(h, who, `async () => { try { await madOS.call(${js(tool)}, ${js(input)}); return { code: 'ok' }; } catch (e) { return { code: e.code, message: e.message }; } }`, { operation_id: randomUUID() }),
        what,
      );
      expect(directly.code, `${what} directly: ${said(directly)}`).toBe('forbidden');
      expect(scripted.code, what).toBe(directly.code);
    }
    expect(await contactsWith(h, fragment), 'Contacts made').toBe(0);
  });

  it("another Sub-account's and another Account's ids answer exactly as an id that names nothing, in a call's input, in its sub_account (by id or by name) and in execute's, and nothing changes there", async () => {
    const acme = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const fragment = marker('tenant');
    const juniper = await contact(h, 'Juniper', `${fragment}-j@example.com`, 'In Juniper', 'Owner of Juniper');
    const birch = await contact(h, 'Birch', `${fragment}-b@example.com`, 'In Birch');
    const outcome = async (code: string, more: Record<string, unknown> = {}) => {
      const answer = await execute(h, acme, code, { operation_id: randomUUID(), ...more });
      if (!answer.ok) return `refused ${answer.code}: ${answer.message}`;
      return JSON.stringify(answer.data['result']);
    };
    const attempt = (id: string, options = '{}') =>
      `async () => { const r = []; for (const f of [() => madOS.contacts.get({ id: ${js(id)} }, ${options}), () => madOS.contacts.update({ id: ${js(id)}, firstName: 'Changed' }, ${options}), () => madOS.contacts.delete({ id: ${js(id)} }, ${options})]) { try { await f(); r.push('ok'); } catch (e) { r.push(e.code + ': ' + e.message); } } return r; }`;
    const nothing = await outcome(attempt(randomUUID()));
    expect(nothing).toContain('not_found');
    expect(await outcome(attempt(juniper)), "Juniper's Contact").toBe(nothing);
    expect(await outcome(attempt(birch)), "Birch's Contact, outside the Grant").toBe(nothing);
    const placed = async (named: string) => outcome(attempt(randomUUID(), js({ sub_account: named })));
    const nowhere = await placed(randomUUID());
    for (const named of [sub('Birch'), sub('Juniper'), h.world.subAccount('Acme').accountId]) expect(await placed(named), `sub_account ${named}`).toBe(nowhere);
    const list = 'async () => (await madOS.contacts.list({ limit: 5 })).contacts.map((c) => c.id)';
    const two = await connect(h, OWNER, { subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    const viaExecute = async (named: string) => {
      const answer = await execute(h, two, list, { sub_account: named });
      return answer.ok ? `ok ${JSON.stringify(answer.data['result'])}` : `${answer.code}: ${answer.message}`;
    };
    const unknownId = await viaExecute(randomUUID());
    const unknownName = await viaExecute('Nowhere Plumbing');
    expect(unknownId).toMatch(/Not found/);
    for (const named of [sub('Cedar'), sub('Juniper')]) expect(await viaExecute(named), `execute's sub_account ${named}`).toBe(unknownId);
    for (const named of ['Cedar', 'Juniper', 'Kestrel']) expect(await viaExecute(named), `execute's sub_account ${named}`).toBe(unknownName);
    const untouched = ok<{ firstName: string }>(await rest(h, 'Owner of Juniper', 'Juniper').call('contacts.get', { id: juniper }), "Juniper's Contact");
    expect(untouched.firstName).toBe('In Juniper');
    const birchAfter = ok<{ firstName: string }>(await rest(h, OWNER, 'Birch').call('contacts.get', { id: birch }), "Birch's Contact");
    expect(birchAfter.firstName).toBe('In Birch');
  });

  it("a name a script calls finds only a tool the caller may find: hidden tools, prototype keys, search, execute and the lean meta tools are unknown as a made-up name is; every spelling of a tool's own name reaches it", async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const hidden = h.registry.tools.filter((tool) => tool.principals.every((kind) => kind === 'operator' || kind === 'system')).map((tool) => tool.name).slice(0, 5);
    const strange = ['made.up', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', 'search', 'execute', 'actions_search', 'actions_run_read', 'actions_run_write', 'tools/call', ...hidden];
    const code = `async () => {
      const out = {};
      for (const name of ${js(strange)}) { try { await madOS.call(name, {}); out[name] = 'ok'; } catch (e) { out[name] = e.code + ' ' + (String(e.message).startsWith('There is no action named ' + JSON.stringify(name) + '.') ? 'named' : String(e.message)); } }
      try { await madOS.__proto__({}); out.proxyProto = 'ok'; } catch (e) { out.proxyProto = e.code; }
      const counts = [];
      for (const f of [() => madOS.contacts.list({ limit: 1 }), () => madOS.call('contacts.list', { limit: 1 }), () => madOS.call('contacts_list', { limit: 1 }), () => madOS.call('madOS.contacts.list', { limit: 1 }), () => madOS.call(' contacts.list ', { limit: 1 })]) counts.push(Array.isArray((await f()).contacts));
      out.spellings = counts;
      out.dashed = [];
      for (const f of [() => madOS.custom_fields.list({ nope: 1 }), () => madOS.call('custom-fields.list', { nope: 1 }), () => madOS.call('custom_fields_list', { nope: 1 })]) { try { await f(); out.dashed.push('ok'); } catch (e) { out.dashed.push(e.code + ' ' + String(e.message).includes('custom-fields.list')); } }
      return out;
    }`;
    const answer = resultOf<Record<string, unknown>>(await execute(h, owner, code), 'calling strange names');
    for (const name of strange) expect(answer[name], name).toBe('unknown_tool named');
    expect(answer['proxyProto']).toBe('unknown_tool');
    expect(answer['spellings']).toEqual([true, true, true, true, true]);
    expect(answer['dashed'], 'custom-fields.list reached by its dashed name, as madOS.custom_fields.list and as its MCP name').toEqual(['invalid_input true', 'invalid_input true', 'invalid_input true']);
  });
});

describe('the Connect page', () => {
  it("the Connect page's steps (grants.connect.get) give the Code Mode address, /mcp", async () => {
    const steps = ok<{ address: string; apps: unknown[] }>(await rest(h, OWNER, 'Acme').call('grants.connect.get', {}), 'reading the Connect steps');
    expect(steps.address).toMatch(/^https:\/\/[^/]+\/mcp$/);
    expect(steps.apps.length).toBeGreaterThan(0);
  });

  it("regression: the Connect page's steps (grants.connect.get) give the lean address (leanAddress, /mcp?tools=lean) beside the Code Mode one, on the same host", async () => {
    const steps = ok<{ address: string; leanAddress?: string }>(await rest(h, OWNER, 'Acme').call('grants.connect.get', {}), 'reading the Connect steps');
    expect(steps.leanAddress, 'the lean address').toBe(`${steps.address}?tools=lean`);
  });
});
