// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { newPassword, signIn } from '../src/sign-in.ts';
import { asRole, bootRecords, ok } from './attack-records.ts';

const OWNER = 'Owner of Harbor';
const ADMIN = 'Admin of Harbor';
const KESTREL = 'Owner of Kestrel';
const HARBOR_DIGITAL = 'Harbor Digital';
const FAKE_SECRET = 'whsec_fake_provider_for_tests_only';
const MISSING = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const REPORTING_ALL = ['view', 'create', 'edit', 'delete', 'export', 'send', 'manage-settings'] as const;

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
  ok(await rest(OWNER).call('wallet.topups.create', { amount: { amountMicros: 100_000_000, currency: 'USD' } }), "topping up Harbor's Wallet");
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const sub = (name: string): string => h.world.subAccount(name).id;
const user = (name: string): string => h.world.user(name).id;
const rest = (who: string, subAccount: string | null = null): Driver => h.as(who, { subAccount }).driver('rest');
const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const why = (outcome: Outcome): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 300)}` : `${outcome.error.code}: ${outcome.error.message}`);
const errorOf = (outcome: Outcome) => (outcome.ok ? { ok: true, data: outcome.data } : { code: outcome.error.code, message: outcome.error.message });
const tag = () => newId().slice(-8);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function inNew(who: string, subAccountId: string): Promise<Driver> {
  return (await h.signedIn(h.world.user(who).email, { subAccountId })).driver('rest');
}

interface Listed {
  id: string;
  reportId: string;
  status: string;
  nextRunAt: string | null;
  clientId?: string;
  clientName?: string;
  clientPaused?: boolean;
  reportName?: string;
  sections?: string[];
  subject?: string;
  recipientEmails?: string[];
  auto?: boolean;
  access: string;
  rule: { rule: string; timeZone: string; startsOn: string; startsAt?: string | null };
  recipients: { userIds: string[]; emails: string[]; admins?: boolean };
  requesterId: string | null;
}

interface Changed {
  paused: number;
  resumed: number;
  skipped: number;
}

async function listAll(d: Driver, filter: Record<string, unknown> = {}): Promise<Listed[]> {
  const out: Listed[] = [];
  let cursor: string | null | undefined;
  for (let page = 0; page < 50; page++) {
    const got = ok<{ schedules: Listed[]; cursor?: string | null }>(await d.call('reports.schedules.list', { wholeAccount: true, limit: 100, ...filter, ...(cursor ? { cursor } : {}) }), 'the whole list');
    out.push(...got.schedules);
    cursor = got.cursor;
    if (!cursor) break;
  }
  return out;
}

const ids = (rows: Listed[]) => rows.map((r) => r.id);

const FIGURES = [{ kind: 'figure', title: 'New Contacts', widget: { type: 'number', title: 'New Contacts', metric: 'contacts.new', period: { preset: 'last-week' } } }];

async function reportIn(d: Driver, name: string, shares: unknown[] = []): Promise<string> {
  return ok<{ id: string }>(await d.call('reports.create', { name, sections: FIGURES, shares }), `the report ${name}`).id;
}

function dailyRule(zone = 'UTC') {
  return { rule: 'FREQ=DAILY', timeZone: zone, startsOn: new Date(h.clock.now()).toISOString().slice(0, 10), startsAt: '09:00' };
}

async function scheduleIn(d: Driver, reportId: string, recipients: { userIds?: string[]; emails?: string[]; admins?: boolean }, rule: Record<string, unknown> = dailyRule()): Promise<Listed> {
  return ok<Listed>(await d.call('reports.schedules.create', { reportId, rule, recipients: { userIds: [], emails: [], ...recipients } }), 'a schedule');
}

interface Row {
  status: string;
  next_run_at: Date | null;
  requester_id: string | null;
  deleted: boolean;
}
async function row(id: string): Promise<Row> {
  const found = (await h.pools.admin.query<Row>('SELECT status, next_run_at, requester_id, deleted_at IS NOT NULL AS deleted FROM report_schedules WHERE id = $1', [id])).rows[0];
  if (!found) throw new Error(`no schedule ${id}`);
  return found;
}
const statusOf = async (id: string) => (await row(id)).status;

interface Run {
  outcome: string;
  sent: number;
  reason: string | null;
  due_at: Date;
}
async function runsOf(id: string): Promise<Run[]> {
  return (await h.pools.admin.query<Run>('SELECT outcome, sent, reason, due_at FROM report_schedule_runs WHERE schedule_id = $1 ORDER BY due_at', [id])).rows;
}

async function autoIn(subAccountId: string): Promise<{ id: string; rule: Listed['rule']; recipients: Listed['recipients']; requester_id: string | null; by_account: boolean; status: string; report_id: string }[]> {
  for (let i = 0; i < 3; i++) {
    await h.engine?.settle();
    const { rows } = await h.pools.admin.query<{ id: string; rule: Listed['rule']; recipients: Listed['recipients']; requester_id: string | null; by_account: boolean; status: string; report_id: string }>(
      'SELECT id, rule, recipients, requester_id, by_account, status, report_id FROM report_schedules WHERE sub_account_id = $1 AND auto IS TRUE',
      [subAccountId],
    );
    if (rows.length > 0) return rows;
    await sleep(200);
  }
  return [];
}

const mailTo = (address: string) => h.fakes.email.sent.filter((m) => m.to.some((t) => t.toLowerCase() === address.toLowerCase()));

async function advanceTo(at: string | Date | null): Promise<void> {
  if (at === null) throw new Error('nothing to advance to');
  const ms = (typeof at === 'string' ? Date.parse(at) : at.getTime()) - h.clock.now() + 60_000;
  if (ms > 0) await h.clock.advance(ms);
  await h.engine?.settle();
}

const entryIdOf = (outcome: Outcome, what: string): string => {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  const id = (outcome.operation as { entryId?: string } | null)?.entryId;
  if (!id) throw new Error(`${what}: no Activity log entry`);
  return id;
};

async function newClient(name: string, input: Record<string, unknown> = {}, who: Driver = rest(OWNER)): Promise<string> {
  return ok<{ id: string }>(await who.call('clients.create', { name, timeZone: 'America/Chicago', ...input }), `the Sub-account ${name}`).id;
}

async function setAuto(on: boolean, who = ADMIN): Promise<Outcome> {
  return rest(who).call('reports.schedules.settings.update', { autoCreate: on });
}

async function inviteLink(to: string): Promise<string | null> {
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    const mail = h.fakes.email.sent.find((m) => m.to.includes(to));
    if (mail) return /https?:\/\/[^\s"'<>]+/.exec(`${mail.text ?? ''} ${mail.html ?? ''}`)?.[0] ?? null;
    await h.engine?.settle();
    await sleep(250);
  }
  return null;
}

const fx = {
  t: '',
  acme: { id: '', email: '' },
  birch: { id: '', email: '' },
  cedar: { id: '', email: '' },
  lees: { id: '', email: '' },
  viewOnly: { id: '', email: '' },
  clientPaused: { id: '', email: '' },
  hiddenPaused: { id: '', email: '' },
};

describe("the Account's setting", () => {
  it('is off until someone switches it on', async () => {
    expect(ok(await rest(OWNER).call('reports.schedules.settings.get', {}), "Harbor's setting")).toEqual({ autoCreate: false, requesterId: null, version: 0 });
  });
});

describe("the whole Account's list", () => {
  beforeAll(async () => {
    const t = tag();
    fx.t = t;
    const make = async (d: Driver, where: string, local: string, shares: unknown[] = []) => {
      const email = `${local}.${t}@${where.toLowerCase()}-clinic.example`;
      const report = await reportIn(d, `${where} weekly figures ${t}`, shares);
      return { id: (await scheduleIn(d, report, { emails: [email] })).id, email };
    };
    fx.acme = await make(rest(OWNER, 'Acme'), 'Acme', 'office.manager');
    fx.birch = await make(rest(OWNER, 'Birch'), 'Birch', 'practice.lead');
    fx.cedar = await make(rest(OWNER, 'Cedar'), 'Cedar', 'front.desk');
    fx.lees = await make(rest('Lee', 'Birch'), 'Birch', 'lee.reports');
    const share = [{ userId: user('Lee'), access: 'view' }];
    fx.viewOnly = await make(rest('Birch Admin', 'Birch'), 'Birch', 'owner.digest', share);
    fx.clientPaused = await make(rest('Birch Admin', 'Birch'), 'Birch', 'month.end', share);
    fx.hiddenPaused = await make(rest('Birch Admin', 'Birch'), 'Birch', 'private.board');
    ok(await rest('Birch Admin', 'Birch').call('reports.schedules.update', { id: fx.clientPaused.id, paused: true }), "Birch's Admin pauses theirs");
    ok(await rest('Birch Admin', 'Birch').call('reports.schedules.update', { id: fx.hiddenPaused.id, paused: true }), "Birch's Admin pauses the unshared one");
  }, 120_000);

  it("Harbor's Owner sees each Sub-account's schedule with its Sub-account, report, sections, subject and the addresses it emails", async () => {
    const all = await listAll(rest(OWNER));
    const acme = all.find((s) => s.id === fx.acme.id);
    expect(acme, "Acme's schedule").toMatchObject({
      clientId: sub('Acme'),
      clientName: 'Acme',
      clientPaused: false,
      reportName: `Acme weekly figures ${fx.t}`,
      sections: ['New Contacts'],
      subject: `Your report: Acme weekly figures ${fx.t}`,
      recipientEmails: [fx.acme.email],
      access: 'owner',
      status: 'active',
      auto: false,
    });
    for (const s of [fx.birch, fx.cedar, fx.lees, fx.viewOnly, fx.clientPaused, fx.hiddenPaused]) expect(ids(all), 'every Sub-account schedule is listed to the Owner').toContain(s.id);
  });

  it('status keeps one status, and search finds a schedule by a recipient address in any case or by its Sub-account name', async () => {
    const paused = await listAll(rest(OWNER), { status: 'paused' });
    expect(paused.every((s) => s.status === 'paused'), 'only paused rows').toBe(true);
    expect(ids(paused)).toEqual(expect.arrayContaining([fx.clientPaused.id, fx.hiddenPaused.id]));
    expect(ids(paused)).not.toContain(fx.acme.id);
    const byAddress = await listAll(rest(OWNER), { search: fx.acme.email.toUpperCase() });
    expect(ids(byAddress)).toEqual([fx.acme.id]);
    const byPart = await listAll(rest(OWNER), { search: `office.manager.${fx.t}` });
    expect(ids(byPart)).toEqual([fx.acme.id]);
    const byName = await listAll(rest(OWNER), { search: 'cedar' });
    expect(ids(byName)).toContain(fx.cedar.id);
    expect(byName.every((s) => s.clientName === 'Cedar' || (s.recipientEmails ?? []).some((e) => e.includes('cedar'))), 'search keeps only matching rows').toBe(true);
    expect(await listAll(rest(OWNER), { search: `nobody.${fx.t}@nowhere.example` })).toEqual([]);
  });

  it("Kestrel's Owner lists none of Harbor's schedules, finds none of its recipients by search, and pauses each exactly as an id that names nothing", async () => {
    const kestrel = rest(KESTREL);
    const own = await scheduleIn(rest(KESTREL, 'Kestrel'), await reportIn(rest(KESTREL, 'Kestrel'), `Kestrel weekly ${fx.t}`), { emails: [`studio.${fx.t}@kestrel-studio.example`] });
    const theirs = await listAll(kestrel);
    expect(ids(theirs), "Kestrel's own is listed to it").toContain(own.id);
    const harbor = [fx.acme, fx.birch, fx.cedar, fx.lees, fx.viewOnly, fx.clientPaused, fx.hiddenPaused];
    expect(ids(theirs).filter((id) => harbor.some((s) => s.id === id)), "Harbor's in Kestrel's list").toEqual([]);
    for (const s of harbor) expect(await listAll(kestrel, { search: s.email }), `searching ${s.email}`).toEqual([]);
    for (const s of harbor) expect(JSON.stringify(theirs), `Harbor's ${s.email}`).not.toContain(s.email);
    expect(ids(await listAll(rest(OWNER))), "Kestrel's is not in Harbor's list").not.toContain(own.id);
    for (const tool of ['reports.schedules.pause', 'reports.schedules.resume']) {
      for (const [where, s] of [['Acme', fx.acme], ['Birch', fx.clientPaused]] as const) {
        const real = errorOf(await kestrel.call(tool, { clientId: sub(where), id: s.id }));
        const none = errorOf(await kestrel.call(tool, { clientId: sub(where), id: MISSING }));
        expect(real, `${tool} of Harbor's ${where} schedule by Kestrel`).toEqual(none);
        expect(real).toMatchObject({ code: 'not_found' });
      }
    }
    expect([await statusOf(fx.acme.id), await statusOf(fx.clientPaused.id)]).toEqual(['active', 'paused']);
  });

  it('wholeAccount is refused in a Sub-account, search is refused without it, and a page holds at most 100', async () => {
    expect(code(await rest(OWNER, 'Acme').call('reports.schedules.list', { wholeAccount: true })), 'wholeAccount from Acme').toBe('invalid_input');
    expect(code(await rest(OWNER, 'Acme').call('reports.schedules.list', { search: 'acme' })), 'search in Acme').toBe('invalid_input');
    expect(code(await rest(OWNER).call('reports.schedules.list', { wholeAccount: true, limit: 101 })), 'a page of 101').toBe('invalid_input');
  });

  it("Lee, reaching Birch and Cedar, lists his own and what Birch's Admin shared with him (view), never Acme's or an unshared one", async () => {
    const lee = await listAll(rest('Lee'));
    const byId = new Map(lee.map((s) => [s.id, s]));
    expect(byId.get(fx.lees.id)?.access, 'his own').toBe('owner');
    expect(byId.get(fx.viewOnly.id)?.access, 'shared to view').toBe('view');
    expect(byId.get(fx.clientPaused.id)?.access, 'shared to view, paused').toBe('view');
    for (const s of [fx.acme, fx.birch, fx.cedar, fx.hiddenPaused]) expect(byId.has(s.id), `not ${s.email}`).toBe(false);
    expect(lee.every((s) => s.clientId === sub('Birch') || s.clientId === sub('Cedar')), 'only Birch and Cedar').toBe(true);
    expect(await listAll(rest('Lee'), { search: fx.acme.email }), "searching Acme's recipient").toEqual([]);
  });
});

