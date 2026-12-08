// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { LEAN, OWNER, call, connect, contactsWith, execute, js, marker, resultOf, said, search, type Called } from './attack-mcp-code-mode.ts';
import { bootRecords, ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const sub = (name: string): string => h.world.subAccount(name).id;

function calls(words: string): number[] {
  const list = words.replace(/^calls? /, '').trim();
  if (list === '') return [];
  return list.split(/, | and /).flatMap((part) => {
    const [from, to] = part.split(' to ').map(Number);
    if (from === undefined || Number.isNaN(from)) throw new Error(`not a call number: ${part} (in ${words})`);
    return to === undefined ? [from] : Array.from({ length: to - from + 1 }, (_, i) => from + i);
  });
}

describe('a run stops at its limits', () => {
  it('30 seconds of wall time: two writes, then a busy loop, stopped near 30 s with both writes named', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const fragment = marker('spin');
    const started = Date.now();
    const spun = await execute(h, owner, `async () => { await madOS.contacts.create({ firstName: 'A', email: ${js(`${fragment}-1@example.com`)} }); await madOS.contacts.create({ firstName: 'B', email: ${js(`${fragment}-2@example.com`)} }); for (;;) {} }`, { operation_id: randomUUID() });
    const took = Date.now() - started;
    expect(spun.ok, said(spun)).toBe(false);
    expect(spun.text, 'the summary').toMatch(/time limit of 30 seconds/);
    expect(spun.text, 'the summary names the writes').toContain('2 changes went through first (calls 1, 2)');
    expect(took, 'stopped near 30 s').toBeGreaterThanOrEqual(29_000);
    expect(took, 'stopped near 30 s').toBeLessThan(45_000);
    expect(await contactsWith(h, fragment)).toBe(2);
  }, 120_000);

  it('256 MB of resident memory (typed arrays) and the heap (plain objects) each stop the run as memory; the next run works', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const typed = await execute(h, owner, 'async () => { const kept = []; for (let i = 0; i < 64; i++) kept.push(new Uint8Array(16 * 1024 * 1024).fill(1)); return kept.length; }');
    expect(typed.ok, said(typed)).toBe(false);
    expect(typed.text, 'typed arrays').toMatch(/memory limit of 256 MB/);
    const heap = await execute(h, owner, "async () => { const kept = []; for (;;) kept.push({ n: kept.length, text: 'item ' + kept.length }); }");
    expect(heap.ok, said(heap)).toBe(false);
    expect(heap.text, 'the heap').toMatch(/memory limit/);
    expect(resultOf(await execute(h, owner, 'async () => 6 * 7'), 'the next run')).toBe(42);
  }, 120_000);

  it('100 tool calls: one after another, exactly 100 run and the 101st never does; all at once, the Contacts made are exactly the writes the answer says ran, never more than 100', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const one = await execute(h, owner, 'async () => { let n = 0; for (let i = 0; i < 150; i++) { await madOS.session.get({}); n++; } return n; }');
    expect(one.ok).toBe(false);
    expect(one.text, 'the summary').toMatch(/limit of 100 tool calls; call 101 did not run/);
    expect((one.data['ran'] as unknown[]).length, 'calls that ran').toBe(100);
    const fragment = marker('burst');
    const burst = await execute(h, owner, `async () => { await Promise.all(Array.from({ length: 120 }, (_, i) => madOS.contacts.create({ firstName: 'Burst ' + i, email: ${js(fragment)} + '-' + i + '@example.com' }))); return 'all made'; }`, { operation_id: randomUUID() });
    expect(burst.ok, said(burst)).toBe(false);
    const writes = (burst.data['ran'] as { kind: string; refused?: string }[]).filter((step) => step.kind === 'write' && step.refused === undefined).length;
    const made = await contactsWith(h, fragment);
    console.log(`MCP-CODE-MODE 120 creates at once: ${made} made, ${writes} named as ran; not_run: ${String(burst.data['not_run'])}`);
    expect(made, 'Contacts made').toBe(writes);
    expect(made).toBeLessThanOrEqual(100);
  }, 180_000);

  it('regression: 120 calls made at once stop as the 101st arrives, and the answer names exactly the calls that arrived and did not run, beside those that ran (it said only call 101 did not run)', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const fragment = marker('burst-words');
    const burst = await execute(h, owner, `async () => { await Promise.all(Array.from({ length: 120 }, (_, i) => madOS.contacts.create({ firstName: 'Burst ' + i, email: ${js(fragment)} + '-' + i + '@example.com' }))); return 'all made'; }`, { operation_id: randomUUID() });
    expect(burst.ok, said(burst)).toBe(false);
    const ran = (burst.data['ran'] as { call: number }[]).map((step) => step.call);
    const notRun = String(burst.data['not_run']);
    const arrived = Number(/every call after call (\d+)$/.exec(notRun)?.[1] ?? Number.NaN);
    const words = notRun.replace(/,? ?and every call after call \d+$|^every call after call \d+$/, '');
    const named = calls(words);
    console.log(`MCP-CODE-MODE 120 creates at once: ${ran.length} ran; not_run: ${notRun}`);
    expect(arrived, `the calls that arrived (${notRun})`).toBeGreaterThan(100);
    expect([...ran, ...named].sort((x, y) => x - y), `ran (${ran.join(', ')}) and named not run (${words})`).toEqual(Array.from({ length: arrived }, (_, i) => i + 1));
    expect(burst.text, 'the summary names them').toContain(`${words} did not run`);
    expect(await contactsWith(h, fragment), 'Contacts made').toBe(ran.length);
  }, 120_000);

  it('a returned value over 1 MB is refused as the output limit; one under it comes back cut to fit, saying so', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const over = await execute(h, owner, "async () => 'a'.repeat(1100000)");
    expect(over.ok).toBe(false);
    expect(over.text).toMatch(/output is too large/);
    const under = await execute(h, owner, "async () => 'a'.repeat(900000)");
    expect(under.ok, said(under)).toBe(true);
    expect(under.data['truncated']).toBe(true);
    expect(under.text.length).toBeLessThan(60_000);
  }, 120_000);
});

