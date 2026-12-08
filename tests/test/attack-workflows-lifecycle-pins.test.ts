// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key, live, tag, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Enrollment {
  id: string;
  status: string;
  waitingOn: { kind: string; until: string | null } | null;
  log: { stepId: string | null; outcome: string; reason: string | null }[];
}

async function enrolToWait(workflowId: string, contactId: string): Promise<Enrollment> {
  const out = ok<{ enrollments: { id: string }[] }>(await rest(h).call('workflows.enrol', { workflowId, recordIds: [contactId] }), 'enrolling');
  const id = out.enrollments[0]?.id;
  expect(id, 'guard: an Enrollment was made').toBeTruthy();
  let e: Enrollment | null = null;
  for (let i = 0; i < 40; i++) {
    await h.engine?.settle();
    e = ok<Enrollment>(await rest(h).call('workflows.enrollments.get', { id }), 'reading the Enrollment');
    if (e.status !== 'active' || e.waitingOn !== null) break;
  }
  return e as Enrollment;
}

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}): Promise<string> {
  const email = `${firstName}.${lastName}.${key('p')}@example.com`.toLowerCase();
  return ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, lastName, email, ...extra }), `adding ${firstName}`).id;
}

async function waitThenTag(wait: Record<string, unknown>, done: string, settings: Record<string, unknown> = {}): Promise<string> {
  const after = tag(done);
  const step: Step = { id: key('wait'), kind: 'wait', ...wait, next: after.id };
  return (await live(h, { format: 1, triggers: [], steps: [step, after], settings })).id;
}

async function passTo(at: string): Promise<void> {
  const ms = Date.parse(at) - h.clock.now();
  expect(ms, `guard: the clock is before ${at}`).toBeGreaterThan(0);
  await h.clock.advance(ms);
}

const untilOf = (e: Enrollment) => new Date(Date.parse(e.waitingOn?.until ?? '')).toISOString();

describe('the zone a wait reads its time of day in', () => {
  it("regression: a workflow set to New York time waits until 9:00 in New York for a Contact who lives in London (zoneOf in tools/steps.ts takes the Contact's own zone first)", async () => {
    const lee = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName: 'Lee', lastName: 'Marsh', email: `lee.marsh.${key('p')}@example.com`, timeZone: 'Europe/London' }), 'adding Lee').id;
    const after = tag('named-zone');
    const wait: Step = { id: key('wait'), kind: 'wait', until: { time: '09:00' }, next: after.id };
    const wf = await live(h, { format: 1, triggers: [], steps: [wait, after], settings: { timeZone: 'America/New_York' } });
    const to = Date.parse('2027-04-10T12:00:00Z') - h.clock.now();
    expect(to, 'guard: the clock is before Saturday 10 April 2027').toBeGreaterThan(0);
    await h.clock.advance(to);
    const e = await enrolToWait(wf.id, lee);
    expect(e.waitingOn?.kind, `guard: Lee waits at the wait (${JSON.stringify(e.log.at(-1))})`).toBe('wait');
    expect(new Date(Date.parse(e.waitingOn?.until ?? '')).toISOString(), "the wait ends at 9:00 New York time, the workflow's named zone").toBe('2027-04-10T13:00:00.000Z');
  });

  it("regression: a Contact with no time zone waits until 9:00 in the Sub-account's time zone, not UTC (workflowZone in timed.ts falls back to UTC)", async () => {
    const owner = rest(h, OWNER, 'Acme');
    const before = ok<{ value: unknown }>(await owner.call('settings.get', { key: 'general.time-zone' }), "reading Acme's time zone").value;
    ok(await owner.call('settings.general.set', { key: 'general.time-zone', value: 'America/New_York' }), 'putting Acme on New York time');
    try {
      expect(ok<{ value: unknown }>(await owner.call('settings.get', { key: 'general.time-zone' }), "reading Acme's time zone again").value, "guard: Acme's time zone is New York").toBe('America/New_York');
      const mia = await person('Mia', 'Fontaine');
      expect(ok<{ timeZone: string | null }>(await owner.call('contacts.get', { id: mia }), 'reading Mia').timeZone ?? null, 'guard: Mia has no time zone of her own').toBeNull();
      const wf = await waitThenTag({ until: { time: '09:00' } }, 'sub-account-zone');
      await passTo('2027-04-17T12:00:00Z');
      const e = await enrolToWait(wf, mia);
      expect(e.waitingOn?.kind, `guard: Mia waits at the wait (${JSON.stringify(e.log.at(-1))})`).toBe('wait');
      expect(untilOf(e), "the wait ends at 9:00 in Acme's zone").toBe('2027-04-17T13:00:00.000Z');
    } finally {
      ok(await owner.call('settings.general.set', { key: 'general.time-zone', value: typeof before === 'string' ? before : 'UTC' }), "putting Acme's time zone back");
    }
  });
});