describe('pausing and resuming one', () => {
  it('over REST, the CLI and MCP, each pause pauses it once (again is kept), and each resume plans its next run', async () => {
    const drivers = [rest(OWNER), h.as(OWNER, { subAccount: null }).driver('cli'), h.assistant(OWNER, { subAccount: null }).driver('mcp')];
    for (const d of drivers) {
      const input = { clientId: sub('Acme'), id: fx.acme.id };
      expect(ok<Changed>(await d.call('reports.schedules.pause', input), `${d.surface} pause`), d.surface).toEqual({ paused: 1, resumed: 0, skipped: 0 });
      expect(await statusOf(fx.acme.id), `${d.surface} paused`).toBe('paused');
      expect(ok<Changed>(await d.call('reports.schedules.pause', input), `${d.surface} pause again`), `${d.surface} again`).toEqual({ paused: 0, resumed: 0, skipped: 0 });
      expect(ok<Changed>(await d.call('reports.schedules.resume', input), `${d.surface} resume`), d.surface).toEqual({ paused: 0, resumed: 1, skipped: 0 });
      const back = await row(fx.acme.id);
      expect(back.status, `${d.surface} resumed`).toBe('active');
      expect(back.next_run_at?.getTime() ?? 0, `${d.surface}: the next run is ahead`).toBeGreaterThan(h.clock.now());
    }
  });

  it('a schedule named under another Sub-account, or one outside the caller\'s reach, answers as an id that names nothing', async () => {
    const wrong = errorOf(await rest(OWNER).call('reports.schedules.pause', { clientId: sub('Cedar'), id: fx.acme.id }));
    expect(wrong, 'Acme\'s schedule named under Cedar').toEqual(errorOf(await rest(OWNER).call('reports.schedules.pause', { clientId: sub('Cedar'), id: MISSING })));
    expect(wrong).toMatchObject({ code: 'not_found' });
    const lee = errorOf(await rest('Lee').call('reports.schedules.pause', { clientId: sub('Acme'), id: fx.acme.id }));
    expect(lee, "Lee on Acme's").toEqual(errorOf(await rest('Lee').call('reports.schedules.pause', { clientId: sub('Acme'), id: MISSING })));
    expect(lee).toMatchObject({ code: 'not_found' });
    expect(await statusOf(fx.acme.id)).toBe('active');
  });

  it("Lee pausing one he may only view is forbidden, and one he cannot open is not found", async () => {
    expect(code(await rest('Lee').call('reports.schedules.pause', { clientId: sub('Birch'), id: fx.viewOnly.id })), 'view only').toBe('forbidden');
    expect(code(await rest('Lee').call('reports.schedules.resume', { clientId: sub('Birch'), id: fx.clientPaused.id })), 'view only, paused').toBe('forbidden');
    const hidden = errorOf(await rest('Lee').call('reports.schedules.pause', { clientId: sub('Birch'), id: fx.birch.id }));
    expect(hidden, "the Owner's unshared Birch schedule").toEqual(errorOf(await rest('Lee').call('reports.schedules.pause', { clientId: sub('Birch'), id: MISSING })));
    expect([await statusOf(fx.viewOnly.id), await statusOf(fx.clientPaused.id), await statusOf(fx.birch.id)]).toEqual(['active', 'paused', 'active']);
  });

  it("Lee pausing an already paused schedule whose report he cannot open answers ok (kept), not as an id that names nothing", async () => {
    const real = errorOf(await rest('Lee').call('reports.schedules.pause', { clientId: sub('Birch'), id: fx.hiddenPaused.id }));
    const none = errorOf(await rest('Lee').call('reports.schedules.pause', { clientId: sub('Birch'), id: MISSING }));
    expect(real).toEqual(none);
  });

  it("Lee resuming an active schedule whose report he cannot open answers ok (kept), not as an id that names nothing", async () => {
    const real = errorOf(await rest('Lee').call('reports.schedules.resume', { clientId: sub('Birch'), id: fx.birch.id }));
    const none = errorOf(await rest('Lee').call('reports.schedules.resume', { clientId: sub('Birch'), id: MISSING }));
    expect(real).toEqual(none);
  });
});

