// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ROLE_ACTIONS } from '@mados/tools';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { withEmptyWallet } from '../src/modules/wallet.ts';
import { book, calendar, freshDay, resource, roomCalendar, unique } from './attack-calendars.ts';
import { OWNER, code, ok, rest } from './attack-records.ts';
import { draft, key, live, manual, must, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const WALLET_RETRY_MS = 10 * 60_000;

const owner = (subAccount = 'Acme') => rest(h, OWNER, subAccount);
const internals = (since: number) => h.unexpectedErrors.slice(since).map((e) => `${e.tool}: ${String(e.error)}`);

interface Entry {
  stepId: string | null;
  outcome: string;
  branch: string | null;
  reason: string | null;
  input: unknown;
  output: unknown;
}

interface Enrollment {
  id: string;
  status: string;
  waitingOn: { kind: string; until: string | null; reason?: string | null } | null;
  log: Entry[];
}

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<{ id: string; email: string }> {
  const email = `${firstName}.${lastName}.${key('p')}@example.com`.toLowerCase();
  const id = ok<{ id: string }>(await owner(subAccount).call('contacts.create', { firstName, lastName, email, ...extra }), `adding ${firstName} ${lastName}`).id;
  return { id, email };
}

async function settled(id: string, d: Driver = owner()): Promise<Enrollment> {
  let e: Enrollment | null = null;
  for (let i = 0; i < 60; i++) {
    await h.engine?.settle();
    e = ok<Enrollment>(await d.call('workflows.enrollments.get', { id }), 'reading the Enrollment');
    if (e.status !== 'active' || e.waitingOn !== null) break;
    await pause(250);
  }
  must(e !== null, 'no Enrollment read');
  return e;
}

async function enrolled(workflowId: string, contactId: string): Promise<Enrollment> {
  const out = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId, recordIds: [contactId] }), 'enrolling');
  const id = out.enrollments[0]?.id;
  must(id !== undefined, 'no Enrollment made');
  return settled(id);
}

const entryOf = (e: Enrollment | undefined, step: Step): Entry | undefined => e?.log.filter((x) => x.stepId === step.id).at(-1);
const urlOf = (entry: Entry | undefined): string => {
  const url = (entry?.output as { url?: unknown } | null | undefined)?.url;
  return typeof url === 'string' ? url : '';
};
const shown = (e: Enrollment) => JSON.stringify(e.log.map((x) => [x.stepId, x.outcome, x.branch, x.reason]));

async function notesOn(recordId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ body: string }>(
    'SELECT n.body FROM record_notes n JOIN record_note_records r ON r.account_id = n.account_id AND r.note_id = n.id WHERE r.record_id = $1 AND n.deleted_at IS NULL ORDER BY n.created_at',
    [recordId],
  );
  return rows.map((r) => r.body);
}

async function asKim<T>(rights: Record<string, readonly string[]>, hiddenFields: string[], fn: (roleId: string) => Promise<T>): Promise<T> {
  const ownerTenant = await h.tenant(OWNER, null);
  const made = await h.roles.create(ownerTenant, { name: unique('Front desk'), rights: Object.fromEntries(Object.entries(rights).map(([m, a]) => [m, [...a]])), hiddenFields });
  const roleId = made.id;
  must(typeof roleId === 'string', 'the Role has no id');
  await h.roles.assign(ownerTenant, h.world.user('Kim').id, { roleId });
  try {
    return await fn(roleId);
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), h.world.user('Kim').id, { builtIn: 'user' });
  }
}

