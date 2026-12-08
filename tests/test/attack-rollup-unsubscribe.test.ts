// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { ACCOUNT_UNSUBSCRIBE } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import type { Outcome } from '../src/drivers.ts';
import { OWNER, ok, rest } from './attack-records.ts';

const JUNIPER = 'Owner of Juniper';
const ROLLUP = 'reports.schedules.rollup.unsubscribe';
const run = randomUUID().slice(0, 8);
const addressOf = (name: string) => `rollup-${name.toLowerCase()}-${run}@outside.example`;

let h: Harness;
interface Rollup {
  id: string;
  accountId: string;
  address: string;
  link: string;
  token: string;
}
const made: Record<'A' | 'B' | 'J', Rollup> = {} as Record<'A' | 'B' | 'J', Rollup>;

async function toMonday(): Promise<void> {
  const now = h.clock.now();
  for (let d = 0; d < 9; d++) {
    const day = new Date(now + d * 86_400_000);
    if (day.getUTCDay() !== 1) continue;
    const at = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 13, 10);
    if (at > now) {
      await h.clock.advance(at - now);
      return;
    }
  }
  throw new Error('no Monday ahead');
}

async function mailTo(mark: number, address: string, ms = 15_000): Promise<typeof h.fakes.email.sent> {
  const seen = () => h.fakes.email.sent.slice(mark).filter((m) => m.to.some((to) => to.toLowerCase() === address));
  for (let waited = 0; seen().length === 0 && waited < ms; waited += 250) await new Promise((resolve) => setTimeout(resolve, 250));
  return seen();
}

async function scheduleRow(id: string): Promise<Record<string, unknown>> {
  const { rows } = await h.pools.admin.query<{ row: Record<string, unknown> }>('SELECT to_jsonb(s) AS row FROM report_schedules s WHERE id = $1', [id]);
  return rows[0]?.row ?? {};
}

async function entriesAbout(id: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(DISTINCT entry_id)::int AS n FROM activity_log_lines WHERE record_id = $1', [id]);
  return rows[0]?.n ?? 0;
}

function asJob(tool: string, input: unknown, accountId: string, held: { tools: string[]; object: string } | null, subAccountId: string | null = null): Promise<Outcome> {
  return h.runtime.run(tool, input, {
    tenant: { accountId, subAccountId, principal: ACCOUNT_UNSUBSCRIBE, permissionVersion: 1, ...(held === null ? {} : { limitedTo: held }) },
    surface: 'rest',
  }) as Promise<Outcome>;
}

const page = (url: string, method: 'GET' | 'POST' = 'GET') =>
  h.fetch(url, { method, headers: method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}, ...(method === 'POST' ? { body: 'List-Unsubscribe=One-Click' } : {}) });
const press = (url: string) => h.fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'choice=unsubscribe' });

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  const harbor = rest(h, OWNER, null);
  const juniper = rest(h, JUNIPER, null);
  const acme = h.world.subAccount('Acme').id;
  const birch = h.world.subAccount('Birch').id;
  const juniperSub = h.world.subAccount('Juniper').id;
  const rule = { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'America/New_York', startsOn: new Date(h.clock.now()).toISOString().slice(0, 10), startsAt: '08:00' };
  const sections = [{ kind: 'figure', title: 'New Contacts', widget: { type: 'number', title: 'New Contacts', metric: 'contacts.new', period: { preset: 'this-month' } } }];
  const schedule = async (who: typeof harbor, name: 'A' | 'B' | 'J', clientIds: string[]) => {
    const report = ok<{ id: string }>(await who.call('reports.create', { name: `Rollup ${name} ${run}`, sections }), `the report of ${name}`);
    const out = ok<{ id: string }>(await who.call('reports.schedules.create', { reportId: report.id, rule, recipients: { userIds: [], emails: [addressOf(name)] }, clientIds }), `scheduling ${name}`);
    return out.id;
  };
  const ids = { A: await schedule(harbor, 'A', [acme, birch]), B: await schedule(harbor, 'B', [acme, birch]), J: await schedule(juniper, 'J', [juniperSub]) };
  const mark = h.fakes.email.sent.length;
  await toMonday();
  for (const name of ['A', 'B', 'J'] as const) {
    const got = await mailTo(mark, addressOf(name));
    const link = /<([^>]+)>/.exec(got[0]?.headers?.['List-Unsubscribe'] ?? '')?.[1] ?? '';
    if (!link) {
      const { rows: runs } = await h.pools.admin.query('SELECT due_at, outcome, sent, reason FROM report_schedule_runs WHERE schedule_id = $1', [ids[name]]);
      const state = await scheduleRow(ids[name]);
      const errors = h.unexpectedErrors.map((e) => `${e.tool}: ${String(e.error)}`);
      throw new Error(`Monday's email of ${name} carries no unsubscribe link (${got.length} emails; runs ${JSON.stringify(runs)}; schedule ${JSON.stringify(state).slice(0, 600)}; internal errors ${JSON.stringify(errors)}; now ${new Date(h.clock.now()).toISOString()})`);
    }
    made[name] = {
      id: ids[name],
      accountId: h.world.account(name === 'J' ? 'Juniper' : 'Harbor').id,
      address: addressOf(name),
      link,
      token: new URL(link).searchParams.get('token') ?? '',
    };
  }
}, 600_000);