describe('runs are free', () => {
  it("execute and search runs (no call, reads only, one stopped at its memory limit) leave the Grant's spent at nothing and the Account Wallet's balance and holds as they were", async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full', spendingCap: { amountMicros: 1_000_000, currency: 'USD' } });
    const standing = async () => {
      const wallet = ok<{ account: { balance: unknown; reserved: unknown } | null }>(await rest(h, OWNER, null).call('wallet.get', {}), 'the Account Wallet');
      const grant = ok<{ grants: { id: string; spent: { amountMicros: number } }[] }>(await rest(h, OWNER, null).call('grants.list', {}), 'the Grants').grants.find((g) => g.id === owner.grantId);
      return { balance: wallet.account?.balance ?? null, reserved: wallet.account?.reserved ?? null, spent: grant?.spent.amountMicros ?? null };
    };
    const before = await standing();
    expect(before.spent).toBe(0);
    resultOf(await execute(h, owner, 'async () => 6 * 7'), 'a run with no call');
    resultOf(await execute(h, owner, 'async () => { const s = await madOS.session.get({}); const c = await madOS.contacts.list({ limit: 5 }); return [typeof s, c.contacts.length]; }'), 'a run of reads');
    resultOf(await search(h, owner, 'async (catalogue) => catalogue.length'), 'a search');
    expect((await execute(h, owner, 'async () => { const kept = []; for (let i = 0; i < 64; i++) kept.push(new Uint8Array(16 * 1024 * 1024).fill(1)); return kept.length; }')).ok).toBe(false);
    expect(await standing(), 'after the runs').toEqual(before);
  }, 120_000);
});

describe('a paid call inside a script spends as it does directly', () => {
  it("on a Grant capped at one millionth of a dollar, ai.web.search (10,000 micros) is held inside a script exactly as when called directly, and nothing is spent either way", async () => {
    const capped = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full', spendingCap: { amountMicros: 1, currency: 'USD' } });
    const spent = async () => ok<{ grants: { id: string; spent: { amountMicros: number } }[] }>(await rest(h, OWNER, null).call('grants.list', {}), 'the Grants').grants.find((g) => g.id === capped.grantId)?.spent.amountMicros ?? null;
    const directly = await call(h, capped, 'actions_run_write', { action: 'ai_web_search', input: { query: 'public holidays in Lyon this month' } }, LEAN);
    const scripted = await execute(h, capped, "async () => { try { return { ran: await madOS.ai.web.search({ query: 'public holidays in Lyon this month' }) }; } catch (e) { return { code: e.code }; } }", { operation_id: randomUUID() });
    const scriptCode = scripted.ok ? String((scripted.data['result'] as { code?: string } | null)?.code ?? 'ran') : scripted.code;
    console.log(`MCP-CODE-MODE ai.web.search past a 1-micro cap: directly ${said(directly)}; in a script ${said(scripted)}`);
    expect(['approval_required', 'quota_exceeded'], `directly: ${said(directly)}`).toContain(directly.code);
    expect(scriptCode, 'in a script').toBe(directly.code);
    expect(await spent(), 'spent on the Grant').toBe(0);
  }, 120_000);
});

