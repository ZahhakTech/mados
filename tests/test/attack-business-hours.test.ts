// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { answered, draftAgent, mark, ok, onChannel, rest, script, until, type Harness, type Outcome } from './attack-ai.ts';
import { ADMIN, OWNER, acmeMain, bootInjection, pause, person, smsIn, tag, type Person } from './attack-prompt-injection.ts';
import { loggedBy } from './attack-records.ts';

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
type Day = (typeof DAYS)[number];
interface Window {
  opens: string;
  closes: string;
}
interface Hours {
  weekly: { day: Day; windows: Window[] }[];
  exceptions?: { date: string; windows: Window[]; name?: string }[];
}
interface HoursOut {
  hours: { timeZone: string; weekly: Hours['weekly']; exceptions: NonNullable<Hours['exceptions']> } | null;
  text: string | null;
  source?: 'default' | 'account' | 'sub-account';
}

const LONDON = 'Europe/London';
const LA = 'America/Los_Angeles';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let h: Harness;
let tests = 0;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

function fresh(): void {
  h.currentStep = `attack-business-hours.${++tests}`;
}

const admin = () => rest(h, ADMIN);
const code = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);
const said = (o: Outcome): string => (o.ok ? 'ok' : JSON.stringify(o.error));

const everyDay = (opens: string, closes: string, exceptions: NonNullable<Hours['exceptions']> = []): Hours => ({ weekly: DAYS.map((day) => ({ day, windows: [{ opens, closes }] })), exceptions });

async function setHours(hours: Hours | null, who = ADMIN): Promise<Outcome> {
  return rest(h, who).call('settings.business-hours.set', { hours });
}
async function getHours(who = ADMIN): Promise<HoursOut> {
  return ok<HoursOut>(await rest(h, who).call('settings.business-hours.get', {}), 'reading the business hours');
}
async function setZone(zone: string): Promise<void> {
  ok(await admin().call('settings.general.set', { key: 'general.time-zone', value: zone }), `setting Acme's time zone to ${zone}`);
}

function localParts(zone: string, at: number): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

async function placeAt(zone: string, time: string): Promise<number> {
  const now = h.clock.now();
  let t = Math.ceil((now + MINUTE) / MINUTE) * MINUTE;
  const end = t + 2 * DAY;
  while (localParts(zone, t).time !== time) {
    t += MINUTE;
    if (t > end) throw new Error(`no ${time} in ${zone} within two days`);
  }
  await h.clock.advance(t - h.clock.now());
  return h.clock.now();
}

const dateIn = (zone: string, days: number): string => localParts(zone, h.clock.now() + days * DAY).date;

async function silentAgent(definition: Record<string, unknown> = {}): Promise<{ id: string }> {
  const agent = await draftAgent(h, `Desk ${tag()}`, { instructions: { prompt: 'Answer questions about Acme politely.' }, outsideHours: 'silent', ...definition });
  ok(await admin().call('live-ai-agents.publish', { id: agent.id }), 'publishing the agent');
  await onChannel(h, agent.id, (await acmeMain(h)).id);
  return agent;
}

async function textsIn(what: string, expectReply: boolean): Promise<{ replied: boolean; contact: Person; prompts: string }> {
  const contact = await person(h, `Ada${tag().slice(0, 4)}`);
  const sms = h.fakes.sms.sent.length;
  const m = mark(h);
  script(h, [{ text: `Thanks for your text (${what}).` }]);
  await smsIn(h, contact, `Hello, are you open? (${what})`);
  await h.engine?.settle();
  const replies = () => h.fakes.sms.sent.slice(sms).filter((s) => s.to === contact.phone);
  if (expectReply) {
    await until(() => Promise.resolve(replies().length > 0 ? true : null), `${what}: the agent's reply`).catch(() => null);
  } else {
    const end = Date.now() + 4_000;
    while (replies().length === 0 && Date.now() < end) await pause(200);
    await h.engine?.settle();
  }
  const prompts = h.fakes.ai.calls
    .slice(m)
    .filter((c) => c.kind !== 'embed')
    .map((c) => c.prompt)
    .join('\n');
  return { replied: replies().length > 0 || answered(h, m).some((c) => c.prompt.includes(what)), contact, prompts };
}

async function replies(what: string): Promise<void> {
  expect((await textsIn(what, true)).replied, `${what}: the agent replies`).toBe(true);
}
async function waits(what: string): Promise<void> {
  expect((await textsIn(what, false)).replied, `${what}: the agent stays silent, the text waits for a person`).toBe(false);
}