describe('pause all, then one undo', () => {
  it('nothing is sent while paused, the undo resumes every one in one entry, sends nothing late, and each sends at its next repeat', async () => {
    const t = tag();
    const a = { email: `bookings.${t}@acme-clinic.example`, id: '' };
    const b = { email: `owner.${t}@birch-clinic.example`, id: '' };
    a.id = (await scheduleIn(rest(OWNER, 'Acme'), await reportIn(rest(OWNER, 'Acme'), `Acme daily ${t}`), { emails: [a.email] })).id;
    b.id = (await scheduleIn(rest(OWNER, 'Birch'), await reportIn(rest(OWNER, 'Birch'), `Birch daily ${t}`), { emails: [b.email] })).id;
    const before = new Map<string, string>();
    for (const s of await listAll(rest(OWNER))) before.set(s.id, s.status);
    const ids0 = await h.pools.admin.query<{ id: string }>("SELECT id FROM activity_log WHERE action = 'reports.schedules.pause'");
    const paused = await rest(OWNER).call('reports.schedules.pause', { all: true });
    const out = ok<Changed>(paused, 'pause all');
    const entry = entryIdOf(paused, 'pause all');
    const ids1 = await h.pools.admin.query<{ id: string }>("SELECT id FROM activity_log WHERE action = 'reports.schedules.pause'");
    expect(ids1.rows.length - ids0.rows.length, 'one Activity log entry').toBe(1);
    const wereActive = [...before].filter(([, s]) => s === 'active').map(([id]) => id);
    expect(out.paused, 'every active one the Owner may change').toBe(wereActive.length);
    expect([await statusOf(a.id), await statusOf(b.id), await statusOf(fx.clientPaused.id)]).toEqual(['paused', 'paused', 'paused']);
    const lines = await h.pools.admin.query<{ record_id: string; sub_account_id: string | null }>('SELECT record_id, sub_account_id FROM activity_log_lines WHERE entry_id = $1', [entry]);
    expect(lines.rows.find((l) => l.record_id === a.id)?.sub_account_id, "Acme's line names Acme").toBe(sub('Acme'));
    expect(lines.rows.find((l) => l.record_id === b.id)?.sub_account_id, "Birch's line names Birch").toBe(sub('Birch'));
    const due = (await row(a.id)).next_run_at;
    await advanceTo(due);
    expect([mailTo(a.email).length, mailTo(b.email).length], 'nothing sent while paused').toEqual([0, 0]);
    const undone = await rest(OWNER).call('activity-log.undo', { entryId: entry });
    expect(code(undone), `the undo: ${why(undone)}`).toBe('ok');
    await h.engine?.settle();
    const after = new Map((await listAll(rest(OWNER))).map((s) => [s.id, s.status]));
    expect(wereActive.filter((id) => after.get(id) !== 'active'), 'every one paused by it is active again').toEqual([]);
    expect(after.get(fx.clientPaused.id), "the one Birch's Admin paused stays paused").toBe('paused');
    const next = (await row(a.id)).next_run_at;
    expect(next?.getTime() ?? 0, 'its next run moved past the one it missed').toBeGreaterThan(h.clock.now());
    await h.clock.advance(1_000);
    expect([mailTo(a.email).length, mailTo(b.email).length], 'no late report after the undo').toEqual([0, 0]);
    await advanceTo(next);
    expect((await runsOf(a.id)).map((r) => [r.outcome, r.sent, r.reason]), 'its one run').toEqual([['sent', 1, null]]);
    expect([mailTo(a.email).length, mailTo(b.email).length], 'each sends once at its next repeat').toEqual([1, 1]);
  });

  it('a pause undone before its run is due sends at that very run, in its Sub-account', async () => {
    const t = tag();
    const email = `reception.${t}@cedar-clinic.example`;
    const made = await scheduleIn(rest(OWNER, 'Cedar'), await reportIn(rest(OWNER, 'Cedar'), `Cedar daily ${t}`), { emails: [email] });
    const due = (await row(made.id)).next_run_at;
    const paused = await rest(OWNER).call('reports.schedules.pause', { clientId: sub('Cedar'), id: made.id });
    ok(await rest(OWNER).call('activity-log.undo', { entryId: entryIdOf(paused, 'pause one') }), 'the undo');
    const back = await row(made.id);
    expect([back.status, back.next_run_at?.toISOString()]).toEqual(['active', due?.toISOString()]);
    await advanceTo(due);
    expect((await runsOf(made.id)).map((r) => [r.outcome, r.sent, r.due_at.toISOString()])).toEqual([['sent', 1, due?.toISOString()]]);
    expect(mailTo(email).length, 'sent at its run').toBe(1);
  });
});