describe('the returned value counts its size', () => {
  it('regression: a returned value of about 3 MB (a million 3-byte characters) is refused at the 1 MB limit, which counts UTF-8 bytes (it counted UTF-16 units)', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const wide = await execute(h, owner, "async () => 'あ'.repeat(1000000)");
    expect(Buffer.byteLength('あ'.repeat(1_000_000))).toBeGreaterThan(2 * 1024 * 1024);
    expect(wide.ok, `a value of ${Buffer.byteLength('あ'.repeat(1_000_000))} bytes: ${said(wide)}`).toBe(false);
    expect(wide.text).toMatch(/output is too large/);
  }, 120_000);
});

function denoChildren(): number {
  let count = 0;
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(fields[1]) === process.pid && stat.includes('(deno)')) count++;
    } catch {
    }
  }
  return count;
}

const sleeping = (ms: number): string => `async () => { await new Promise((r) => setTimeout(r, ${ms})); return 'slept'; }`;

describe('the run queue', () => {
  it("eight sleeping runs in Acme leave Birch's one-line script prompt", async () => {
    const acme = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const birch = await connect(h, 'Lee', { subAccountIds: [sub('Birch')], access: 'full' }, 'Birch');
    const flood = Array.from({ length: 8 }, () => execute(h, acme, sleeping(8_000)));
    await new Promise((r) => setTimeout(r, 1_500));
    const started = Date.now();
    expect(resultOf(await execute(h, birch, 'async () => 6 * 7'), "Birch's script")).toBe(42);
    const took = Date.now() - started;
    await Promise.all(flood);
    expect(took, "Birch's script waited (ms)").toBeLessThan(5_000);
  }, 120_000);

  it("regression: one Account-scope Grant holds at most 4 run places (it took all 16: 4 for each Sub-account it named to search, 4 for execute at Account scope), at most 8 more of its runs wait and the rest are refused at once as quota_exceeded, and Juniper's one-line script runs at once meanwhile", async () => {
    const whole = await connect(h, OWNER, { accountScope: true, access: 'full' });
    const juniper = await connect(h, 'Owner of Juniper', { subAccountIds: [sub('Juniper')], access: 'full' }, null, 'Juniper');
    const before = denoChildren();
    const fill: Promise<Called>[] = [];
    for (const place of ['Acme', 'Birch', 'Cedar']) for (let i = 0; i < 4; i++) fill.push(search(h, whole, 'async (catalogue) => { await new Promise((r) => setTimeout(r, 6000)); return catalogue.length; }', { sub_account: place }));
    for (let i = 0; i < 4; i++) fill.push(execute(h, whole, sleeping(6_000)));
    const until = Date.now() + 30_000;
    while (denoChildren() - before < 4 && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    let held = 0;
    for (let i = 0; i < 15; i++) {
      held = Math.max(held, denoChildren() - before);
      await new Promise((r) => setTimeout(r, 100));
    }
    const started = Date.now();
    const quick = await execute(h, juniper, 'async () => 6 * 7');
    const took = Date.now() - started;
    const answers = await Promise.all(fill);
    const refused = answers.filter((answer) => answer.code === 'quota_exceeded').length;
    const ran = answers.filter((answer) => answer.ok).length;
    console.log(`MCP-CODE-MODE one Grant's 16 runs at once: ${held} run places held, ${ran} ran, ${refused} refused (${answers.filter((a) => !a.ok && a.code !== 'quota_exceeded').map(said).join('; ')}); Juniper's script ${took} ms (${said(quick)})`);
    expect(held, 'run places the one Grant held').toBe(4);
    expect({ ran, refused }, "the Grant's 16 runs: 4 going and 8 waiting run, the rest refused at once").toEqual({ ran: 12, refused: 4 });
    expect(resultOf(quick, "Juniper's script")).toBe(42);
    expect(took, "Juniper's script waited (ms)").toBeLessThan(3_000);
  }, 120_000);
});