afterAll(async () => {
  await h?.close();
});

const unsubscribed = async (name: 'A' | 'B' | 'J') => ((await scheduleRow(made[name].id))['unsubscribed'] as string[] | undefined) ?? [];
const heldTo = (name: 'A' | 'B' | 'J') => ({ tools: [ROLLUP], object: made[name].id });

describe("an Account rollup's unsubscribe link", () => {
  it('a changed token: its page asks, and pressing it answers that the link is not valid and changes nothing', async () => {
    const token = made.A.token;
    const flipped = `${token.slice(0, -2)}${token.at(-2) === 'A' ? 'B' : 'A'}${token.at(-1) ?? ''}`;
    const url = new URL(made.A.link);
    url.searchParams.set('token', flipped);
    const pressed = await press(url.toString());
    expect({ open: (await page(url.toString())).status, pressed: pressed.status, notValid: /not valid/i.test(await pressed.text()) }).toEqual({ open: 200, pressed: 400, notValid: true });
    expect(await unsubscribed('A')).toEqual([]);
  });

  it("held to A, the job may not use B's token: not found, and B keeps its recipient", async () => {
    const out = await asJob(ROLLUP, { token: made.B.token }, made.A.accountId, heldTo('A'));
    expect(out.ok ? 'ok' : out.error.code).toBe('not_found');
    expect(await unsubscribed('B')).toEqual([]);
  });

  it("A's token run in Juniper's Account, held to A, changes nothing in either Account", async () => {
    const out = await asJob(ROLLUP, { token: made.A.token }, made.J.accountId, heldTo('A'));
    expect(out.ok).toBe(false);
    expect([await unsubscribed('A'), await unsubscribed('J')]).toEqual([[], []]);
  });

  it("held to A, the job reaches no other tool: A's own tools, the Account's reads, a Sub-account's unsubscribe, the rollup's run", async () => {
    const a = made.A;
    const before = await scheduleRow(a.id);
    const probes: [string, unknown, string | null][] = [
      ['reports.schedules.update', { id: a.id, recipients: { userIds: [], emails: ['taker@evil.example'] } }, null],
      ['reports.schedules.delete', { id: a.id }, null],
      ['reports.schedules.runs.list', { id: a.id }, null],
      ['reports.schedules.rollup.run', { eventId: randomUUID() }, null],
      ['clients.list', {}, null],
      ['account.home.get', {}, null],
      ['users.list', {}, null],
      ['wallet.get', {}, null],
      ['reports.schedules.unsubscribe', { token: a.token }, h.world.subAccount('Acme').id],
      ['contacts.list', {}, h.world.subAccount('Acme').id],
    ];
    const reached: string[] = [];
    for (const [tool, input, sub] of probes) {
      const out = await asJob(tool, input, a.accountId, heldTo('A'), sub);
      if (out.ok) reached.push(`${tool}: ${JSON.stringify(out.data).slice(0, 120)}`);
    }
    expect(reached, 'tools the held job reached').toEqual([]);
    expect(await scheduleRow(a.id)).toEqual(before);
  });

  it('the link opened asks and changes nothing; pressing it unsubscribes its own address from its own schedule, once: a second press is kept with no second entry', async () => {
    const before = await entriesAbout(made.A.id);
    expect((await page(made.A.link)).status).toBe(200);
    expect(await unsubscribed('A'), 'opening the link changes nothing').toEqual([]);
    expect((await press(made.A.link)).status).toBe(200);
    expect(await unsubscribed('A')).toEqual([made.A.address]);
    const once = await entriesAbout(made.A.id);
    expect(once - before, 'one Activity log entry').toBe(1);
    expect((await press(made.A.link)).status).toBe(200);
    expect(await entriesAbout(made.A.id), 'no second entry').toBe(once);
    expect([await unsubscribed('B'), await unsubscribed('J')]).toEqual([[], []]);
  });

  it("a mail app's one-click POST unsubscribes J's address from J alone", async () => {
    expect((await page(made.J.link, 'POST')).status).toBe(200);
    expect(await unsubscribed('J')).toEqual([made.J.address]);
    expect(await unsubscribed('B')).toEqual([]);
  });

  it("the next Monday, A's run skips its unsubscribed address while B still emails its own", async () => {
    const mark = h.fakes.email.sent.length;
    await h.clock.advance(60_000);
    await toMonday();
    expect((await mailTo(mark, made.B.address)).length, "B's recipient gets the next run").toBe(1);
    expect((await mailTo(mark, made.A.address, 2_000)).length, "A's unsubscribed address gets nothing").toBe(0);
  });
});