describe('One-time booking link', () => {
  it("the link a workflow makes is whole on the Brand's app host, in the step's log and in the note a later step writes with it", async () => {
    const errors = h.unexpectedErrors.length;
    const theme = ok<{ appHost: string }>(await owner().call('brands.theme.get', {}), "reading Acme's Brand");
    must(theme.appHost !== '', 'guard: the Brand has an app host');
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental cleaning') }, 'Europe/London');
    const link: Step = { id: key('link'), kind: 'tool', tool: 'calendars.links.create', input: { calendarId: cal.id, contactId: '{{record.id}}' } };
    const note: Step = { id: key('note'), kind: 'note', body: `Book your cleaning here: {{steps.${link.id}.url}}` };
    const wf = await live(h, manual([link, note]));
    const rosa = await person('Rosa', 'Delgado');
    const e = await enrolled(wf.id, rosa.id);
    const url = urlOf(entryOf(e, link));
    const whole = new RegExp(`^https://${theme.appHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/book/[^/?#\\s]+$`);
    expect({ status: e.status, link: entryOf(e, link)?.outcome, note: entryOf(e, note)?.outcome }, shown(e)).toEqual({ status: 'finished', link: 'done', note: 'done' });
    expect(url, "the link's url in the step's log").toMatch(whole);
    expect(await notesOn(rosa.id), 'the note sends the whole link').toEqual([`Book your cleaning here: ${url}`]);
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);
});

describe('Log an outside call: a time written with no zone', () => {
  async function logged(times: string[], contactId: string, settings: Record<string, unknown> = {}): Promise<{ e: Enrollment; at: (string | null)[]; started: unknown[] }> {
    const steps: Step[] = times.map((at) => ({ id: key('call'), kind: 'log-call', direction: 'outbound', at, durationSeconds: 300, note: 'Called about the crown fitting' }));
    const wf = await live(h, manual(steps, settings));
    const e = await enrolled(wf.id, contactId);
    return {
      e,
      at: steps.map((s) => (entryOf(e, s)?.input as { at?: string } | null)?.at ?? null),
      started: steps.map((s) => (entryOf(e, s)?.output as { startedAt?: unknown } | null)?.startedAt ?? null),
    };
  }

  it("in the Contact's zone (London): either side of the March 2027 change, an hour the clocks skip read as far past the change as written, and an hour they repeat read as its first", async () => {
    const errors = h.unexpectedErrors.length;
    const rosa = await person('Rosa', 'Delgado', { timeZone: 'Europe/London' });
    const { e, at, started } = await logged(['2027-03-27 09:00', '2027-03-28 01:30', '2027-03-29 09:00', '2027-10-31 01:30', '10/31/2027 1:30 AM', '2027-10-31T01:30:00Z'], rosa.id);
    expect({ status: e.status, outcomes: e.log.filter((x) => x.stepId !== null).map((x) => x.outcome) }, shown(e)).toEqual({ status: 'finished', outcomes: ['done', 'done', 'done', 'done', 'done', 'done'] });
    expect(at).toEqual([
      '2027-03-27T09:00:00.000Z',
      '2027-03-28T01:30:00.000Z',
      '2027-03-29T08:00:00.000Z',
      '2027-10-31T00:30:00.000Z',
      '2027-10-31T00:30:00.000Z',
      '2027-10-31T01:30:00.000Z',
    ]);
    expect(
      started.map((s) => (typeof s === 'string' ? new Date(s).toISOString() : s)),
      'the calls as calls.log kept them',
    ).toEqual(at);
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);

  it("in the workflow's own zone (New York) for a Contact who lives in London, and in Acme's zone for a Contact with none", async () => {
    const ben = await person('Ben', 'Ashworth', { timeZone: 'Europe/London' });
    const named = await logged(['2027-03-14 02:30', '2027-11-07 01:30'], ben.id, { timeZone: 'America/New_York' });
    expect(named.at, shown(named.e)).toEqual(['2027-03-14T07:30:00.000Z', '2027-11-07T05:30:00.000Z']);
    const before = ok<{ value: unknown }>(await owner().call('settings.get', { key: 'general.time-zone' }), "reading Acme's time zone").value;
    ok(await owner().call('settings.general.set', { key: 'general.time-zone', value: 'America/New_York' }), 'putting Acme on New York time');
    try {
      const nora = await person('Nora', 'Whitlock');
      const own = ok<{ timeZone: string | null }>(await owner().call('contacts.get', { id: nora.id }), 'reading Nora');
      expect(own.timeZone ?? null, 'guard: Nora has no zone of her own').toBeNull();
      const plain = await logged(['2027-11-07 01:30', '2027-07-01 09:00'], nora.id);
      expect(plain.at, shown(plain.e)).toEqual(['2027-11-07T05:30:00.000Z', '2027-07-01T13:00:00.000Z']);
    } finally {
      ok(await owner().call('settings.general.set', { key: 'general.time-zone', value: typeof before === 'string' ? before : 'UTC' }), "putting Acme's zone back");
    }
  }, 3 * 60_000);

  it('a time no clock shows, words, a date alone or a length that is no number skips the step in words, logs no call, and the run goes on', async () => {
    const lena = await person('Lena', 'Okafor', { timeZone: 'Europe/London' });
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ at: '2027-02-29 10:00' }, /not a real date or time/],
      [{ at: '2027-03-28 24:00' }, /not a real date or time/],
      [{ at: 'next Tuesday at ten' }, /not a date and time in the workflow's zone/],
      [{ at: '2027-03-28' }, /a date with no time/],
      [{ durationSeconds: 'about five minutes' }, /not a number of seconds/],
      [{ durationSeconds: '-30' }, /not a number of seconds/],
    ];
    const steps: Step[] = bad.map(([fields]) => ({ id: key('call'), kind: 'log-call', direction: 'inbound', durationSeconds: 60, ...fields }));
    const after: Step = { id: key('tag'), kind: 'tags', action: 'add', tags: ['call-checked'] };
    const wf = await live(h, manual([...steps, after]));
    const e = await enrolled(wf.id, lena.id);
    expect({ status: e.status, outcomes: steps.map((s) => entryOf(e, s)?.outcome), after: entryOf(e, after)?.outcome }, shown(e)).toEqual({
      status: 'finished',
      outcomes: steps.map(() => 'skipped'),
      after: 'done',
    });
    for (const [n, [fields, words]] of bad.entries()) {
      const step = steps[n];
      must(step !== undefined, 'a step for each time');
      expect(entryOf(e, step)?.reason ?? '', JSON.stringify(fields)).toMatch(words);
    }
    const listed = ok<{ conversations: unknown[] }>(await owner().call('conversations.list', { filter: { contactId: lena.id } }), "listing Lena's conversations");
    expect(listed.conversations, 'no call was logged on Lena').toEqual([]);
  }, 3 * 60_000);
});