async function hoursLines(): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: string }>(
    `SELECT count(*) AS n FROM activity_log_lines WHERE sub_account_id = $1 AND (coalesce(after::text, '') LIKE '%general.business-hours%' OR coalesce(before::text, '') LIKE '%general.business-hours%')`,
    [h.world.subAccount('Acme').id],
  );
  return Number(rows[0]?.n ?? 0);
}

describe('business hours', () => {
  it('set and get round-trip in the Sub-account zone, with the words, and settings.get and custom-values.list show the same; a repeat is kept', async () => {
    fresh();
    await setZone(LONDON);
    const holiday = dateIn(LONDON, 40);
    const shortDay = dateIn(LONDON, 50);
    const hours: Hours = {
      weekly: [...(['mon', 'tue', 'wed', 'thu', 'fri'] as const).map((day) => ({ day, windows: [{ opens: '09:00', closes: '17:00' }] })), { day: 'sat', windows: [{ opens: '10:00', closes: '14:00' }] }],
      exceptions: [
        { date: holiday, windows: [], name: 'Founders Day' },
        { date: shortDay, windows: [{ opens: '10:00', closes: '12:00' }] },
      ],
    };
    const set = ok<HoursOut>(await setHours(hours), 'setting the business hours');
    expect(set.hours, 'the answer holds the hours in Acme zone').toEqual({ timeZone: LONDON, weekly: hours.weekly, exceptions: hours.exceptions });
    const got = await getHours();
    expect(got, 'get answers what set answered').toEqual(set);
    const text = got.text ?? '';
    for (const words of ['Monday', 'Friday', '09:00', '17:00', 'Saturday', '10:00', '14:00', 'Sunday', LONDON, holiday, 'Founders Day', shortDay, '12:00']) {
      expect(text, `the words name ${words}`).toContain(words);
    }
    expect(text, 'Sunday is said to be closed').toMatch(/Sunday closed/);

    const setting = ok<{ value: unknown; source: string; locked: boolean; editable: boolean }>(await admin().call('settings.get', { key: 'general.business-hours' }), 'settings.get');
    expect(setting.value, 'settings.get shows the stored hours').toEqual({ weekly: hours.weekly, exceptions: hours.exceptions });
    expect({ source: setting.source, locked: setting.locked, editable: setting.editable }).toEqual({ source: 'sub-account', locked: false, editable: true });

    const listed = ok<{ businessHours: string | null }>(await admin().call('custom-values.list', {}), 'custom-values.list');
    expect(listed.businessHours, 'custom-values.list answers the same words').toBe(text);

    const before = await hoursLines();
    const again = ok<HoursOut>(await setHours(hours), 'the same set again');
    expect(again, 'a repeat answers the same').toEqual(set);
    expect(await hoursLines(), 'a repeat leaves no Activity log line').toBe(before);
  });

  it('refuses a window that closes before it opens, a day given twice and a date given twice as invalid_input under hours, storing nothing', async () => {
    fresh();
    await setZone(LONDON);
    const kept = everyDay('08:00', '18:00');
    ok(await setHours(kept), 'the hours in force');
    const held = await getHours();
    const bad: [string, Hours][] = [
      ['a window closing before it opens', { weekly: [{ day: 'mon', windows: [{ opens: '17:00', closes: '09:00' }] }] }],
      ['a window closing as it opens', { weekly: [{ day: 'mon', windows: [{ opens: '09:00', closes: '09:00' }] }] }],
      ['an exception window closing before it opens', { weekly: [], exceptions: [{ date: dateIn(LONDON, 9), windows: [{ opens: '15:00', closes: '11:00' }] }] }],
      [
        'a day given twice',
        {
          weekly: [
            { day: 'mon', windows: [{ opens: '09:00', closes: '12:00' }] },
            { day: 'mon', windows: [{ opens: '13:00', closes: '17:00' }] },
          ],
        },
      ],
      [
        'a date given twice',
        {
          weekly: [{ day: 'tue', windows: [{ opens: '09:00', closes: '17:00' }] }],
          exceptions: [
            { date: dateIn(LONDON, 20), windows: [] },
            { date: dateIn(LONDON, 20), windows: [{ opens: '10:00', closes: '11:00' }], name: 'Late start' },
          ],
        },
      ],
    ];
    for (const [what, hours] of bad) {
      const outcome = await setHours(hours);
      expect(code(outcome), `${what}: ${said(outcome)}`).toBe('invalid_input');
      const fields = outcome.ok ? [] : (outcome.error.fields ?? []);
      expect(
        fields.some((f) => String(f.path).startsWith('hours')),
        `${what}: the refusal names a field under hours (${JSON.stringify(fields)})`,
      ).toBe(true);
      expect(await getHours(), `${what}: nothing changed`).toEqual(held);
    }
  });

  it('null clears the hours: get answers null hours and text, and custom-values.list null', async () => {
    fresh();
    ok(await setHours(everyDay('09:00', '17:00')), 'some hours first');
    const cleared = ok<HoursOut>(await setHours(null), 'clearing them');
    expect(cleared).toEqual({ hours: null, text: null, source: 'sub-account' });
    expect(await getHours()).toEqual({ hours: null, text: null, source: 'sub-account' });
    const listed = ok<{ businessHours: string | null }>(await admin().call('custom-values.list', {}), 'custom-values.list');
    expect(listed.businessHours).toBeNull();
    ok(await setHours(null), 'clearing them again is kept');
  });

  it("changing the Sub-account's time zone moves when it is open: an agent with no working hours replies inside the hours and waits outside them", async () => {
    fresh();
    await setZone(LONDON);
    ok(await setHours(everyDay('09:00', '17:00')), 'every day 09:00 to 17:00');
    await silentAgent();

    await placeAt(LONDON, '12:30');
    await replies('London 12:30, inside the hours');
    await placeAt(LONDON, '20:30');
    await waits('London 20:30, outside the hours');

    await setZone(LA);
    expect((await getHours()).hours?.timeZone, 'the hours are now read in the new zone').toBe(LA);
    expect((await getHours()).text ?? '', 'the words name the new zone').toContain(LA);
    await replies('Los Angeles 12:30 after the zone change, inside the hours');

    await placeAt(LA, '04:30');
    expect(localParts(LONDON, h.clock.now()).time, 'which is 12:30 in London').toBe('12:30');
    await waits('Los Angeles 04:30 (London 12:30), outside the hours in the new zone');

    await setZone(LONDON);
    await replies('back in London zone at 12:30, inside the hours again');
  });

  it('{{business.hours}} and {{hours}} fill with the words in an email and in an agent brief; with none set they are empty or their fallback', async () => {
    fresh();
    await setZone(LONDON);
    const set = ok<HoursOut>(await setHours(everyDay('07:00', '19:00')), 'the hours');
    const words = set.text ?? '';
    expect(words).not.toBe('');
    const ada = await person(h, 'Ada');

    const send = async (body: string) => {
      const sent = h.fakes.email.sent.length;
      const subject = `Hours ${tag()}`;
      ok(await admin().call('conversations.send', { contactId: ada.id, channel: 'email', subject, body }), 'emailing Ada');
      const mail = await until(() => Promise.resolve(h.fakes.email.sent.slice(sent).find((m) => m.subject === subject) ?? null), 'the email to Ada');
      return mail.text ?? mail.html ?? '';
    };

    const filled = await send('Our hours: [{{business.hours}}] or [{{ hours }}] or [{{business.hours|ask us}}].');
    expect(filled, '{{business.hours}} carries the words').toContain(`[${words}] or [${words}] or [${words}]`);
    expect(filled, 'no merge field is left in the email').not.toContain('{{');

    await silentAgent({ outsideHours: 'reply', instructions: { prompt: 'Answer questions about Acme. Our hours are {{business.hours}}.' } });
    const { prompts } = await textsIn('the brief', true);
    expect(prompts, "the agent's brief reaches the model with the words").toContain(`Our hours are ${words}.`);

    ok(await setHours(null), 'clearing the hours');
    const empty = await send('Our hours: [{{business.hours}}] or [{{hours}}] or [{{business.hours|ask us}}] or [{{hours|call us}}].');
    expect(empty, 'with none set: empty, or the fallback').toContain('Our hours: [] or [] or [ask us] or [call us].');
  });

  it("regression: a workflow send fills {{business.hours}} and {{hours}} with the Sub-account's hours", async () => {
    fresh();
    await setZone(LONDON);
    const words = ok<HoursOut>(await setHours(everyDay('08:30', '18:30')), 'the hours').text ?? '';
    const ada = await person(h, 'Ada');
    const subject = `Workflow hours ${tag()}`;
    const send = { id: `mail${tag()}`, kind: 'send', channel: 'email', subject, body: 'Our hours: [{{business.hours}}] or [{{hours|ask us}}].', next: null };
    const made = ok<{ id: string }>(await admin().call('workflows.create', { name: `Hours ${tag()}`, type: 'informational:account', from: { format: 1, triggers: [], steps: [send], settings: {} } }), 'creating the workflow');
    ok(await admin().call('workflows.publish', { id: made.id }), 'publishing the workflow');
    const sent = h.fakes.email.sent.length;
    ok(await admin().call('workflows.enrol', { workflowId: made.id, recordIds: [ada.id] }), 'enrolling Ada');
    const mail = await until(async () => {
      await h.engine?.settle();
      return h.fakes.email.sent.slice(sent).find((m) => m.subject === subject) ?? null;
    }, "the workflow's email to Ada", 30_000);
    expect(mail.text ?? mail.html ?? '', 'the workflow email carries the words').toContain(`Our hours: [${words}] or [${words}].`);
  });

  it("a day of the week is the Sub-account's day: open only on its weekday, and a date's own windows open a day the week closes", async () => {
    fresh();
    await setZone(LA);
    await silentAgent();
    const t1 = await placeAt(LA, '20:30');
    const weekday = new Intl.DateTimeFormat('en-US', { timeZone: LA, weekday: 'short' }).format(new Date(t1)).toLowerCase().slice(0, 3) as Day;
    expect(DAYS, `the weekday ${weekday}`).toContain(weekday);
    const tomorrow = localParts(LA, t1 + DAY).date;
    const set = ok<HoursOut>(
      await setHours({ weekly: [{ day: weekday, windows: [{ opens: '00:00', closes: '24:00' }] }], exceptions: [{ date: tomorrow, windows: [{ opens: '10:00', closes: '12:00' }], name: 'Short day' }] }),
      `open all ${weekday} only, and 10:00 to 12:00 on ${tomorrow}`,
    );
    const name = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' }[weekday];
    expect(set.text ?? '', 'the words name the day').toContain(`${name} 00:00 to 24:00`);
    await replies(`Los Angeles ${weekday} 20:30, its open day`);
    await placeAt(LA, '11:30');
    await replies(`Los Angeles ${tomorrow} 11:30, inside the date's own window`);
    await placeAt(LA, '15:30');
    await waits(`Los Angeles ${tomorrow} 15:30, outside the date's own window`);
  });

  it("regression: the Account locks business hours, and Acme's Admin's change is refused", async () => {
    fresh();
    await setZone(LONDON);
    ok(await setHours(everyDay('09:00', '17:00')), "Acme's own hours");
    const account = rest(h, OWNER, null);
    const value = everyDay('10:00', '16:00');
    const item = ok<{ id: string }>(
      await account.call('shared-items.create', { kind: 'setting', name: `Hours ${tag()}`, key: 'general.business-hours', definition: { value } }),
      'the Account making the hours a Shared item',
    );
    const acme = h.world.subAccount('Acme').id;
    try {
      const linked = await account.call('shared-items.link', { id: item.id, subAccountIds: [acme] });
      const locked = await account.call('shared-items.lock', { id: item.id, locked: true });
      expect(code(locked), `the Account locks it: ${said(locked)}`).toBe('ok');
      const read = ok<{ source: string; locked: boolean; editable: boolean }>(await admin().call('settings.get', { key: 'general.business-hours' }), 'settings.get');
      const outcome = await setHours(everyDay('00:00', '24:00'));
      const after = await getHours();
      expect(code(outcome), `Acme's Admin changing the locked hours (link: ${said(linked)}; settings.get: ${JSON.stringify(read)})`).toBe('forbidden');
      expect(after.hours?.weekly, "the Account's hours stay").toEqual(value.weekly);
    } finally {
      await account.call('shared-items.lock', { id: item.id, locked: false });
      await account.call('shared-items.unlink', { id: item.id, subAccountIds: [acme] });
    }
  });

  it("the agent's own workingHours win over the business hours, and with no business hours an agent with none is always open", async () => {
    fresh();
    await setZone(LONDON);
    ok(await setHours(everyDay('09:00', '17:00')), 'business hours 09:00 to 17:00');
    await placeAt(LONDON, '12:30');

    await silentAgent({ workingHours: { timeZone: LONDON, weekly: DAYS.map((day) => ({ day, windows: [{ opens: '02:00', closes: '03:00' }] })), exceptions: [] } });
    await waits('London 12:30, inside the business hours but outside its own');

    await placeAt(LONDON, '21:30');
    await silentAgent({ workingHours: { timeZone: LONDON, weekly: DAYS.map((day) => ({ day, windows: [{ opens: '00:00', closes: '24:00' }] })), exceptions: [] } });
    await replies('London 21:30, outside the business hours but inside its own');

    ok(await setHours(null), 'clearing the business hours');
    await silentAgent();
    await placeAt(LONDON, '03:30');
    await replies('London 03:30 with no hours at all');
  });

  it('a User on the built-in User Role (Sam) may read but not change the business hours', async () => {
    fresh();
    ok(await setHours(everyDay('09:00', '17:00')), "Acme's hours");
    const held = await getHours();
    const outcome = await setHours(null, 'Sam');
    expect(code(outcome), `Sam clearing the hours: ${said(outcome)}`).toBe('forbidden');
    const changed = await setHours(everyDay('00:00', '24:00'), 'Sam');
    expect(code(changed), `Sam opening all day: ${said(changed)}`).toBe('forbidden');
    expect(await getHours(), 'nothing changed').toEqual(held);
    expect(await getHours('Sam'), 'Sam reads the same').toEqual(held);
  });

  it('a window across midnight is refused; one closing at 24:00 is kept as 24:00 and is open until midnight, not after', async () => {
    fresh();
    await setZone(LONDON);
    const across = await setHours({ weekly: [{ day: 'fri', windows: [{ opens: '22:00', closes: '02:00' }] }] });
    expect(code(across), `a window from 22:00 to 02:00: ${said(across)}`).toBe('invalid_input');
    const opens24 = await setHours({ weekly: [{ day: 'fri', windows: [{ opens: '24:00', closes: '24:00' }] }] });
    expect(code(opens24), `a window opening at 24:00: ${said(opens24)}`).toBe('invalid_input');
    const late = await setHours({ weekly: [{ day: 'fri', windows: [{ opens: '24:01', closes: '24:30' }] }] });
    expect(code(late), `a time past 24:00: ${said(late)}`).toBe('invalid_input');

    const evenings = everyDay('22:00', '24:00');
    const set = ok<HoursOut>(await setHours(evenings), 'every evening 22:00 to 24:00');
    expect(set.hours?.weekly, '24:00 is kept as given').toEqual(evenings.weekly);
    await silentAgent();
    await placeAt(LONDON, '23:30');
    await replies('London 23:30, inside 22:00 to 24:00');
    await placeAt(LONDON, '00:30');
    await waits('London 00:30, after 24:00');
  });

  it("an exception's date counts in the Sub-account's zone: its evening is still that date, though it is the next day in UTC", async () => {
    fresh();
    await setZone(LA);
    await silentAgent();
    const t1 = await placeAt(LA, '20:30');
    const laDate = localParts(LA, t1).date;
    const utcDate = localParts('UTC', t1).date;
    expect(utcDate, 'the UTC date is the next day').not.toBe(laDate);
    ok(await setHours(everyDay('00:00', '24:00', [{ date: utcDate, windows: [], name: 'Closed day' }])), "open all day, closed on the UTC date that is tomorrow in Los Angeles");
    await replies(`Los Angeles ${laDate} 20:30 (UTC ${utcDate}): open, the closed date is tomorrow here`);
    await h.clock.advance(DAY);
    expect(localParts(LA, h.clock.now()).date, 'a day on').toBe(utcDate);
    await waits(`Los Angeles ${utcDate} 20:30: the closed date here`);
    expect((await getHours()).text ?? '', 'the words say the closed date').toContain(utcDate);
  });

  it("a first { hours: null } where none is set is stored as the Sub-account's own: one entry making it, source sub-account; its undo reads the default again", async () => {
    const cedar = rest(h, 'Cedar Admin', 'Cedar');
    const read = async () => ok<HoursOut>(await cedar.call('settings.business-hours.get', {}), "reading Cedar's hours");
    const before = await read();
    expect(before, 'Cedar has no hours: the default').toEqual({ hours: null, text: null, source: 'default' });
    const { outcome, entries, lines } = await loggedBy(h, 'settings.business-hours.set', () => cedar.call('settings.business-hours.set', { hours: null }));
    expect(outcome.ok ? outcome.data : said(outcome), 'it succeeds, answering none of its own').toEqual({ hours: null, text: null, source: 'sub-account' });
    const after = await read();
    const entryId = outcome.ok ? outcome.operation?.entryId : undefined;
    ok(await cedar.call('activity-log.undo', { entryId }), 'undoing it');
    expect({ entries, made: lines.length === 1 && lines[0]?.before === null, after: after.source, undone: await read() }).toEqual({ entries: 1, made: true, after: 'sub-account', undone: before });
  });
});
