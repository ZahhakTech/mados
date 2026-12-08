// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { connectNumber, phone } from './attack-conversations.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key, type Step } from './attack-workflows.ts';

const LONG = 6 * 60_000;
const TAG = newId().slice(-5).toLowerCase();
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h, OWNER);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let met = 0;
async function person(extra: Record<string, unknown> = {}): Promise<string> {
  const [firstName, lastName] = (['Rosa Delgado', 'Marcus Bell', 'Elena Sokolova', 'Priya Natarajan', 'Tom Fischer'][met % 5] ?? 'Rosa Delgado').split(' ');
  const email = `${firstName}.${lastName}.${TAG}${met++}@baysidedental.example`.toLowerCase();
  return ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email, ...extra }), 'adding a patient').id;
}

interface Run {
  id: string;
  status: string;
  waitingOn: { kind: string; until: string | null; reason: string | null } | null;
  log: { stepId: string | null; outcome: string; reason: string | null; output?: Record<string, unknown> | null }[];
}

let flows = 0;
async function waiting(zone: string, wait: Record<string, unknown>): Promise<{ workflowId: string; waitId: string }> {
  const first: Step = { id: key('wait'), kind: 'wait', ...wait };
  const after: Step = { id: key('note'), kind: 'note', body: 'Recall visit due' };
  const steps = [{ ...first, next: after.id }, { ...after, next: null }];
  const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `Recall ${TAG}-${++flows}`, type: 'marketing', from: { format: 1, triggers: [], steps, settings: { timeZone: zone } } }), 'making a workflow');
  ok(await owner().call('workflows.publish', { id: made.id }), 'publishing it');
  return { workflowId: made.id, waitId: first.id };
}

async function enrolled(workflowId: string, waitId: string, extra: Record<string, unknown> = {}): Promise<Run> {
  const id = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId, recordIds: [await person(extra)] }), 'enrolling').enrollments[0]?.id ?? '';
  let e = ok<Run>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');
  for (let i = 0; i < 40 && e.status === 'active' && e.waitingOn === null && !e.log.some((l) => l.stepId === waitId); i++) {
    await h.engine?.settle();
    await pause(150);
    e = ok<Run>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');
  }
  return e;
}

function words(instant: string, zone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(instant))
      .map((p) => [p.type, p.value]),
  );
  return `${parts['weekday']} ${parts['day']} ${parts['month']} ${parts['year']} at ${parts['hour']}:${parts['minute']} (${zone} time)`;
}

async function shown(workflowId: string, waitId: string, e: Run) {
  const listed = ok<{ enrollments: { id: string; waitingOn: Run['waitingOn'] }[] }>(await owner().call('workflows.enrollments.list', { workflowId, limit: 50 }), 'listing the Enrollments').enrollments.find((x) => x.id === e.id);
  const logs = ok<{ entries: { enrollmentId: string; stepId: string | null; reason: string | null }[] }>(await owner().call('workflows.logs.list', { workflowId, limit: 100 }), 'reading the logs').entries.filter((l) => l.enrollmentId === e.id);
  return {
    until: e.waitingOn?.until ?? null,
    reason: e.waitingOn?.reason ?? null,
    line: e.log.filter((l) => l.stepId === waitId).map((l) => l.reason).at(-1) ?? null,
    listed: listed?.waitingOn?.reason ?? null,
    logged: logs.filter((l) => l.stepId === waitId).map((l) => l.reason).at(-1) ?? null,
    iso: [e.waitingOn?.reason, ...e.log.map((l) => l.reason), listed?.waitingOn?.reason, ...logs.map((l) => l.reason)].filter((r): r is string => typeof r === 'string' && ISO.test(r)),
  };
}

