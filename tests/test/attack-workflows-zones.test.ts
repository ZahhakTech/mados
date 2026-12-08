// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { draft, key, live, tag, type Step } from './attack-workflows.ts';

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

const owner = () => rest(h, OWNER, 'Acme');

async function passTo(at: string): Promise<void> {
  const ms = Date.parse(at) - h.clock.now();
  expect(ms, `guard: the clock is before ${at}`).toBeGreaterThan(0);
  await h.clock.advance(ms);
  await h.engine?.settle();
}

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}): Promise<string> {
  const email = `${firstName}.${lastName}.${key('p')}@example.com`.toLowerCase();
  return ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email, ...extra }), `adding ${firstName}`).id;
}

async function enrolToWait(workflowId: string, contactId: string): Promise<Enrollment> {
  const out = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId, recordIds: [contactId] }), 'enrolling');
  const id = out.enrollments[0]?.id as string;
  let e: Enrollment | null = null;
  for (let i = 0; i < 40; i++) {
    await h.engine?.settle();
    e = ok<Enrollment>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');
    if (e.status !== 'active' || e.waitingOn !== null) break;
  }
  return e as Enrollment;
}

async function waitThenTag(wait: Record<string, unknown>, done: string, settings: Record<string, unknown> = {}): Promise<string> {
  const after = tag(done);
  const step: Step = { id: key('wait'), kind: 'wait', ...wait, next: after.id };
  return (await live(h, { format: 1, triggers: [], steps: [step, after], settings })).id;
}

const untilOf = (e: Enrollment) => new Date(Date.parse(e.waitingOn?.until ?? '')).toISOString();

async function withAcmeZone<T>(zone: string, fn: () => Promise<T>): Promise<T> {
  const before = ok<{ value: unknown }>(await owner().call('settings.get', { key: 'general.time-zone' }), "reading Acme's time zone").value;
  ok(await owner().call('settings.general.set', { key: 'general.time-zone', value: zone }), `putting Acme on ${zone}`);
  try {
    return await fn();
  } finally {
    ok(await owner().call('settings.general.set', { key: 'general.time-zone', value: typeof before === 'string' ? before : 'UTC' }), "putting Acme's zone back");
  }
}

describe('the zone of a wait until a time of day', () => {
  it("on 'contact', a Contact with no zone but a UK mobile waits until 9:00 London time, though Acme is on New York time", async () => {
    await withAcmeZone('America/New_York', async () => {
      const rosa = await person('Rosa', 'Pennington', { phone: '+447400123456' });
      const own = ok<{ timeZone: string | null }>(await owner().call('contacts.get', { id: rosa }), 'reading Rosa');
      expect(own.timeZone ?? null, 'guard: Rosa has no zone of her own').toBeNull();
      const wf = await waitThenTag({ until: { time: '09:00' } }, 'phone-zone');
      await passTo('2027-06-12T12:00:00Z');
      const e = await enrolToWait(wf, rosa);
      expect(e.waitingOn?.kind, `guard: Rosa waits (${JSON.stringify(e.log.at(-1))})`).toBe('wait');
      expect(untilOf(e), 'the wait ends at 9:00 London time, the zone her number implies').toBe('2027-06-13T08:00:00.000Z');
    });
  });

  it("on 'sub-account', a Contact who lives in London waits until 9:00 in Acme's zone", async () => {
    await withAcmeZone('America/New_York', async () => {
      const ben = await person('Ben', 'Ashworth', { timeZone: 'Europe/London' });
      const wf = await waitThenTag({ until: { time: '09:00' } }, 'sub-account-zone', { timeZone: 'sub-account' });
      await passTo('2027-06-19T12:00:00Z');
      const e = await enrolToWait(wf, ben);
      expect(untilOf(e), "the wait ends at 9:00 in Acme's zone").toBe('2027-06-19T13:00:00.000Z');
    });
  });
});

describe("a wait's advance window, across a clock change", () => {
  it('a one-hour wait ending at 17:30 on Saturday 30 October 2027, outside a 09:00 to 17:00 window in London, goes on at 09:00 GMT on Monday 1 November (09:00 UTC), after the clocks went back', async () => {
    const cara = await person('Cara', 'Whitlock', { timeZone: 'Europe/London' });
    const wf = await waitThenTag({ for: { amount: 1, unit: 'hours' }, advanceWindow: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], opens: '09:00', closes: '17:00' } }, 'in-window');
    await passTo('2027-10-30T15:30:00Z');
    const e = await enrolToWait(wf, cara);
    expect(e.waitingOn?.kind, `guard: Cara waits (${JSON.stringify(e.log.at(-1))})`).toBe('wait');
    await passTo('2027-10-30T16:31:00Z');
    for (let i = 0; i < 5; i++) await h.engine?.settle();
    const held = ok<Enrollment>(await owner().call('workflows.enrollments.get', { id: e.id }), 'reading Cara');
    expect(held.status, `the hour is over outside the window: she does not go on yet (${JSON.stringify(held.log.map((l) => [l.stepId, l.outcome, l.reason]))})`).toBe('active');
    expect(untilOf(held), 'she goes on at 09:00 London time on Monday, which is 09:00 UTC after the change').toBe('2027-11-01T09:00:00.000Z');
  });
});

describe('an inbound webhook that asks no signature', () => {
  it("a step taking the request's values is warned of at publish, and the publish goes through", async () => {
    const note: Step = { id: key('note'), kind: 'note', body: 'Referral from {{trigger.referrer}}', next: null };
    const hook = { id: key('hook'), kind: 'inbound-webhook', options: { mapping: { email: 'email' }, keep: ['referrer'], requireSignature: false }, filter: null, start: note.id };
    const wf = await draft(h, { format: 1, triggers: [hook], steps: [note], settings: {} });
    const out = await owner().call('workflows.publish', { id: wf.id });
    expect(out.ok, `the publish goes through (${JSON.stringify(out).slice(0, 300)})`).toBe(true);
    const warnings = JSON.stringify((out.ok ? (out.data as { warnings?: unknown }).warnings : null) ?? []);
    expect(warnings.toLowerCase(), 'its warnings name the unsigned webhook').toContain('signature');
  });
});
