// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import type { Driver, Outcome } from '../src/drivers.ts';
import { ok } from './attack-records.ts';

const MISSING = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const run = randomUUID().slice(0, 8);
const sections = [{ kind: 'figure', title: 'New Contacts', widget: { type: 'number', title: 'New Contacts', metric: 'contacts.new', period: { preset: 'this-month' } } }];

let h: Harness;
let ids: { acme: string; birch: string; cedar: string; juniper: string };
const at = (who: string): Driver => h.as(who, { subAccount: null }).driver('rest');
const rule = () => ({ rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'America/New_York', startsOn: new Date(h.clock.now()).toISOString().slice(0, 10), startsAt: '08:00' });
const errorOf = (outcome: Outcome) => (outcome.ok ? { ok: true } : { code: outcome.error.code, message: outcome.error.message });

async function schedules(): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM report_schedules');
  return rows[0]?.n ?? 0;
}

async function reportOf(who: string): Promise<string> {
  return ok<{ id: string }>(await at(who).call('reports.create', { name: `Rollup of ${who} ${run} ${randomUUID().slice(0, 4)}`, sections }), `${who}'s report`).id;
}

function create(who: string, reportId: string, clientIds: string[], email = `rollup-${run}@outside.example`): Promise<Outcome> {
  return at(who).call('reports.schedules.create', { reportId, rule: rule(), recipients: { userIds: [], emails: [email] }, clientIds });
}

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  ids = { acme: h.world.subAccount('Acme').id, birch: h.world.subAccount('Birch').id, cedar: h.world.subAccount('Cedar').id, juniper: h.world.subAccount('Juniper').id };
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe("an Account rollup's Sub-accounts", () => {
  it("naming Juniper's Sub-account is refused exactly as a made-up id, and saves nothing", async () => {
    const report = await reportOf('Owner of Harbor');
    const before = await schedules();
    const other = await create('Owner of Harbor', report, [ids.acme, ids.juniper]);
    const madeUp = await create('Owner of Harbor', report, [ids.acme, MISSING]);
    expect(errorOf(madeUp)).toMatchObject({ code: 'not_found' });
    expect(errorOf(other)).toEqual(errorOf(madeUp));
    expect(await schedules()).toBe(before);
  });

  it('naming Acme, beyond Lee\'s reach, is refused for him exactly as a made-up id, and saves nothing', async () => {
    const report = await reportOf('Lee');
    const before = await schedules();
    const beyond = await create('Lee', report, [ids.birch, ids.acme]);
    const madeUp = await create('Lee', report, [ids.birch, MISSING]);
    expect(errorOf(madeUp)).toMatchObject({ code: 'not_found' });
    expect(errorOf(beyond)).toEqual(errorOf(madeUp));
    expect(await schedules()).toBe(before);
  });

  it("Lee's rollup over Birch is not widened to Acme by an update: refused as a made-up id, and it keeps Birch alone", async () => {
    const made = ok<{ id: string }>(await create('Lee', await reportOf('Lee'), [ids.birch]), "Lee's rollup over Birch");
    const beyond = await at('Lee').call('reports.schedules.update', { id: made.id, clientIds: [ids.birch, ids.acme] });
    const madeUp = await at('Lee').call('reports.schedules.update', { id: made.id, clientIds: [ids.birch, MISSING] });
    expect(errorOf(beyond)).toEqual(errorOf(madeUp));
    expect(beyond.ok).toBe(false);
    const { rows } = await h.pools.admin.query<{ client_ids: string[] }>('SELECT client_ids FROM report_schedules WHERE id = $1', [made.id]);
    expect(rows[0]?.client_ids).toEqual([ids.birch]);
  });

  it("is refused at a Sub-account's own scope (clientIds given in a Sub-account), saving nothing", async () => {
    const report = ok<{ id: string }>(await h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest').call('reports.create', { name: `In Acme ${run}`, sections }), 'a report in Acme').id;
    const before = await schedules();
    const out = await h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest').call('reports.schedules.create', { reportId: report, rule: rule(), recipients: { userIds: [], emails: [`acme-${run}@outside.example`] }, clientIds: [ids.acme, ids.birch] });
    expect(out.ok).toBe(false);
    expect(await schedules()).toBe(before);
  });
});

describe("Harbor's rollup schedule to Juniper's Owner", () => {
  it('looks missing to every schedule tool: listing its runs, changing, pausing and deleting it', async () => {
    const made = ok<{ id: string }>(await create('Owner of Harbor', await reportOf('Owner of Harbor'), [ids.acme, ids.birch]), "Harbor's rollup");
    const juniper = at('Owner of Juniper');
    const calls: [string, (id: string) => Record<string, unknown>][] = [
      ['reports.schedules.runs.list', (id) => ({ id })],
      ['reports.schedules.update', (id) => ({ id, recipients: { userIds: [], emails: ['taker@evil.example'] } })],
      ['reports.schedules.update', (id) => ({ id, paused: true })],
      ['reports.schedules.update', (id) => ({ id, clientIds: [ids.juniper] })],
      ['reports.schedules.delete', (id) => ({ id })],
    ];
    const differ: string[] = [];
    for (const [tool, input] of calls) {
      const theirs = errorOf(await juniper.call(tool, input(made.id)));
      const none = errorOf(await juniper.call(tool, input(MISSING)));
      if (JSON.stringify(theirs) !== JSON.stringify(none) || !('code' in theirs)) differ.push(`${tool} ${JSON.stringify(input(made.id)).slice(0, 80)}: ${JSON.stringify(theirs)} vs ${JSON.stringify(none)}`);
    }
    expect(differ, "Harbor's schedule told apart from a missing one").toEqual([]);
    const { rows } = await h.pools.admin.query<{ deleted: boolean; recipients: unknown; status: string }>('SELECT deleted_at IS NOT NULL AS deleted, recipients, status FROM report_schedules WHERE id = $1', [made.id]);
    expect([rows[0]?.deleted, JSON.stringify(rows[0]?.recipients).includes('evil'), rows[0]?.status]).toEqual([false, false, 'active']);
  });
});

describe('on Monday', () => {
  it('a requester who may no longer view Reporting gets no figures: nothing is emailed, and the run is skipped', async () => {
    const address = `lee-no-view-${run}@outside.example`;
    const made = ok<{ id: string }>(await create('Lee', await reportOf('Lee'), [ids.birch, ids.cedar], address), "Lee's rollup over Birch and Cedar");
    const owner = await h.tenant('Owner of Harbor', null);
    const rights = Object.fromEntries(['contacts', 'conversations', 'opportunities', 'reporting'].map((m) => [m, m === 'reporting' ? [] : ['view']]));
    const role = await h.roles.create(owner, { name: `No Reporting ${run}`, rights });
    if (role.id === null) throw new Error('the Role has no id');
    await h.roles.assign(owner, h.world.user('Lee').id, { roleId: role.id });
    try {
      const mark = h.fakes.email.sent.length;
      const now = h.clock.now();
      let monday = 0;
      for (let d = 0; d < 9 && monday === 0; d++) {
        const day = new Date(now + d * 86_400_000);
        const t = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 13, 10);
        if (day.getUTCDay() === 1 && t > now) monday = t;
      }
      await h.clock.advance(monday - now);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      const mailed = h.fakes.email.sent.slice(mark).filter((m) => m.to.some((to) => to.toLowerCase() === address));
      expect(mailed.map((m) => m.text?.slice(0, 200))).toEqual([]);
      const { rows } = await h.pools.admin.query<{ outcome: string; sent: number }>('SELECT outcome, sent FROM report_schedule_runs WHERE schedule_id = $1', [made.id]);
      expect(rows.map((r) => [r.outcome, r.sent])).toEqual([['skipped', 0]]);
    } finally {
      await h.roles.assign(await h.tenant('Owner of Harbor', null), h.world.user('Lee').id, { builtIn: 'user' });
    }
  });
});