describe('a User reaching chosen Sub-accounts', () => {
  it("Lee's pause all pauses only his own; one he may only view is skipped and counted; resume all never resumes Birch's Admin's or the Owner's", async () => {
    const ownerPaused = await scheduleIn(rest(OWNER, 'Cedar'), await reportIn(rest(OWNER, 'Cedar'), `Cedar board pack ${fx.t}`), { emails: [`board.${fx.t}@cedar-clinic.example`] });
    ok(await rest(OWNER).call('reports.schedules.pause', { clientId: sub('Cedar'), id: ownerPaused.id }), 'the Owner pauses one in Cedar');
    const pausedAll = ok<Changed>(await rest('Lee').call('reports.schedules.pause', { all: true }), "Lee's pause all");
    expect(await statusOf(fx.lees.id), 'his own').toBe('paused');
    expect(pausedAll.paused, 'his own alone').toBe(1);
    expect(pausedAll.skipped, 'the one shared to view, active').toBeGreaterThanOrEqual(1);
    expect([await statusOf(fx.viewOnly.id), await statusOf(fx.acme.id), await statusOf(fx.birch.id), await statusOf(fx.cedar.id)], 'others untouched').toEqual(['active', 'active', 'active', 'active']);
    const resumed = ok<Changed>(await rest('Lee').call('reports.schedules.resume', { all: true }), "Lee's resume all");
    expect(resumed.resumed).toBe(1);
    expect(await statusOf(fx.lees.id)).toBe('active');
    expect([await statusOf(fx.clientPaused.id), await statusOf(fx.hiddenPaused.id), await statusOf(ownerPaused.id)], "Birch's Admin's and the Owner's stay paused").toEqual(['paused', 'paused', 'paused']);
  });

  it("Sam's assistant at Account scope (reaching Acme) pauses only his own Acme schedule; one signed in at Acme cannot use the Account's list", async () => {
    const t = tag();
    const sams = await scheduleIn(rest('Sam', 'Acme'), await reportIn(rest('Sam', 'Acme'), `Sam's leads ${t}`), { emails: [`sam.notes.${t}@acme-clinic.example`] });
    const assistant = h.assistant('Sam', { subAccount: null }).driver('mcp');
    const listed = await listAll(assistant);
    expect(ids(listed)).toContain(sams.id);
    expect(listed.every((s) => s.clientId === sub('Acme')), 'Acme only').toBe(true);
    expect(ids(listed)).not.toContain(fx.acme.id);
    const out = ok<Changed>(await assistant.call('reports.schedules.pause', { all: true }), "the assistant's pause all");
    expect(out.paused).toBe(1);
    expect([await statusOf(sams.id), await statusOf(fx.acme.id), await statusOf(fx.birch.id)]).toEqual(['paused', 'active', 'active']);
    const birch = errorOf(await assistant.call('reports.schedules.pause', { clientId: sub('Birch'), id: fx.birch.id }));
    expect(birch).toEqual(errorOf(await assistant.call('reports.schedules.pause', { clientId: sub('Birch'), id: MISSING })));
    ok(await assistant.call('reports.schedules.resume', { all: true }), "the assistant's resume all");
    expect(await statusOf(sams.id)).toBe('active');
    const inAcme = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    expect(code(await inAcme.call('reports.schedules.list', { wholeAccount: true })), 'an assistant whose Grant names Acme').not.toBe('ok');
    expect(code(await inAcme.call('reports.schedules.pause', { all: true }))).not.toBe('ok');
    expect(await statusOf(sams.id)).toBe('active');
  });
});