interface Pipeline {
  id: string;
  stages: { id: string }[];
}

async function pipeline(name: string, subAccount = 'Acme'): Promise<Pipeline> {
  return ok<Pipeline>(await owner(subAccount).call('pipelines.create', { name: unique(name), stages: [{ name: 'Consultation' }, { name: 'Treatment booked' }] }), `the pipeline ${name}`);
}

async function opportunity(p: Pipeline, contactId: string, name: string, extra: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<string> {
  const input = { name, pipelineId: p.id, stageId: p.stages[0]?.id, contactId, ...extra };
  return ok<{ id: string }>(await owner(subAccount).call('opportunities.create', input), `the Opportunity ${name}`).id;
}

describe('Find opportunity', () => {
  it("its log keeps only the Opportunity's id, name, pipeline, stage and status: a Role hiding its value and close date sees neither, nor does the Owner", async () => {
    const p = await pipeline('Implants');
    const rosa = await person('Rosa', 'Delgado');
    const found = await opportunity(p, rosa.id, 'Rosa Delgado implant plan', { value: { amount: 7342.19 }, expectedCloseDate: '2027-04-16' });
    const note: Step = { id: key('note'), kind: 'note', body: 'Open plan on file', next: null };
    const find: Step = { id: key('find'), kind: 'find-opportunity', pipelineId: p.id, status: 'open', branches: [{ id: 'found', next: note.id }, { id: 'none', next: null }] };
    const wf = await live(h, manual([find, note]));
    const e = await enrolled(wf.id, rosa.id);
    expect({ branch: entryOf(e, find)?.branch, note: entryOf(e, note)?.outcome }, shown(e)).toEqual({ branch: 'found', note: 'done' });
    expect(entryOf(e, find)?.output, "the Owner's read").toEqual({ id: found, name: 'Rosa Delgado implant plan', pipelineId: p.id, stageId: p.stages[0]?.id, status: 'open' });
    const all = { contacts: ROLE_ACTIONS, notes: ROLE_ACTIONS, workflows: ROLE_ACTIONS, opportunities: ROLE_ACTIONS };
    const seen = await asKim(all, ['value', 'expectedCloseDate'], async () => {
      const kim = rest(h, 'Kim');
      const read = await settled(e.id, kim);
      const logs = ok<unknown>(await kim.call('workflows.logs.list', { workflowId: wf.id }), "reading the workflow's logs as Kim");
      return { keys: Object.keys((entryOf(read, find)?.output as Record<string, unknown> | null) ?? {}).sort(), text: `${JSON.stringify(read)} ${JSON.stringify(logs)}` };
    });
    expect(seen.keys, "Kim's read").toEqual(['id', 'name', 'pipelineId', 'stageId', 'status']);
    expect({ value: /7342\.19|7,342\.19|7342190000/.test(seen.text), closes: seen.text.includes('2027-04-16') }, 'nothing of the value or the close date in what Kim reads').toEqual({ value: false, closes: false });
  }, 3 * 60_000);

  it("never finds another Sub-account's Opportunity: Birch's Contact of the same email has one, Acme's has none, so the step goes on by none", async () => {
    const birchP = await pipeline('Orthodontics', 'Birch');
    const email = `marcus.bell.${key('m').toLowerCase()}@example.com`;
    const marcus = ok<{ id: string }>(await owner().call('contacts.create', { firstName: 'Marcus', lastName: 'Bell', email }), 'Marcus in Acme').id;
    const twin = ok<{ id: string }>(await owner('Birch').call('contacts.create', { firstName: 'Marcus', lastName: 'Bell', email }), 'Marcus in Birch').id;
    const theirs = await opportunity(birchP, twin, 'Marcus Bell aligners', {}, 'Birch');
    const none: Step = { id: key('tag'), kind: 'tags', action: 'add', tags: ['no-open-plan'], next: null };
    const find: Step = { id: key('find'), kind: 'find-opportunity', status: 'any', branches: [{ id: 'found', next: null }, { id: 'none', next: none.id }] };
    const wf = await live(h, manual([find, none]));
    const e = await enrolled(wf.id, marcus);
    expect({ branch: entryOf(e, find)?.branch, output: entryOf(e, find)?.output ?? null, tagged: entryOf(e, none)?.outcome }, shown(e)).toEqual({ branch: 'none', output: null, tagged: 'done' });
    expect(JSON.stringify(e), "nothing of Birch's Opportunity in Acme's run").not.toContain(theirs);
    const naming: Step = { id: key('find'), kind: 'find-opportunity', pipelineId: birchP.id, status: 'any', branches: [{ id: 'found', next: null }, { id: 'none', next: null }] };
    const wf2 = await draft(h, manual([naming]));
    const out = await owner().call('workflows.publish', { id: wf2.id });
    expect(code(out), `publishing a step on Birch's pipeline: ${JSON.stringify(out).slice(0, 400)}`).not.toBe('ok');
  }, 3 * 60_000);
});

describe("Add appointment note: the trigger's appointment", () => {
  interface Hook {
    id: string;
    url: string;
  }

  async function fromHook(steps: Step[]): Promise<Hook> {
    const linked = steps.map((s, i) => ({ ...s, next: steps[i + 1]?.id ?? null }));
    const trigger = { id: key('t'), kind: 'inbound-webhook', options: { mapping: { email: 'email' }, keep: ['bookingId'], mayAddContacts: false, requireSignature: false }, filter: null, start: linked[0]?.id ?? null };
    const wf = await live(h, { format: 1, triggers: [trigger], steps: linked, settings: {} });
    const read = ok<{ inboundWebhooks: { url: string | null }[] }>(await owner().call('workflows.get', { id: wf.id }), 'reading it');
    const url = read.inboundWebhooks[0]?.url;
    must(typeof url === 'string', 'no inbound webhook address');
    return { id: wf.id, url };
  }

  async function post(hook: Hook, payload: Record<string, unknown>): Promise<void> {
    const sent = await h.fetch(hook.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    expect(sent.status, 'guard: the webhook takes the request').toBeLessThan(300);
  }

  async function runOf(workflowId: string, contactId: string): Promise<Enrollment | undefined> {
    for (let i = 0; i < 60; i++) {
      await h.engine?.settle();
      const { rows } = await h.pools.admin.query<{ id: string; status: string }>('SELECT id, status FROM workflow_enrollments WHERE workflow_id = $1 AND record_id = $2 AND NOT test', [workflowId, contactId]);
      const row = rows[0];
      if (row && row.status !== 'active') return settled(row.id);
      await pause(250);
    }
    return undefined;
  }

  it("notes the enrolled Contact's own appointment; one naming another Contact's appointment, or an appointment of Birch, is skipped and noted nowhere", async () => {
    const errors = h.unexpectedErrors.length;
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental check-up'), timeZone: 'UTC' }, 'UTC');
    const day = freshDay(2);
    const admin = rest(h, 'Acme Admin');
    const rosa = await person('Rosa', 'Delgado');
    const marcus = await person('Marcus', 'Bell');
    const hers = await book(admin, { calendarId: cal.id, contactId: rosa.id, start: `${day}T09:00:00.000Z` }, "Rosa's appointment");
    const his = await book(admin, { calendarId: cal.id, contactId: marcus.id, start: `${day}T10:00:00.000Z` }, "Marcus's appointment");
    const birch = rest(h, 'Birch Admin', 'Birch');
    const room = await resource(h, 'UTC', undefined, birch);
    const birchCal = await calendar(h, { name: unique('Birch hygiene'), timeZone: 'UTC', resources: { pick: 'all', resourceIds: [room] } }, birch);
    const pia = await person('Pia', 'Lund', {}, 'Birch');
    const piaBooking = await book(birch, { calendarId: birchCal.id, contactId: pia.id, start: `${day}T11:00:00.000Z` }, "Pia's appointment in Birch");
    const note: Step = { id: key('note'), kind: 'tool', tool: 'records.notes.create', input: { recordIds: ['{{trigger.bookingId}}'], body: 'Asked for a morning slot next time' } };
    const after: Step = { id: key('tag'), kind: 'tags', action: 'add', tags: ['visit-noted'] };
    const hook = await fromHook([note, after]);
    await post(hook, { email: rosa.email, bookingId: hers.id });
    const own = await runOf(hook.id, rosa.id);
    expect({ outcome: entryOf(own, note)?.outcome, notes: await notesOn(hers.id) }, own ? shown(own) : 'no run').toEqual({ outcome: 'done', notes: ['Asked for a morning slot next time'] });
    const forged: [string, string][] = [
      ["Marcus's appointment", his.id],
      ["Pia's appointment in Birch", piaBooking.id],
    ];
    for (const [what, bookingId] of forged) {
      const lena = await person('Lena', 'Okafor');
      await post(hook, { email: lena.email, bookingId });
      const run = await runOf(hook.id, lena.id);
      expect({ what, outcome: entryOf(run, note)?.outcome, after: entryOf(run, after)?.outcome, notes: await notesOn(bookingId) }, run ? shown(run) : 'no run').toEqual({ what, outcome: 'skipped', after: 'done', notes: [] });
      expect(entryOf(run, note)?.reason ?? '', what).toMatch(/not the enrolled Contact's/);
    }
    expect(internals(errors)).toEqual([]);
  }, 4 * 60_000);
});

describe('Verify email address: an empty Wallet', () => {
  it('waits at the step and checks no address while the Wallet is empty, then verifies the address once it holds money', async () => {
    const errors = h.unexpectedErrors.length;
    const verify: Step = { id: key('verify'), kind: 'tool', tool: 'contacts.emails.verify', input: { ids: ['{{record.id}}'] } };
    const after: Step = { id: key('tag'), kind: 'tags', action: 'add', tags: ['email-checked'] };
    const wf = await live(h, manual([verify, after]));
    const rosa = await person('Rosa', 'Delgado');
    const checks = async () => Number((await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM contact_email_checks WHERE address = $1', [rosa.email])).rows[0]?.n ?? 0);
    const statusOf = async () => ok<{ emailStatus?: string | null }>(await owner().call('contacts.get', { id: rosa.id }), 'reading Rosa').emailStatus ?? null;
    const waiting = await withEmptyWallet(h.pools.migrator, h.world.account('Harbor').id, async () => {
      const e = await enrolled(wf.id, rosa.id);
      await pause(1_000);
      return { e, checks: await checks(), emailStatus: await statusOf() };
    });
    expect(
      { status: waiting.e.status, waiting: waiting.e.waitingOn?.kind ?? null, wallet: /wallet/i.test(waiting.e.waitingOn?.reason ?? ''), after: entryOf(waiting.e, after)?.outcome ?? null, checks: waiting.checks, emailStatus: waiting.emailStatus },
      `${JSON.stringify(waiting.e.waitingOn)} ${shown(waiting.e)}`,
    ).toEqual({ status: 'active', waiting: 'problem', wallet: true, after: null, checks: 0, emailStatus: null });
    await h.clock.advance(WALLET_RETRY_MS + 60_000);
    let e = await settled(waiting.e.id);
    for (let i = 0; i < 20 && e.status === 'active'; i++) {
      await pause(500);
      e = await settled(waiting.e.id);
    }
    expect({ status: e.status, verify: entryOf(e, verify)?.outcome, after: entryOf(e, after)?.outcome, emailStatus: await statusOf(), checks: await checks() }, shown(e)).toEqual({
      status: 'finished',
      verify: 'done',
      after: 'done',
      emailStatus: 'deliverable',
      checks: 1,
    });
    expect(internals(errors)).toEqual([]);
  }, 4 * 60_000);
});

describe('Remove opportunity', () => {
  const remove = (pipelineId: string): Step => ({ id: key('remove'), kind: 'opportunity', action: 'remove', pipelineId });
  const trashed = async (id: string) => (await h.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM records WHERE id = $1', [id])).rows[0]?.deleted_at != null;

  it("trashes the Contact's Opportunities in the step's pipeline only: hers in another pipeline and another Contact's stay; its log keeps only the trashed one's id, name, pipeline, stage and status", async () => {
    const p = await pipeline('Implants');
    const q = await pipeline('Whitening');
    const rosa = await person('Rosa', 'Delgado');
    const marcus = await person('Marcus', 'Bell');
    const hers = await opportunity(p, rosa.id, 'Rosa Delgado implant plan', { value: { amount: 7342.19 }, expectedCloseDate: '2027-04-16' });
    const hersElsewhere = await opportunity(q, rosa.id, 'Rosa Delgado whitening');
    const his = await opportunity(p, marcus.id, 'Marcus Bell implant plan');
    const step = remove(p.id);
    const wf = await live(h, manual([step]));
    const e = await enrolled(wf.id, rosa.id);
    expect({ outcome: entryOf(e, step)?.outcome, hers: await trashed(hers), hersElsewhere: await trashed(hersElsewhere), his: await trashed(his) }, shown(e)).toEqual({
      outcome: 'done',
      hers: true,
      hersElsewhere: false,
      his: false,
    });
    const output = entryOf(e, step)?.output as Record<string, unknown> | null | undefined;
    const text = JSON.stringify(entryOf(e, step) ?? null);
    expect({ keys: Object.keys(output ?? {}).sort(), id: output?.['id'], value: /7342\.19|7,342\.19|7342190000/.test(text), closes: text.includes('2027-04-16') }, text).toEqual({
      keys: ['id', 'name', 'pipelineId', 'stageId', 'status'],
      id: hers,
      value: false,
      closes: false,
    });
  }, 3 * 60_000);

  it('a publisher without delete in Opportunities is refused the publish; one who loses it after publishing trashes nothing', async () => {
    const p = await pipeline('Veneers');
    const noDelete = { contacts: ROLE_ACTIONS, notes: ROLE_ACTIONS, workflows: ROLE_ACTIONS, opportunities: ROLE_ACTIONS.filter((a) => a !== 'delete') };
    await asKim(noDelete, [], async (roleId) => {
      const kim = rest(h, 'Kim');
      const wf = await draft(h, manual([remove(p.id)]), kim);
      const refused = await kim.call('workflows.publish', { id: wf.id });
      expect(code(refused), 'publishing without delete in Opportunities').toBe('forbidden');
      expect(refused.ok ? '' : refused.error.message, 'the refusal names the right').toMatch(/delete/i);
      const ownerTenant = await h.tenant(OWNER, null);
      await h.roles.update(ownerTenant, roleId, { rights: { ...noDelete, opportunities: [...ROLE_ACTIONS] } });
      const step = remove(p.id);
      const published = await live(h, manual([step]), kim);
      await h.roles.update(ownerTenant, roleId, { rights: noDelete });
      const ivy = await person('Ivy', 'Marsh');
      const hers = await opportunity(p, ivy.id, 'Ivy Marsh veneers');
      const e = await enrolled(published.id, ivy.id);
      expect({ trashed: await trashed(hers), outcome: entryOf(e, step)?.outcome, said: (entryOf(e, step)?.reason ?? '') !== '' }, shown(e)).toEqual({ trashed: false, outcome: 'skipped', said: true });
    });
  }, 3 * 60_000);
});

describe('Formatter: number.divide', () => {
  it('dividing by zero, however zero is written, skips the step in words, writes nothing to the field, and the run goes on', async () => {
    const errors = h.unexpectedErrors.length;
    const field = async (name: string) => ok<{ key: string }>(await owner().call('custom-fields.create', { kind: 'contact', name: unique(name), type: 'number' }), `the field ${name}`).key;
    const balance = await field('Treatment balance');
    const perVisit = await field('Per visit');
    const visits = await field('Visits left');
    const rosa = await person('Rosa', 'Delgado', { fields: { [balance]: 1200 } });
    const zeros = ['0', '0.00', ' 0 ', '-0', '0e3', `{{contact.${visits}}}`];
    const steps: Step[] = zeros.map((zero) => ({ id: key('fmt'), kind: 'formatter', op: 'number.divide', inputs: [`{{contact.${balance}}}`, zero], output: 'perVisit', writeTo: perVisit }));
    const control: Step = { id: key('fmt'), kind: 'formatter', op: 'number.divide', inputs: [`{{contact.${balance}}}`, '4'], output: 'perVisit', writeTo: balance };
    const after: Step = { id: key('tag'), kind: 'tags', action: 'add', tags: ['balance-split'] };
    const wf = await live(h, manual([...steps, control, after]));
    const e = await enrolled(wf.id, rosa.id);
    expect({ status: e.status, outcomes: steps.map((s) => entryOf(e, s)?.outcome), control: entryOf(e, control)?.outcome, after: entryOf(e, after)?.outcome }, shown(e)).toEqual({
      status: 'finished',
      outcomes: zeros.map(() => 'skipped'),
      control: 'done',
      after: 'done',
    });
    for (const [n, s] of steps.entries()) expect(entryOf(e, s)?.reason ?? '', zeros[n]).toMatch(/divided by zero/);
    const fields = ok<{ fields?: Record<string, unknown> }>(await owner().call('contacts.get', { id: rosa.id }), 'reading Rosa').fields ?? {};
    expect({ perVisit: fields[perVisit] ?? null, balance: fields[balance] }, 'nothing written by a skipped step; the control wrote 1200 / 4').toEqual({ perVisit: null, balance: 300 });
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);

  it('a result no number field can hold (a divisor too small to be zero, a product past the largest number) is skipped in words, writes nothing, and the run goes on', async () => {
    const errors = h.unexpectedErrors.length;
    const target = ok<{ key: string }>(await owner().call('custom-fields.create', { kind: 'contact', name: unique('Monthly payment'), type: 'number' }), 'the payment field').key;
    const rosa = await person('Rosa', 'Delgado');
    const steps: Step[] = [
      { id: key('fmt'), kind: 'formatter', op: 'number.divide', inputs: ['1200', '1e-320'], output: 'monthly', writeTo: target },
      { id: key('fmt'), kind: 'formatter', op: 'number.multiply', inputs: ['1e308', '10'], output: 'monthly', writeTo: target },
    ];
    const after: Step = { id: key('tag'), kind: 'tags', action: 'add', tags: ['plan-priced'] };
    const wf = await live(h, manual([...steps, after]));
    const e = await enrolled(wf.id, rosa.id);
    const fields = ok<{ fields?: Record<string, unknown> }>(await owner().call('contacts.get', { id: rosa.id }), 'reading Rosa').fields ?? {};
    expect(
      { status: e.status, outcomes: steps.map((s) => entryOf(e, s)?.outcome), said: steps.map((s) => (entryOf(e, s)?.reason ?? '') !== ''), after: entryOf(e, after)?.outcome, written: fields[target] ?? null, internals: internals(errors) },
      `${shown(e)} ${JSON.stringify(steps.map((s) => entryOf(e, s)?.output))}`,
    ).toEqual({ status: 'finished', outcomes: ['skipped', 'skipped'], said: [true, true], after: 'done', written: null, internals: [] });
  }, 3 * 60_000);
});

describe("The Contact presets in a run an Opportunity started", () => {
  it("regression: a workflow started when an Opportunity enters a stage makes the booking link for, turns DND on for and verifies the email of the Opportunity's Contact, as its log-call step logs the call on her", async () => {
    const p = await pipeline('Implants');
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental consultation') }, 'Europe/London');
    const rosa = await person('Rosa', 'Delgado', { timeZone: 'Europe/London' });
    const logCall: Step = { id: key('call'), kind: 'log-call', direction: 'outbound', durationSeconds: 240, note: 'Talked through the treatment plan' };
    const link: Step = { id: key('link'), kind: 'tool', tool: 'calendars.links.create', input: { calendarId: cal.id, contactId: '{{contact.id}}' } };
    const dnd: Step = { id: key('dnd'), kind: 'tool', tool: 'contacts.dnd.set', input: { id: '{{contact.id}}', channels: 'all', on: true } };
    const verify: Step = { id: key('verify'), kind: 'tool', tool: 'contacts.emails.verify', input: { ids: ['{{contact.id}}'] } };
    const steps = [logCall, link, dnd, verify].map((s, i, all) => ({ ...s, next: all[i + 1]?.id ?? null }));
    const second = p.stages[1]?.id;
    must(second !== undefined, 'the pipeline has a second stage');
    const trigger = { id: key('t'), kind: 'opportunity.stage-entered', options: { pipelineId: p.id, stageId: second }, filter: null, start: logCall.id };
    const wf = await live(h, { format: 1, triggers: [trigger], steps, settings: {} });
    const deal = await opportunity(p, rosa.id, 'Rosa Delgado implant plan');
    ok(await owner().call('opportunities.move', { id: deal, stageId: second }), 'moving the Opportunity to Treatment booked');
    let e: Enrollment | undefined;
    for (let i = 0; i < 60 && e === undefined; i++) {
      await h.engine?.settle();
      const { rows } = await h.pools.admin.query<{ id: string; status: string }>('SELECT id, status FROM workflow_enrollments WHERE workflow_id = $1 AND NOT test', [wf.id]);
      const row = rows[0];
      if (row && row.status !== 'active') e = await settled(row.id);
      else await pause(250);
    }
    must(e !== undefined, 'the Opportunity entering the stage enrolled nothing');
    const call = entryOf(e, logCall);
    expect({ outcome: call?.outcome, contactId: (call?.input as { contactId?: unknown } | null)?.contactId }, `guard: the log-call step reaches the Opportunity's Contact: ${shown(e)}`).toEqual({ outcome: 'done', contactId: rosa.id });
    expect(
      [link, dnd, verify].map((s) => [entryOf(e, s)?.outcome, entryOf(e, s)?.reason ?? null]),
      "the presets act on the Opportunity's Contact, as the Actions panel offers them in any workflow",
    ).toEqual([
      ['done', null],
      ['done', null],
      ['done', null],
    ]);
  }, 3 * 60_000);
});

describe('Edit conversation: close', () => {
  it("closes only the enrolled Contact's conversations: another Contact's and Birch's stay open, and a Contact with none changes nothing", async () => {
    const errors = h.unexpectedErrors.length;
    const callOn = async (contactId: string, subAccount = 'Acme') =>
      ok(await owner(subAccount).call('calls.log', { contactId, direction: 'inbound', at: '2026-11-02T10:00:00.000Z', durationSeconds: 120, note: 'Asked about whitening' }), 'logging a call');
    const conversationsOf = async (contactId: string, subAccount = 'Acme') =>
      ok<{ conversations: { id: string; status: string }[] }>(await owner(subAccount).call('conversations.list', { filter: { contactId } }), 'listing the conversations').conversations;
    const rosa = await person('Rosa', 'Delgado');
    const marcus = await person('Marcus', 'Bell');
    const pia = await person('Pia', 'Lund', {}, 'Birch');
    const nora = await person('Nora', 'Whitlock');
    await callOn(rosa.id);
    await callOn(marcus.id);
    await callOn(pia.id, 'Birch');
    const before = [await conversationsOf(rosa.id), await conversationsOf(marcus.id), await conversationsOf(pia.id, 'Birch')];
    expect(
      before.map((c) => c.map((x) => x.status)),
      'guard: one open conversation each',
    ).toEqual([['open'], ['open'], ['open']]);
    const close: Step = { id: key('conv'), kind: 'conversation', action: 'close' };
    const wf = await live(h, manual([close]));
    const e = await enrolled(wf.id, rosa.id);
    const none = await enrolled(wf.id, nora.id);
    const statuses = [(await conversationsOf(rosa.id))[0]?.status, (await conversationsOf(marcus.id))[0]?.status, (await conversationsOf(pia.id, 'Birch'))[0]?.status];
    expect({ rosa: entryOf(e, close)?.outcome, nora: entryOf(none, close)?.outcome, statuses }, `${shown(e)} ${shown(none)}`).toEqual({ rosa: 'done', nora: 'done', statuses: ['closed', 'open', 'open'] });
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);
});

describe("One-time booking link: the Brand's own domain", () => {
  it("once the Brand's own app domain is verified, the link opens there", async () => {
    const theme = ok<{ appHost: string; brandId: string }>(await owner().call('brands.theme.get', {}), "reading Acme's Brand");
    const host = `book.bayside-${key('d').toLowerCase()}.example`;
    const account = rest(h, OWNER, null);
    try {
      const added = ok<{ verification: { name: string; value: string } }>(await account.call('brands.domains.add', { brandId: theme.brandId, host, purpose: 'app' }), 'adding the app domain');
      h.fakes.dns.publish([{ type: 'TXT', host: added.verification.name, value: added.verification.value }]);
      ok(await account.call('brands.domains.verify', { brandId: theme.brandId, host }), 'verifying the app domain');
      const now = ok<{ appHost: string }>(await owner().call('brands.theme.get', {}), "reading Acme's Brand again");
      expect(now.appHost, "guard: the Brand's app host is its own domain").toBe(host);
      const { cal } = await roomCalendar(h, { name: unique('Bayside Dental whitening') }, 'Europe/London');
      const link: Step = { id: key('link'), kind: 'tool', tool: 'calendars.links.create', input: { calendarId: cal.id, contactId: '{{record.id}}' } };
      const wf = await live(h, manual([link]));
      const marcus = await person('Marcus', 'Bell');
      const e = await enrolled(wf.id, marcus.id);
      const url = urlOf(entryOf(e, link));
      expect(url, shown(e)).toMatch(new RegExp(`^https://${host.replace(/\./g, '\\.')}/book/[^/?#\\s]+$`));
    } finally {
      await account.call('brands.domains.remove', { brandId: theme.brandId, host });
    }
  }, 3 * 60_000);
});
