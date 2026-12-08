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

const LONDON = 'Europe/London';
const NEW_YORK = 'America/New_York';

interface Enrollment {
  id: string;
  status: string;
  version: number;
  waitingOn: { kind: string; until: string | null } | null;
  log: { stepId: string | null; outcome: string; reason: string | null }[];
}

async function passTo(at: string): Promise<void> {
  const ms = Date.parse(at) - h.clock.now();
  expect(ms, `guard: the clock is still before ${at}`).toBeGreaterThan(0);
  await h.clock.advance(ms);
  await h.engine?.settle();
}

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}): Promise<string> {
  const email = `${firstName}.${lastName}.${key('p')}@example.com`.toLowerCase();
  return ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, lastName, email, ...extra }), `adding ${firstName} ${lastName}`).id;
}

async function tagsOf(id: string): Promise<string[]> {
  const c = ok<{ tags: { name: string }[] }>(await rest(h, OWNER).call('contacts.get', { id }), 'reading the Contact');
  return c.tags.map((t) => t.name.toLowerCase());
}

async function enrollment(id: string): Promise<Enrollment> {
  return ok<Enrollment>(await rest(h, OWNER).call('workflows.enrollments.get', { id }), 'reading the Enrollment');
}

async function waitThenTag(until: Record<string, unknown>, done: string, settings: Record<string, unknown> = {}): Promise<{ id: string; waitId: string }> {
  const waitId = key('wait');
  const after = tag(done);
  const wait: Step = { id: waitId, kind: 'wait', until, next: after.id };
  const wf = await live(h, { format: 1, triggers: [], steps: [wait, after], settings });
  return { id: wf.id, waitId };
}

async function enrolToWait(workflowId: string, contactId: string): Promise<Enrollment> {
  const out = ok<{ enrollments: { id: string }[] }>(await rest(h).call('workflows.enrol', { workflowId, recordIds: [contactId] }), 'enrolling');
  const id = out.enrollments[0]?.id;
  expect(id, 'guard: an Enrollment was made').toBeTruthy();
  for (let i = 0; i < 40; i++) {
    await h.engine?.settle();
    const e = await enrollment(id as string);
    if (e.status !== 'active' || e.waitingOn !== null) return e;
  }
  return enrollment(id as string);
}

async function endsAt(e: Enrollment, contactId: string, done: string, expected: string, what: string): Promise<void> {
  expect(e.waitingOn?.kind, `${what}: the Enrollment waits at the wait (${JSON.stringify(e.log.at(-1))})`).toBe('wait');
  expect(new Date(Date.parse(e.waitingOn?.until ?? '')).toISOString(), `${what}: the wait ends at ${expected}`).toBe(new Date(expected).toISOString());
  await passTo(new Date(Date.parse(expected) - 60_000).toISOString());
  expect(await tagsOf(contactId), `${what}: still waiting a minute before`).not.toContain(done);
  await passTo(new Date(Date.parse(expected) + 1_000).toISOString());
  for (let i = 0; i < 20 && !(await tagsOf(contactId)).includes(done); i++) await h.engine?.settle();
  expect(await tagsOf(contactId), `${what}: the step after the wait ran just after`).toContain(done);
}

describe('a wait until a time of day, across the clocks going forward', () => {
  it('New York, Saturday 13 March 2027 15:00 EST: "until 9:00" ends Sunday 14 March at 9:00 EDT (13:00 UTC), not 10:00', async () => {
    const ada = await person('Ada', 'Lovelace', { timeZone: NEW_YORK });
    const wf = await waitThenTag({ time: '09:00' }, 'ny-spring');
    await passTo('2027-03-13T20:00:00Z');
    const e = await enrolToWait(wf.id, ada);
    await endsAt(e, ada, 'ny-spring', '2027-03-14T13:00:00Z', 'New York, spring');
  });

  it('London, from Friday 26 and Saturday 27 March 2027 15:00 GMT: "until Monday 9:00" ends Monday 29 March 08:00 UTC and "until 9:00" ends Sunday 28 March 08:00 UTC (9:00 BST)', async () => {
    const rosa = await person('Rosa', 'Delgado', { timeZone: LONDON });
    const ben = await person('Ben', 'Okafor', { timeZone: LONDON });
    const monday = await waitThenTag({ weekday: 'mon', time: '09:00' }, 'london-monday');
    const nine = await waitThenTag({ time: '09:00' }, 'london-spring');
    await passTo('2027-03-26T15:00:00Z');
    const rosaWaits = await enrolToWait(monday.id, rosa);
    expect(new Date(Date.parse(rosaWaits.waitingOn?.until ?? '')).toISOString(), 'Rosa waits until Monday 9:00 BST').toBe('2027-03-29T08:00:00.000Z');
    await passTo('2027-03-27T15:00:00Z');
    const benWaits = await enrolToWait(nine.id, ben);
    await endsAt(benWaits, ben, 'london-spring', '2027-03-28T08:00:00Z', 'London, spring, a time of day');
    await endsAt(await enrollment(rosaWaits.id), rosa, 'london-monday', '2027-03-29T08:00:00Z', 'London, spring, a weekday and time');
  });
});

describe('a wait until a time of day, across the clocks going back', () => {
  it('London, Saturday 30 October 2027 15:00 BST: "until 9:00" ends Sunday 31 October at 9:00 GMT (09:00 UTC), not 8:00', async () => {
    const ada = await person('Ada', 'Byron', { timeZone: LONDON });
    const wf = await waitThenTag({ time: '09:00' }, 'london-autumn');
    await passTo('2027-10-30T14:00:00Z');
    const e = await enrolToWait(wf.id, ada);
    await endsAt(e, ada, 'london-autumn', '2027-10-31T09:00:00Z', 'London, autumn');
  });

  it('New York, Saturday 6 November 2027 15:00 EDT: "until 9:00" ends Sunday 7 November at 9:00 EST (14:00 UTC), not 8:00', async () => {
    const sam = await person('Samir', 'Haddad', { timeZone: NEW_YORK });
    const wf = await waitThenTag({ time: '09:00' }, 'ny-autumn');
    await passTo('2027-11-06T19:00:00Z');
    const e = await enrolToWait(wf.id, sam);
    await endsAt(e, sam, 'ny-autumn', '2027-11-07T14:00:00Z', 'New York, autumn');
  });
});