describe('a schedule waiting for a new owner', () => {
  it('is listed as needs-owner, refused by pause and resume, left by pause all and resume all, and taken over in its Sub-account', async () => {
    const t = tag();
    const email = `clinic.lead.${t}@cedar-clinic.example`;
    const made = await scheduleIn(rest('Lee', 'Cedar'), await reportIn(rest('Lee', 'Cedar'), `Lee's Cedar figures ${t}`), { emails: [email] });
    await asRole(h, 'Lee', { rights: { contacts: ['view'] } }, async () => {
      await advanceTo((await row(made.id)).next_run_at);
    });
    expect(await statusOf(made.id), 'its requester may no longer view Reporting').toBe('needs-owner');
    expect(mailTo(email)).toEqual([]);
    expect(ids(await listAll(rest(OWNER), { status: 'needs-owner' }))).toContain(made.id);
    for (const tool of ['reports.schedules.pause', 'reports.schedules.resume']) {
      expect(code(await rest(OWNER).call(tool, { clientId: sub('Cedar'), id: made.id })), tool).toBe('invalid_input');
    }
    const p = ok<Changed>(await rest(OWNER).call('reports.schedules.pause', { all: true }), 'pause all');
    expect(await statusOf(made.id)).toBe('needs-owner');
    ok(await rest(OWNER).call('reports.schedules.resume', { all: true }), 'resume all');
    expect(await statusOf(made.id)).toBe('needs-owner');
    expect(p.paused).toBeGreaterThan(0);
    ok(await rest(OWNER, 'Cedar').call('reports.schedules.update', { id: made.id, takeOver: true }), 'the Owner takes it over in Cedar');
    const back = await row(made.id);
    expect([back.status, back.requester_id]).toEqual(['active', user(OWNER)]);
    expect((await listAll(rest(OWNER), { search: email }))[0]?.status).toBe('active');
  });
});