const untilShown = (at: string, said: string) => ({ until: at, reason: `Waiting until ${said}.`, line: `Waits until ${said}.`, listed: `Waiting until ${said}.`, logged: `Waits until ${said}.`, iso: [] });

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const weekdayOf = (year: number, month: number, day: number) => WEEKDAYS[new Date(Date.UTC(year, month, day)).getUTCDay()] ?? '';
function comingYear(instant: (year: number) => number): number {
  const soon = h.clock.now() + 2 * 24 * 60 * 60_000;
  let year = new Date(h.clock.now()).getUTCFullYear();
  while (instant(year) <= soon) year++;
  return year;
}
const summerTimeDay = (year: number) => 8 + ((7 - new Date(Date.UTC(year, 2, 1)).getUTCDay()) % 7);
const standardTimeDay = (year: number) => 1 + ((7 - new Date(Date.UTC(year, 10, 1)).getUTCDay()) % 7);
function newYorkBehind(t: number): number {
  const year = new Date(t).getUTCFullYear();
  return t >= Date.UTC(year, 2, summerTimeDay(year), 7) && t < Date.UTC(year, 10, standardTimeDay(year), 6) ? 4 : 5;
}
function nextNewYorkChange(t: number): number {
  const year = new Date(t).getUTCFullYear();
  const changes = [Date.UTC(year, 2, summerTimeDay(year), 7), Date.UTC(year, 10, standardTimeDay(year), 6), Date.UTC(year + 1, 2, summerTimeDay(year + 1), 7)];
  return changes.find((c) => c > t) ?? Number.NaN;
}
const kiritimatiNewYear = (): { at: string; said: string } => {
  const year = comingYear((y) => Date.UTC(y, 11, 31, 12, 30));
  return { at: new Date(Date.UTC(year, 11, 31, 12, 30)).toISOString(), said: `${weekdayOf(year + 1, 0, 1)} 1 January ${year + 1} at 02:30 (Pacific/Kiritimati time)` };
};

describe('a wait until an instant, said in the wait\'s zone', () => {
  it("across the date line ahead of UTC (Kiritimati, UTC+14): 12:30 UTC on the coming 31 December is 02:30 on 1 January there, the next day and year, and every reader says so, keeping the instant in waitingOn.until", async () => {
    const { at, said } = kiritimatiNewYear();
    const f = await waiting('Pacific/Kiritimati', { until: { at } });
    const e = await enrolled(f.workflowId, f.waitId);
    expect(await shown(f.workflowId, f.waitId, e)).toEqual(untilShown(at, said));
  }, LONG);

  it('across the date line behind UTC (Pago Pago, UTC-11): 05:00 UTC on the coming 1 January is 18:00 on 31 December there, the evening before', async () => {
    const year = comingYear((y) => Date.UTC(y, 0, 1, 5));
    const at = new Date(Date.UTC(year, 0, 1, 5)).toISOString();
    const f = await waiting('Pacific/Pago_Pago', { until: { at } });
    const e = await enrolled(f.workflowId, f.waitId);
    expect(await shown(f.workflowId, f.waitId, e)).toEqual(untilShown(at, `${weekdayOf(year - 1, 11, 31)} 31 December ${year - 1} at 18:00 (Pacific/Pago_Pago time)`));
  }, LONG);

  it("across New York's next change to summer time (02:00 on the second Sunday of March): half an hour before it reads 01:30, half an hour after it 03:30, an hour apart on the wall clock as in UTC", async () => {
    const year = comingYear((y) => Date.UTC(y, 2, summerTimeDay(y), 7, 30));
    const day = summerTimeDay(year);
    const before = new Date(Date.UTC(year, 2, day, 6, 30)).toISOString();
    const after = new Date(Date.UTC(year, 2, day, 7, 30)).toISOString();
    const one = await waiting('America/New_York', { until: { at: before } });
    const two = await waiting('America/New_York', { until: { at: after } });
    const a = await shown(one.workflowId, one.waitId, await enrolled(one.workflowId, one.waitId));
    const b = await shown(two.workflowId, two.waitId, await enrolled(two.workflowId, two.waitId));
    expect({ a, b }).toEqual({
      a: untilShown(before, `Sunday ${day} March ${year} at 01:30 (America/New_York time)`),
      b: untilShown(after, `Sunday ${day} March ${year} at 03:30 (America/New_York time)`),
    });
  }, LONG);

  it('an instant already passed: the run goes on at once, its log line saying the date had passed in the zone\'s words', async () => {
    const f = await waiting('Pacific/Kiritimati', { until: { at: '2026-01-01T00:00:00.000Z' } });
    const e = await enrolled(f.workflowId, f.waitId);
    const s = await shown(f.workflowId, f.waitId, e);
    expect({ line: s.line, logged: s.logged, iso: s.iso }).toEqual({
      line: 'The date had passed (Thursday 1 January 2026 at 14:00 (Pacific/Kiritimati time)), so the Enrollment went on at once.',
      logged: 'The date had passed (Thursday 1 January 2026 at 14:00 (Pacific/Kiritimati time)), so the Enrollment went on at once.',
      iso: [],
    });
  }, LONG);
});