describe('a wait for a number of days', () => {
  it('regression: a one-day wait begun Saturday 30 October 2027 at 10:00 in London ends Sunday at 10:00 London time (10:00 UTC), not 9:00 (program.ts waits 86,400 seconds)', async () => {
    const ada = await person('Ada', 'Harrow', { timeZone: 'Europe/London' });
    const wf = await waitThenTag({ for: { amount: 1, unit: 'days' } }, 'a-day-later');
    await passTo('2027-10-30T09:00:00Z');
    const e = await enrolToWait(wf, ada);
    expect(e.waitingOn?.kind, `guard: Ada waits at the wait (${JSON.stringify(e.log.at(-1))})`).toBe('wait');
    expect(Math.abs(Date.parse(e.waitingOn?.until ?? '') - Date.parse('2027-10-31T09:30:00Z')), 'guard: the wait ends about a day later').toBeLessThan(3_600_000);
    expect(Math.abs(Date.parse(e.waitingOn?.until ?? '') - Date.parse('2027-10-31T10:00:00Z')), `the wait ends at 10:00 London time on Sunday, got ${untilOf(e)}`).toBeLessThan(60_000);
  });
});

describe("a schedule trigger's zone", () => {
  const plannedAt = async (workflowId: string, triggerId: string): Promise<string | null> => {
    const { rows } = await h.pools.migrator.query<{ at: string | null }>("SELECT data ->> 'at' AS at FROM engine.scheduled_event WHERE key = $1", [`workflows.timed:${workflowId}:${triggerId}`]);
    return rows[0]?.at ?? null;
  };
  for (const setting of ['sub-account', 'contact'] as const) {
    it(`regression: a daily 09:00 schedule in a workflow on '${setting}' time starts at 09:00 in the Sub-account's zone, not 09:00 UTC (workflowZone in timed.ts)`, async () => {
      const owner = rest(h, OWNER, 'Acme');
      const before = ok<{ value: unknown }>(await owner.call('settings.get', { key: 'general.time-zone' }), "reading Acme's time zone").value;
      ok(await owner.call('settings.general.set', { key: 'general.time-zone', value: 'America/New_York' }), 'putting Acme on New York time');
      try {
        const list = ok<{ id: string }>(await owner.call('records.smart-lists.save', { name: `Recall due ${key('l')}`, kind: 'contact', filter: { field: 'tags', op: 'is', value: 'recall-due' } }), "saving 'Recall due'").id;
        if (Date.parse('2027-12-01T12:00:00Z') > h.clock.now()) await passTo('2027-12-01T12:00:00Z');
        expect(new Date(h.clock.now()).toISOString().slice(0, 10), 'guard: the clock is on 1 December 2027').toBe('2027-12-01');
        const step = tag('recall-reminded');
        const trigger = { id: key('t'), kind: 'schedule', options: { every: 'daily', at: '09:00', smartListId: list }, filter: null, start: step.id };
        const wf = await live(h, { format: 1, triggers: [trigger], steps: [step], settings: { timeZone: setting } });
        const at = await plannedAt(wf.id, trigger.id);
        expect(at, 'guard: the schedule planned its next start').not.toBeNull();
        expect(new Date(Date.parse(at ?? '')).toISOString(), 'the next start is 09:00 New York time the same day (12:00 UTC is 07:00 there)').toBe('2027-12-01T14:00:00.000Z');
      } finally {
        ok(await owner.call('settings.general.set', { key: 'general.time-zone', value: typeof before === 'string' ? before : 'UTC' }), "putting Acme's time zone back");
      }
    });
  }
});