describe('paused, trashed and handed-over Sub-accounts', () => {
  it("a paused Sub-account's schedule is listed as such and skipped by pause all; trashed it leaves the list, restored it comes back", async () => {
    const t = tag();
    const id = await newClient(`Larkspur Dental ${t}`);
    const email = `hello.${t}@larkspur-dental.example`;
    const made = await scheduleIn(await inNew(OWNER, id), await reportIn(await inNew(OWNER, id), `Larkspur weekly ${t}`), { emails: [email] });
    ok(await rest(OWNER).call('clients.pause', { id }), 'pausing Larkspur');
    try {
      const listed = (await listAll(rest(OWNER), { search: email }))[0];
      expect(listed?.clientPaused, 'listed as paused').toBe(true);
      const out = ok<Changed>(await rest(OWNER).call('reports.schedules.pause', { all: true }), 'pause all');
      expect(await statusOf(made.id), 'skipped').toBe('active');
      expect(out.skipped).toBeGreaterThanOrEqual(1);
      ok(await rest(OWNER).call('reports.schedules.resume', { all: true }), 'resume all');
    } finally {
      ok(await rest(OWNER).call('clients.resume', { id }), 'resuming Larkspur');
    }
    ok(await rest(OWNER).call('clients.delete', { id, confirmName: `Larkspur Dental ${t}` }), 'trashing Larkspur');
    expect(ids(await listAll(rest(OWNER))), 'in the trash').not.toContain(made.id);
    expect(ids(await listAll(rest(OWNER), { search: email })), 'by search').toEqual([]);
    const out = ok<Changed>(await rest(OWNER).call('reports.schedules.pause', { all: true }), 'pause all while trashed');
    expect(await statusOf(made.id), 'a trashed one is not paused').toBe('active');
    expect(out).toBeDefined();
    ok(await rest(OWNER).call('reports.schedules.resume', { all: true }), 'resume all');
    ok(await rest(OWNER).call('clients.restore', { id }), 'restoring Larkspur');
    expect(ids(await listAll(rest(OWNER), { search: email })), 'back in the list').toEqual([made.id]);
  });

  it("a Sub-account handed to Kestrel leaves Harbor's list, and Kestrel's list names no Harbor staff address", async () => {
    const t = tag();
    const name = `Wren Bakery ${t}`;
    const id = await newClient(name);
    const outside = `orders.${t}@wren-bakery.example`;
    const made = await scheduleIn(await inNew(OWNER, id), await reportIn(await inNew(OWNER, id), `Wren weekly ${t}`), { emails: [outside], userIds: [user(OWNER)] });
    const before = (await listAll(rest(OWNER), { search: outside }))[0];
    expect(before?.recipientEmails, 'the Owner and the outside address').toHaveLength(2);
    const offer = ok<{ id: string }>(await rest(OWNER).call('handovers.start', { subAccountId: id, toAccountId: h.world.account('Kestrel').id }), 'Harbor offers Wren');
    ok(await rest(KESTREL).call('handovers.accept', { id: offer.id }), 'Kestrel accepts Wren');
    expect(ids(await listAll(rest(OWNER))), "Harbor's list").not.toContain(made.id);
    const kestrel = await listAll(rest(KESTREL));
    expect(kestrel.find((s) => s.id === made.id)?.recipientEmails, "Wren's schedule is Kestrel's now, to its outside address").toContain(outside);
    const ownerEmail = (await h.pools.admin.query<{ email: string }>('SELECT email FROM users WHERE id = $1 AND account_id = $2', [user(OWNER), h.world.account('Harbor').id])).rows[0]?.email ?? 'none';
    expect(JSON.stringify(kestrel).toLowerCase(), "Harbor's Owner's address in Kestrel's list").not.toContain(ownerEmail.toLowerCase());
    expect(await listAll(rest(KESTREL), { search: ownerEmail })).toEqual([]);
  });

  it('a Sub-account handed from Kestrel to Harbor, with the setting on, gets no weekly schedule; one Harbor makes then does', async () => {
    ok(await setAuto(true), 'switching it on');
    const t = tag();
    const made = ok<{ id: string }>(await rest(KESTREL).call('clients.create', { name: `Marlow Florist ${t}`, timeZone: 'Europe/London' }), "Kestrel's Sub-account");
    const offer = ok<{ id: string }>(await rest(KESTREL).call('handovers.start', { subAccountId: made.id, toAccountId: h.world.account('Harbor').id }), 'Kestrel offers it');
    ok(await rest(OWNER).call('handovers.accept', { id: offer.id }), 'Harbor accepts it');
    const control = await newClient(`Ashby Optics ${t}`);
    expect((await autoIn(control)).length, 'a Sub-account Harbor makes gets one').toBe(1);
    expect(await autoIn(made.id), 'the handed-over one').toEqual([]);
    ok(await setAuto(false), 'switching it off');
  });
});