describe('a wait for a time, and an event wait\'s time limit, said in the wait\'s zone', () => {
  it('for 90 minutes in Kiritimati: the time it ends, as the zone reads it', async () => {
    const f = await waiting('Pacific/Kiritimati', { for: { amount: 90, unit: 'minutes' } });
    const e = await enrolled(f.workflowId, f.waitId);
    const at = e.waitingOn?.until ?? '';
    expect({ ends: Math.round((Date.parse(at) - h.clock.now()) / 60_000), shown: await shown(f.workflowId, f.waitId, e) }).toEqual({ ends: 90, shown: untilShown(at, words(at, 'Pacific/Kiritimati')) });
  }, LONG);

  it("for the hours to a week past New York's next change of clocks: the hour in force at its end, not now's (EDT past the change to summer time, EST past the change back)", async () => {
    const now = h.clock.now();
    const change = nextNewYorkChange(now);
    const hours = Math.ceil((change - now) / 3_600_000) + 7 * 24;
    const f = await waiting('America/New_York', { for: { amount: hours, unit: 'hours' } });
    const e = await enrolled(f.workflowId, f.waitId);
    const at = e.waitingOn?.until ?? '';
    const said = words(at, 'America/New_York');
    const behind = newYorkBehind(Date.parse(at));
    const guard = {
      pastTheChange: Date.parse(at) > change,
      otherThanNow: behind !== newYorkBehind(now),
      hourAtTheEnd: Number(said.match(/at (\d{2}):/)?.[1]) === (new Date(at).getUTCHours() + 24 - behind) % 24,
    };
    expect({ guard, shown: await shown(f.workflowId, f.waitId, e) }).toEqual({ guard: { pastTheChange: true, otherThanNow: true, hourAtTheEnd: true }, shown: untilShown(at, said) });
  }, LONG);

  it("waiting for a reply for two days in Pago Pago: the reason and the log line say the time limit in the zone's words", async () => {
    const f = await waiting('Pacific/Pago_Pago', { event: { kind: 'reply', within: { amount: 2, unit: 'days' } }, branches: [{ id: 'replied', next: null }, { id: 'no-reply', next: null }] });
    const e = await enrolled(f.workflowId, f.waitId);
    const at = e.waitingOn?.until ?? '';
    const said = words(at, 'Pacific/Pago_Pago');
    expect({ kind: e.waitingOn?.kind ?? null, shown: await shown(f.workflowId, f.waitId, e) }).toEqual({
      kind: 'event',
      shown: { until: at, reason: `Waiting for a reply until ${said}.`, line: `Waits for a reply until ${said}.`, listed: `Waiting for a reply until ${said}.`, logged: `Waits for a reply until ${said}.`, iso: [] },
    });
  }, LONG);
});