describe("a new Sub-account's weekly schedule", () => {
  it('is off by default: a new Sub-account gets none, and Kestrel keeps its own setting', async () => {
    expect(ok<{ autoCreate: boolean }>(await rest(KESTREL).call('reports.schedules.settings.get', {}), "Kestrel's").autoCreate).toBe(false);
    const t = tag();
    const off = await newClient(`Hollis Pilates ${t}`);
    await h.engine?.settle();
    ok(await setAuto(true), 'on');
    const on = await newClient(`Hollis Yoga ${t}`);
    const kestrel = ok<{ id: string }>(await rest(KESTREL).call('clients.create', { name: `Kestrel Barbers ${t}`, timeZone: 'Europe/London' }), "Kestrel's").id;
    expect((await autoIn(on)).length, 'switched on: one').toBe(1);
    expect(await autoIn(off), 'made while off').toEqual([]);
    expect(await autoIn(kestrel), "Kestrel's, whose setting is off").toEqual([]);
    expect(code(await rest('Sam').call('reports.schedules.settings.update', { autoCreate: false })), 'Sam may not manage the setting').toBe('forbidden');
    expect(code(await rest(OWNER, 'Acme').call('reports.schedules.settings.update', { autoCreate: false })), 'from a Sub-account').not.toBe('ok');
  });

  describe('switched on while the job for a Sub-account made while off waits in the outbox', () => {
    let madeWhileOff = '';
    beforeAll(async () => {
      ok(await setAuto(false, ADMIN), 'off');
      if (!h.engine) throw new Error('no engine');
      await h.engine.relay.stop();
      try {
        madeWhileOff = await newClient(`Kittering Chiropractic ${tag()}`);
        ok(await setAuto(true, ADMIN), 'on again, before the clients.created job has run');
      } finally {
        await h.engine.relay.start();
      }
      const control = await newClient(`Kittering Osteopathy ${tag()}`);
      if ((await autoIn(control)).length !== 1) throw new Error('the Sub-account made while on got no schedule');
    });

    it('a Sub-account made while the setting was off gets a weekly schedule when the setting is switched on before its clients.created job runs', async () => {
      expect(await autoIn(madeWhileOff)).toEqual([]);
    });
  });

  it("names the library's attribution report, every Monday at 08:00, to the Owner and Admins at each run, under its Brand, made once, run as whoever switched it on", async () => {
    ok(await setAuto(true, ADMIN), 'on, by Harbor\'s Admin');
    const t = tag();
    const id = await newClient(`Penrose Vets ${t}`);
    const made = await autoIn(id);
    expect(made).toHaveLength(1);
    const s = made[0];
    expect(s?.rule).toMatchObject({ rule: 'FREQ=WEEKLY;BYDAY=MO', startsAt: '08:00' });
    expect(s?.recipients).toEqual({ userIds: [], emails: [], admins: true });
    expect([s?.requester_id, s?.by_account, s?.status]).toEqual([user(ADMIN), true, 'active']);
    const listed = (await listAll(rest(OWNER), { search: `Penrose Vets ${t}` }))[0];
    expect(listed).toMatchObject({ reportName: 'Weekly leads and revenue', subject: 'Your report: Weekly leads and revenue', auto: true, recipientEmails: [] });
    expect(listed?.sections?.length ?? 0).toBeGreaterThan(0);
  });

  describe('in a Sub-account far from UTC', () => {
    let sydney: { rule: Listed['rule'] } | undefined;
    beforeAll(async () => {
      const id = await newClient(`Bondi Physio ${tag()}`, { timeZone: 'Australia/Sydney' });
      sydney = (await autoIn(id))[0];
      const zone = ok<{ value: unknown }>(await (await inNew(OWNER, id)).call('settings.get', { key: 'general.time-zone' }), 'its time zone');
      if (zone.value !== 'Australia/Sydney') throw new Error(`the Sub-account's time zone reads ${JSON.stringify(zone.value)}`);
    });

    it('it has one, at 08:00 on Mondays', () => {
      expect(sydney?.rule).toMatchObject({ rule: 'FREQ=WEEKLY;BYDAY=MO', startsAt: '08:00' });
    });

    it("a Sub-account made in Australia/Sydney (settings.get general.time-zone answers so) gets its weekly schedule at 08:00 UTC, not 08:00 in Sydney", () => {
      expect(sydney?.rule.timeZone).toBe('Australia/Sydney');
    });
  });

  it('a Sub-account made from a Snapshot gets one', async () => {
    const t = tag();
    const tagMade = ok<{ id: string }>(await rest(OWNER, 'Cedar').call('tags.create', { name: `new-patient-${t}` }), "Cedar's tag");
    const snap = ok<{ id: string }>(await rest(OWNER).call('snapshots.create', { name: `Clinic setup ${t}`, fromSubAccountId: sub('Cedar'), items: [{ kind: 'tag', id: tagMade.id }] }), 'a Snapshot');
    const id = await newClient(`Elmwood Clinic ${t}`, { snapshotId: snap.id });
    expect((await autoIn(id)).length).toBe(1);
  });

  it('a paid sign-up gets one', async () => {
    const { account } = ok<{ account: { id: string } }>(await rest(OWNER).call('payments.accounts.connect', { provider: 'fake' }), "connecting Harbor's Payment account");
    const deliver = async (paymentAccountId: string, event: { type: string; data: Record<string, unknown> }) => {
      const payload = JSON.stringify({ id: `evt_${newId()}`, type: event.type, data: event.data });
      const signature = createHmac('sha256', FAKE_SECRET).update(payload).digest('hex');
      const out = await h.anonymous(HARBOR_DIGITAL).driver('rest').call('payments.events.receive', { provider: 'fake', paymentAccountId, payload, signature });
      expect(out.ok, `${event.type}: ${why(out)}`).toBe(true);
    };
    await deliver(account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } });
    ok(await rest(OWNER).call('brands.payment-account.set', { brandId: h.world.brand(HARBOR_DIGITAL).id, paymentAccountId: account.id }), 'Harbor Digital sells through it');
    const plan = ok<{ id: string }>(
      await rest(OWNER).call('client-plans.create', { brandId: h.world.brand(HARBOR_DIGITAL).id, name: `Growth ${tag()}`, price: { amountMicros: 99_000_000, currency: 'USD' }, interval: 'month', approveSignups: false }),
      'a Client plan',
    );
    const t = tag();
    const name = `Juniper Cafe ${t}`;
    const checkout = ok<{ checkoutId: string; paymentAccountId: string; amountDue: { amountMicros: number; currency: string } }>(
      await h.anonymous(HARBOR_DIGITAL).driver('rest').call('client-plans.checkout', { clientPlanId: plan.id, businessName: name, email: `owner.${t}@juniper-cafe.example` }),
      'a visitor checks out',
    );
    await deliver(checkout.paymentAccountId, { type: 'payment.succeeded', data: { paymentId: `pay_${t}`, amountMicros: checkout.amountDue.amountMicros, currency: checkout.amountDue.currency, checkoutId: checkout.checkoutId } });
    await h.clock.advance(2_000);
    const made = (await h.pools.admin.query<{ id: string }>('SELECT id FROM sub_accounts WHERE name = $1', [name])).rows[0]?.id;
    expect(made, 'the sign-up made its Sub-account').toBeDefined();
    expect((await autoIn(made ?? MISSING)).length, 'its weekly schedule').toBe(1);
  });

  it('switched off it makes none; one undo switches it on again with its runner as before', async () => {
    const offing = await setAuto(false, OWNER);
    const entry = entryIdOf(offing, 'switching it off');
    const t = tag();
    const off = await newClient(`Quarry Fitness ${t}`);
    await h.engine?.settle();
    ok(await rest(OWNER).call('activity-log.undo', { entryId: entry }), 'the undo');
    const settings = ok<{ autoCreate: boolean; requesterId: string | null }>(await rest(OWNER).call('reports.schedules.settings.get', {}), 'the setting');
    expect([settings.autoCreate, settings.requesterId]).toEqual([true, user(ADMIN)]);
    const on = await newClient(`Quarry Climbing ${t}`);
    expect((await autoIn(on)).map((s) => s.requester_id)).toEqual([user(ADMIN)]);
    expect(await autoIn(off)).toEqual([]);
  });

  it("runs as the Account's Owner when whoever switched it on does not reach the new Sub-account", async () => {
    await asRole(h, 'Lee', { rights: { reporting: REPORTING_ALL, clients: ['view'], contacts: ['view'] } }, async () => {
      ok(await setAuto(true, 'Lee'), 'Lee switches it on');
    });
    try {
      const id = await newClient(`Fairlight Dental ${tag()}`);
      expect((await autoIn(id)).map((s) => s.requester_id), 'outside Lee\'s reach').toEqual([user(OWNER)]);
    } finally {
      ok(await setAuto(true, ADMIN), "Harbor's Admin switches it on again");
    }
  });

  it("with no Owner or Admin its run is skipped saying so; an invited Admin gets nothing until they accept, then the report goes under the Sub-account's Brand", async () => {
    const t = tag();
    const brand = ok<{ id: string; name: string }>(await rest(OWNER).call('brands.create', { name: `Saltmarsh Creative ${t}` }), 'a second Brand');
    const id = await newClient(`Tidewater Dental ${t}`, { brandId: brand.id, timeZone: 'Europe/London' });
    const weekly = (await autoIn(id))[0];
    if (!weekly) throw new Error('no weekly schedule');
    const daily = await scheduleIn(await inNew(OWNER, id), await reportIn(await inNew(OWNER, id), `Tidewater daily ${t}`), { admins: true });
    const firstDaily = (await row(daily.id)).next_run_at;
    await advanceTo(firstDaily);
    expect((await runsOf(daily.id)).map((r) => [r.outcome, r.reason]), 'no one yet').toEqual([['skipped', 'This Sub-account has no Owner or Admin with an email yet.']]);
    const invitee = `practice.manager.${t}@tidewater-dental.example`;
    ok(await (await inNew(OWNER, id)).call('users.invite', { email: invitee, role: { builtIn: 'admin' } }), 'inviting an Admin');
    const link = await inviteLink(invitee);
    expect(link, 'the invitation').not.toBeNull();
    expect((await listAll(rest(OWNER), { search: `Tidewater Dental ${t}` })).flatMap((s) => s.recipientEmails ?? []), 'an invitation waiting').toEqual([]);
    await advanceTo((await row(daily.id)).next_run_at);
    expect((await runsOf(daily.id)).map((r) => r.outcome), 'still no one while invited').toEqual(['skipped', 'skipped']);
    expect(mailTo(invitee).filter((m) => m.subject.startsWith('Your report')), 'nothing to the invitee').toEqual([]);
    const accepted = await signIn(h).acceptInvitation(link ?? '', newPassword());
    expect(accepted.status, `accepting: ${accepted.text.slice(0, 200)}`).toBeLessThan(400);
    const listed = await listAll(rest(OWNER), { search: invitee });
    expect(listed.map((s) => s.id).sort(), 'both now name the Admin').toEqual([weekly.id, daily.id].sort());
    await advanceTo((await row(weekly.id)).next_run_at);
    const reports = mailTo(invitee).filter((m) => m.subject === 'Your report: Weekly leads and revenue');
    expect(reports, 'the weekly report').toHaveLength(1);
    expect(reports[0]?.fromName, "under the Sub-account's Brand").toBe(brand.name);
    expect((await runsOf(weekly.id)).at(-1)?.outcome).toBe('sent');
  });
});