describe("the workflow's History and Execution logs tabs", () => {
  it('show the wait in the zone\'s words, and no ISO instant', async () => {
    const { at, said } = kiritimatiNewYear();
    const f = await waiting('Pacific/Kiritimati', { until: { at } });
    await enrolled(f.workflowId, f.waitId);
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    try {
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.clock.setFixedTime(h.clock.now());
      const textOf = async (tab: string, wanted: string): Promise<string> => {
        await page.goto(browser.path('Acme', `automation/workflows/${f.workflowId}?tab=${tab}`));
        await page.getByText(wanted, { exact: false }).first().waitFor({ state: 'visible', timeout: 30_000 }).catch(() => undefined);
        return (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
      };
      const history = await textOf('history', `Waiting until ${said}.`);
      const logs = await textOf('logs', `Waits until ${said}.`);
      expect(
        { history: history.includes(`Waiting until ${said}.`), logs: logs.includes(`Waits until ${said}.`), iso: [history, logs].map((t) => t.match(ISO)?.[0] ?? null) },
        `${history.slice(0, 1500)} ## ${logs.slice(0, 1500)}`,
      ).toEqual({ history: true, logs: true, iso: [null, null] });
    } finally {
      await page.context().close().catch(() => undefined);
    }
  }, LONG);
});

describe("a drip's batch time, an interactive step's limit, a send window's opening and a webhook's next try, said in the Sub-account's zone", () => {
  const ZONE = 'Pacific/Kiritimati';
  const PURPOSE = 'informational:account';
  let zoneBefore: unknown = 'UTC';
  let number = '';
  beforeAll(async () => {
    const now = h.clock.now();
    const today = new Date(now);
    let at = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 18, 30);
    if (at <= now + 60_000) at += 24 * 60 * 60_000;
    await h.clock.advance(at - now);
    zoneBefore = ok<{ value: unknown }>(await owner().call('settings.get', { key: 'general.time-zone' }), "reading Acme's time zone").value;
    ok(await owner().call('settings.general.set', { key: 'general.time-zone', value: ZONE }), 'putting Acme on Kiritimati time');
    number = (await connectNumber(h, 'Acme')).id;
  }, LONG);
  afterAll(async () => {
    await owner().call('workflows.send-windows.update', { purpose: PURPOSE, window: null, capPerDay: null });
    await owner().call('settings.general.set', { key: 'general.time-zone', value: typeof zoneBefore === 'string' ? zoneBefore : 'UTC' });
  });

  async function flowOf(steps: Step[], settings: Record<string, unknown> = {}): Promise<string> {
    const linked = steps.map((s, i) => (('next' in s && s['next'] !== null) || 'branches' in s ? s : { ...s, next: steps[i + 1]?.id ?? null }));
    const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `Front desk ${TAG}-${++flows}`, type: PURPOSE, from: { format: 1, triggers: [], steps: linked, settings } }), 'making a workflow');
    ok(await owner().call('workflows.publish', { id: made.id }), 'publishing it');
    return made.id;
  }
  const followUp = (): Step => ({ id: key('note'), kind: 'note', body: 'Front desk follow-up' });
  const read = async (id: string): Promise<Run> => ok<Run>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');
  const otherDate = (at: string) => new Date(Date.parse(at) + 14 * 60 * 60_000).getUTCDate() !== new Date(at).getUTCDate();
  const minutesOn = (at: string) => Math.round((Date.parse(at) - h.clock.now()) / 60_000);
  const sendsPart = (r: string | null) => (r === null ? null : r.slice(r.indexOf('; it sends')));

  it("a drip letting on one an hour: the second patient waits for the next batch, exactly an hour after the first's, and every reader says when in Acme's zone, keeping the instant in waitingOn.until", async () => {
    const drip: Step = { id: key('drip'), kind: 'drip', batchSize: 1, every: { amount: 1, unit: 'hours' } };
    const f = await flowOf([drip, followUp()]);
    const first = await enrolled(f, drip.id);
    const second = await enrolled(f, drip.id);
    const at = second.waitingOn?.until ?? '';
    const firstBatch = first.log.find((l) => l.stepId === drip.id)?.output?.['release'];
    const said = words(at, ZONE);
    const reason = `Waiting for its batch (at most 1 every 1 hour), let on ${said}.`;
    const ends = minutesOn(at);
    expect({
      first: first.log.filter((l) => l.stepId === drip.id).map((l) => l.reason),
      afterFirstBatch: typeof firstBatch === 'string' ? Date.parse(at) - Date.parse(firstBatch) : `no release kept: ${JSON.stringify(first.log)}`,
      withinTheHour: ends > 0 && ends <= 60,
      otherDate: otherDate(at),
      shown: await shown(f, drip.id, second),
    }).toEqual({
      first: ['Let on at once with its batch (at most 1 every 1 hour).'],
      afterFirstBatch: 60 * 60_000,
      withinTheHour: true,
      otherDate: true,
      shown: { until: at, reason, line: reason, listed: reason, logged: reason, iso: [] },
    });
  }, LONG);

  it("an interactive step's 90 minutes for an answer, asked by text in a workflow set to the Sub-account's zone: its reason and log line say when they run out in Acme's zone", async () => {
    const ask: Step = {
      id: key('ask'),
      kind: 'interactive',
      channel: 'sms',
      channelAccountId: number,
      body: 'Would you like a reminder the day before your cleaning?',
      choices: ['Yes please', 'No thanks'],
      waitMinutes: 90,
      branches: [
        { id: 'yes', name: 'Yes please', next: null },
        { id: 'no', name: 'No thanks', next: null },
        { id: 'no-answer', next: null },
      ],
    };
    const f = await flowOf([ask], { timeZone: 'sub-account' });
    const e = await enrolled(f, ask.id, { phone: phone() });
    const at = e.waitingOn?.until ?? '';
    const said = words(at, ZONE);
    expect({ kind: e.waitingOn?.kind ?? null, ends: minutesOn(at), otherDate: otherDate(at), shown: await shown(f, ask.id, e) }, JSON.stringify(e.log)).toEqual({
      kind: 'event',
      ends: 90,
      otherDate: true,
      shown: { until: at, reason: `Waiting for an answer until ${said}.`, line: `Asked; waits for an answer until ${said}.`, listed: `Waiting for an answer until ${said}.`, logged: `Asked; waits for an answer until ${said}.`, iso: [] },
    });
  }, LONG);

  let windowed: { workflowId: string; said: string } | null = null;
  it("a send window shut at 08:30 in Acme's zone (it opens at 10:00): the email waits, and every reader says when it sends in Acme's zone, the patient keeping no zone of her own", async () => {
    ok(await owner().call('workflows.send-windows.update', { purpose: PURPOSE, window: { opens: '10:00', closes: '17:00' } }), 'setting the send window');
    try {
      const mail: Step = { id: key('mail'), kind: 'send', channel: 'email', subject: 'Your cleaning next week', body: 'See you on Tuesday.' };
      const f = await flowOf([mail, followUp()]);
      const e = await enrolled(f, mail.id);
      const at = e.waitingOn?.until ?? '';
      const said = words(at, ZONE);
      windowed = { workflowId: f, said };
      const s = await shown(f, mail.id, e);
      expect(
        { kind: e.waitingOn?.kind ?? null, opens: said.slice(said.indexOf(' at ')), otherDate: otherDate(at), until: s.until, inZone: s.reason?.includes(`in ${ZONE};`) ?? false, reason: sendsPart(s.reason), line: sendsPart(s.line), listed: sendsPart(s.listed), logged: sendsPart(s.logged), iso: s.iso },
        JSON.stringify(s),
      ).toEqual({ kind: 'send-window', opens: ` at 10:00 (${ZONE} time)`, otherDate: true, until: at, inZone: true, reason: `; it sends ${said}.`, line: `; it sends ${said}.`, listed: `; it sends ${said}.`, logged: `; it sends ${said}.`, iso: [] });
    } finally {
      ok(await owner().call('workflows.send-windows.update', { purpose: PURPOSE, window: null }), 'clearing the send window');
    }
  }, LONG);

  it("the send window's wait on the workflow's History and Execution logs tabs: in Acme's words, and no ISO instant", async () => {
    const w = windowed;
    expect(w, 'the send window test kept its workflow').not.toBeNull();
    if (w === null) return;
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    try {
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.clock.setFixedTime(h.clock.now());
      const textOf = async (tab: string): Promise<string> => {
        await page.goto(browser.path('Acme', `automation/workflows/${w.workflowId}?tab=${tab}`));
        await page.getByText(`it sends ${w.said}.`, { exact: false }).first().waitFor({ state: 'visible', timeout: 30_000 }).catch(() => undefined);
        return (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
      };
      const history = await textOf('history');
      const logs = await textOf('logs');
      expect(
        { history: history.includes(`it sends ${w.said}.`), logs: logs.includes(`it sends ${w.said}.`), iso: [history, logs].map((t) => t.match(ISO)?.[0] ?? null) },
        `${history.slice(0, 1500)} ## ${logs.slice(0, 1500)}`,
      ).toEqual({ history: true, logs: true, iso: [null, null] });
    } finally {
      await page.context().close().catch(() => undefined);
    }
  }, LONG);

  it("a daily cap of one message reached: the second email waits for the next day, said in Acme's zone from 09:00 there", async () => {
    ok(await owner().call('workflows.send-windows.update', { purpose: PURPOSE, window: null, capPerDay: 1 }), 'capping the messages a day');
    try {
      const one: Step = { id: key('mail'), kind: 'send', channel: 'email', subject: 'Your cleaning next week', body: 'See you on Tuesday.' };
      const two: Step = { id: key('mail'), kind: 'send', channel: 'email', subject: 'What to bring', body: 'Bring your insurance card.' };
      const f = await flowOf([one, two, followUp()]);
      let e = await enrolled(f, one.id);
      for (let i = 0; i < 40 && !e.log.some((l) => l.stepId === two.id); i++) {
        await h.clock.advance(2_000);
        await h.engine?.settle();
        e = await read(e.id);
      }
      const at = e.waitingOn?.until ?? '';
      const said = words(at, ZONE);
      const s = await shown(f, two.id, e);
      expect(
        { kind: e.waitingOn?.kind ?? null, opening: said.slice(said.indexOf(' at ')), until: s.until, reason: sendsPart(s.reason), line: sendsPart(s.line), listed: sendsPart(s.listed), logged: sendsPart(s.logged), iso: s.iso },
        JSON.stringify(e.log),
      ).toEqual({ kind: 'send-window', opening: ` at 09:00 (${ZONE} time)`, until: at, reason: `; it sends from ${said}.`, line: `; it sends from ${said}.`, listed: `; it sends from ${said}.`, logged: `; it sends from ${said}.`, iso: [] });
    } finally {
      ok(await owner().call('workflows.send-windows.update', { purpose: PURPOSE, window: null, capPerDay: null }), 'lifting the cap');
    }
  }, LONG);

  it('a webhook answered 503 three times: its log says in how many seconds it tries again (in 1 second, then in 2 seconds), never an instant, and then that it was tried three times', async () => {
    const host = `recall-${TAG}.baysidedental.example`;
    const hook: Step = { id: key('hook'), kind: 'webhook', method: 'POST', url: `https://${host}/recalls`, body: { patient: '{{contact.id}}' } };
    const f = await flowOf([hook, followUp()]);
    const lastLine = (r: Run) => r.log.filter((l) => l.stepId === hook.id).map((l) => `${l.outcome}: ${l.reason ?? ''}`).at(-1) ?? null;
    const tries: (string | null)[] = [];
    const enrollment = Promise.withResolvers<string>();
    let calls = 0;
    h.fakes.http.serve(host, async () => {
      if (++calls > 1) tries.push(lastLine(await read(await enrollment.promise)));
      return { status: 503, body: { error: 'The recall system is busy.' } };
    });
    const id = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: f, recordIds: [await person()] }), 'enrolling').enrollments[0]?.id ?? '';
    enrollment.resolve(id);
    await expect.poll(async () => (await read(id)).status, { timeout: 30_000 }).toBe('finished');
    const e = await read(id);
    tries.push(lastLine(e));
    const s = await shown(f, hook.id, e);
    expect({ calls, tries, iso: s.iso }, JSON.stringify(e.log)).toEqual({
      calls: 3,
      tries: [`waiting: ${host} answered 503. Trying again in 1 second.`, `waiting: ${host} answered 503. Trying again in 2 seconds.`, `failed: ${host} answered 503. It was tried 3 times.`],
      iso: [],
    });
  }, LONG);
});