describe('`admins` recipients', () => {
  it("are refused on an Account schedule, created or changed, and name a Sub-account's Owner and Admins on its own", async () => {
    const t = tag();
    const report = await reportIn(rest(OWNER), `Portfolio ${t}`);
    const rollup = await rest(OWNER).call('reports.schedules.create', { reportId: report, rule: dailyRule(), recipients: { userIds: [], emails: [], admins: true }, clientIds: [sub('Acme')] });
    expect(code(rollup), why(rollup)).toBe('invalid_input');
    expect(rollup.ok ? [] : (rollup.error.fields ?? []).map((f) => f.path)).toContain('recipients.admins');
    const made = ok<{ id: string }>(
      await rest(OWNER).call('reports.schedules.create', { reportId: report, rule: dailyRule(), recipients: { userIds: [], emails: [`partners.${t}@harbor-digital.example`] }, clientIds: [sub('Acme')] }),
      'a rollup',
    );
    const changed = await rest(OWNER).call('reports.schedules.update', { id: made.id, recipients: { userIds: [], emails: [], admins: true } });
    expect(code(changed), why(changed)).toBe('invalid_input');
    const own = await scheduleIn(rest(OWNER, 'Acme'), await reportIn(rest(OWNER, 'Acme'), `Acme to its Admins ${t}`), { admins: true });
    const emails = (await h.pools.admin.query<{ email: string }>('SELECT lower(email) AS email FROM users WHERE id = ANY ($1::uuid[]) ORDER BY 1', [[user('Acme Owner'), user('Acme Admin')]])).rows.map((r) => r.email);
    const listed = (await listAll(rest(OWNER))).find((s) => s.id === own.id);
    expect([...(listed?.recipientEmails ?? [])].sort()).toEqual(emails);
  });
});

describe('paging', () => {
  it('pages past 100 by cursor, every schedule once', async () => {
    const t = tag();
    const report = await reportIn(rest(OWNER, 'Cedar'), `Cedar locations ${t}`);
    const rule = { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'UTC', startsOn: '2031-01-06', startsAt: '08:00' };
    const made: string[] = [];
    for (let i = 0; i < 103; i++) made.push((await scheduleIn(rest(OWNER, 'Cedar'), report, { emails: [`location${i}.${t}@cedar-clinic.example`] }, rule)).id);
    const first = ok<{ schedules: Listed[]; cursor: string | null }>(await rest(OWNER).call('reports.schedules.list', { wholeAccount: true, search: t, limit: 100 }), 'page one');
    expect(first.schedules).toHaveLength(100);
    expect(first.cursor).not.toBeNull();
    const second = ok<{ schedules: Listed[]; cursor: string | null }>(await rest(OWNER).call('reports.schedules.list', { wholeAccount: true, search: t, limit: 100, cursor: first.cursor ?? '0' }), 'page two');
    expect(second.cursor).toBeNull();
    const seen = [...ids(first.schedules), ...ids(second.schedules)];
    expect(new Set(seen).size, 'no repeats').toBe(seen.length);
    expect(seen.sort()).toEqual([...made].sort());
    const defaultPage = ok<{ schedules: Listed[] }>(await rest(OWNER).call('reports.schedules.list', { wholeAccount: true, search: t }), 'the default page');
    expect(defaultPage.schedules).toHaveLength(50);
  });
});
