// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { ADMIN, allDay, book, freshDay, roomCalendar } from './attack-calendars.ts';
import { NO_SETTINGS, OWNER, asRole, entryOf, ok, rest } from './attack-records.ts';
import { key, live, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await h.pools.admin.query(`
    CREATE TABLE IF NOT EXISTS public.e2e_score_firings (seen_at timestamptz NOT NULL DEFAULT clock_timestamp(), row jsonb NOT NULL);
    CREATE OR REPLACE FUNCTION public.e2e_score_firing() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
    BEGIN
      IF NEW.tool = 'contacts.engagement-score.apply' THEN INSERT INTO public.e2e_score_firings (row) VALUES (to_jsonb(NEW)); END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS e2e_score_firing ON engine.scheduled_event;
    CREATE TRIGGER e2e_score_firing AFTER INSERT ON engine.scheduled_event FOR EACH ROW EXECUTE FUNCTION public.e2e_score_firing();
  `);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 10 * 60_000;
const DAY = 86_400_000;
const owner = () => rest(h, OWNER);
const admin = () => rest(h, ADMIN);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const said = (o: Outcome) => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message.slice(0, 200)}`);
const codeOf = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
let n = 0;

const POINTS = {
  'email-opened': 1,
  'email-clicked': 2,
  'form-submitted': 4,
  'appointment-booked': 8,
  'page-visited': 16,
  'payment-received': 32,
  'message-received': 64,
} as const;
type ScoreEvent = keyof typeof POINTS;

interface Rule {
  id: string;
  event: ScoreEvent;
  points: number;
  calendarId?: string;
  cap: { points: number; days: number | null } | null;
}

async function setRules(rules: Record<string, unknown>[]): Promise<Rule[]> {
  return ok<{ rules: Rule[] }>(await owner().call('contacts.engagement-score.rules.set', { rules }), 'the Owner setting the scoring rules').rules;
}

async function patient(firstName: string, lastName: string, phone = false): Promise<{ id: string; email: string; phone: string | null }> {
  const email = `${firstName}.${lastName}.${key('p')}@baysidedental.example`.toLowerCase().replace(/[^a-z0-9.@-]/g, '');
  const number = phone ? `+1312555${String(1000 + (Date.now() % 8000) + ++n).slice(-4)}` : null;
  const made = ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email, ...(number === null ? {} : { phone: number }) }), `adding ${firstName} ${lastName}`);
  return { id: made.id, email, phone: number };
}

async function contactOf(id: string): Promise<Record<string, unknown> & { version: number }> {
  return ok<Record<string, unknown> & { version: number }>(await owner().call('contacts.get', { id }), 'the Owner reading the Contact');
}
const scoreOf = async (id: string): Promise<unknown> => (await contactOf(id))['engagementScore'];
async function scoreVersionOf(id: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ v: string }>('SELECT version::text AS v FROM contact_scores WHERE contact_id = $1', [id]);
  return Number(rows[0]?.v ?? 0);
}
async function scoreLinesOf(id: string, from: number): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM activity_log_lines WHERE record_kind = 'contact-score' AND record_id = $1 AND version_after > $2", [id, from]);
  return Number(rows[0]?.n ?? 0);
}

async function settle(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await h.engine?.settle();
    await pause(100);
  }
}

async function scoreReaching(id: string, want: number, ms = 30_000): Promise<unknown> {
  let now = await scoreOf(id);
  for (const until = Date.now() + ms; now !== want && Date.now() < until; ) {
    await settle(1);
    await pause(200);
    now = await scoreOf(id);
  }
  return now;
}

async function countedFor(id: string, labels: Map<string, string>): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ rule: string; points: number }>('SELECT rule_id::text AS rule, points FROM contact_score_events WHERE contact_id = $1 ORDER BY counted_at, rule_id', [id]);
  return rows.map((r) => `${labels.get(r.rule) ?? r.rule} ${r.points}`).sort();
}
const labelsOf = (rules: Rule[], label: (r: Rule) => string = (r) => r.event) => new Map(rules.map((r) => [r.id, label(r)]));

async function handAgain(contactIds: string[], fresh = false): Promise<number> {
  const { rows } = await h.pools.admin.query<{ row: Record<string, unknown> }>(
    "SELECT row FROM public.e2e_score_firings WHERE row ->> 'record_id' = ANY ($1::text[]) AND row ->> 'key' NOT LIKE '%:again:%' ORDER BY seen_at",
    [contactIds],
  );
  for (const { row } of rows) {
    const data = row['data'] as Record<string, unknown>;
    const facts = (data['facts'] ?? {}) as Record<string, unknown>;
    const copy = {
      ...row,
      key: `${String(row['key'])}:again:${++n}`,
      event_id: null,
      attempts: 0,
      data: fresh ? { ...data, facts: { ...facts, eventId: (await h.pools.admin.query<{ id: string }>('SELECT gen_random_uuid()::text AS id')).rows[0]?.id } } : data,
    };
    await h.pools.admin.query('INSERT INTO engine.scheduled_event SELECT * FROM jsonb_populate_record(NULL::engine.scheduled_event, $1::jsonb)', [JSON.stringify(copy)]);
  }
  return rows.length;
}

async function workflow(trigger: { kind: string; options?: Record<string, unknown> } | null, steps: Step[], reentry = false): Promise<string> {
  const linked = steps.map((s, i) => ({ ...s, next: steps[i + 1]?.id ?? null }));
  const triggers = trigger === null ? [] : [{ id: key('t'), kind: trigger.kind, options: trigger.options ?? {}, filter: null, start: linked[0]?.id ?? null }];
  return (await live(h, { format: 1, triggers, steps: linked, settings: reentry ? { reentry: true } : {} })).id;
}
async function runsOf(workflowId: string, recordId: string): Promise<number> {
  const listed = ok<{ enrollments: { test?: boolean }[] }>(await owner().call('workflows.enrollments.list', { workflowId, recordId, limit: 50 }), 'listing the runs');
  return listed.enrollments.filter((e) => e.test !== true).length;
}
async function notesOn(id: string): Promise<string[]> {
  const listed = ok<{ entries: { summary: string }[] }>(await owner().call('records.timeline.list', { recordId: id, types: ['note'] }), 'reading the notes');
  return listed.entries.map((e) => e.summary).sort();
}
const modify = (id: string, action: 'add' | 'subtract' | 'set', points: number, who = owner()) => who.call('contacts.engagement-score.modify', { id, action, points });

const booking = (calendarId: string, contactId: string, day: string, time: string) => book(admin(), { calendarId, contactId, start: `${day}T${time}:00.000Z` }, `booking at ${time}`);
const run = <T = void>(name: string, given: Record<string, string>) => attackCheck<T>('engagement-score.ts', name, { h, expect: acceptanceExpect, given });

describe('every rule counts its event once', () => {
  it("regression: each of the seven events, done by a Contact of its own, gives exactly its rule's points once (a rule narrowed to another Calendar nothing); a relay redelivery and every firing handed to the apply tool again change no score and count nothing more; a firing handed on with a new event counts once more", async () => {
    const { cal } = await roomCalendar(h, { hours: allDay('UTC') }, 'UTC');
    const other = (await roomCalendar(h, { hours: allDay('UTC') }, 'UTC')).cal;
    const rules = await setRules([...Object.entries(POINTS).map(([event, points]) => ({ event, points })), { event: 'appointment-booked', points: 128, calendarId: other.id }]);
    const labels = labelsOf(rules, (r) => (r.calendarId === undefined ? r.event : 'another Calendar'));
    await settle();
    const mark = await h.engine!.relay.mark();
    const who = {
      'email-opened': await patient('Olivia', 'Bennett'),
      'email-clicked': await patient('Marcus', 'Webb'),
      'form-submitted': await patient('Priya', 'Raman'),
      'appointment-booked': await patient('Tomas', 'Herrera'),
      'page-visited': await patient('Hannah', 'Okoro'),
      'payment-received': await patient('Daniel', 'Fischer'),
      'message-received': await patient('Mei', 'Lin', true),
    };
    const given = (p: { id: string; email: string; phone: string | null }) => ({ contactId: p.id, email: p.email, ...(p.phone === null ? {} : { phone: p.phone }) });
    await run('an email the Contact opens', given(who['email-opened']));
    await run('an email the Contact clicks', given(who['email-clicked']));
    await run('a form the Contact sends', given(who['form-submitted']));
    await booking(cal.id, who['appointment-booked'].id, freshDay(1), '09:00');
    await run('a page the Contact views', given(who['page-visited']));
    await run('an invoice the Contact pays', given(who['payment-received']));
    await run('a text the Contact sends', given(who['message-received']));
    const want: Record<ScoreEvent, { score: number; counted: string[] }> = {
      'email-opened': { score: 1, counted: ['email-opened 1'] },
      'email-clicked': { score: 2, counted: ['email-clicked 2'] },
      'form-submitted': { score: 4, counted: ['form-submitted 4'] },
      'appointment-booked': { score: 8, counted: ['appointment-booked 8'] },
      'page-visited': { score: 20, counted: ['form-submitted 4', 'page-visited 16'] },
      'payment-received': { score: 32, counted: ['payment-received 32'] },
      'message-received': { score: 64, counted: ['message-received 64'] },
    };
    const read = async () => {
      const out: Record<string, { score: unknown; counted: string[] }> = {};
      for (const [event, p] of Object.entries(who)) out[event] = { score: await scoreReaching(p.id, want[event as ScoreEvent].score), counted: await countedFor(p.id, labels) };
      return out;
    };
    const first = await read();
    await h.engine!.relay.rewind(mark);
    await settle(4);
    const afterRedelivery = await read();
    const ids = Object.values(who).map((p) => p.id);
    const sources = (await h.pools.admin.query<{ id: string }>("SELECT DISTINCT row -> 'data' -> 'facts' ->> 'eventId' AS id FROM public.e2e_score_firings WHERE row ->> 'record_id' = ANY ($1::text[])", [ids])).rows.map((r) => r.id);
    const redelivered = sources.filter((id) => h.engine!.relay.deliveries(id) >= 2).length;
    const handed = await handAgain(ids);
    await settle(4);
    const afterHandedAgain = await read();
    const fresh = await handAgain([who['appointment-booked'].id], true);
    const freshScore = await scoreReaching(who['appointment-booked'].id, 16);
    console.log(`ENGAGEMENT-SCORE seven events ${JSON.stringify({ first, afterRedelivery, sources: sources.length, redelivered, handed, afterHandedAgain, fresh, freshScore })}`);
    expect({ first, afterRedelivery, redeliveredAll: sources.length >= 7 && redelivered === sources.length, afterHandedAgain, handedAll: handed >= 8, fresh, freshScore }).toEqual({
      first: want,
      afterRedelivery: want,
      redeliveredAll: true,
      afterHandedAgain: want,
      handedAll: true,
      fresh: 1,
      freshScore: 16,
    });
  }, SLOW);
});

describe('the "engagement score changed" trigger', () => {
  it("regression: a workflow on crossing above 30 starts once as the score lands on 30 by hand and once as a rule's count takes another Contact from 25 to 33, one on crossing below 20 once as it drops to 19 (not at 20), one on any change once per change; a relay redelivery of every change starts none again", async () => {
    const { cal } = await roomCalendar(h, { hours: allDay('UTC') }, 'UTC');
    await setRules([{ event: 'appointment-booked', points: 8 }]);
    const above = await workflow({ kind: 'engagement-score.changed', options: { crosses: 'above', threshold: 30 } }, [{ id: key('n'), kind: 'note', body: 'Crossed above: {{trigger.from}} to {{trigger.to}}' }], true);
    const below = await workflow({ kind: 'engagement-score.changed', options: { crosses: 'below', threshold: 20 } }, [{ id: key('n'), kind: 'note', body: 'Crossed below: {{trigger.from}} to {{trigger.to}}' }], true);
    const any = await workflow({ kind: 'engagement-score.changed' }, [{ id: key('n'), kind: 'note', body: 'Changed by {{trigger.change}}' }], true);
    const grace = await patient('Grace', 'Liu');
    const kofi = await patient('Kofi', 'Mensah');
    ok(await modify(kofi.id, 'set', 25), "the Owner setting Kofi's score to 25");
    await settle(2);
    const since = { grace: await scoreVersionOf(grace.id), kofi: await scoreVersionOf(kofi.id) };
    const mark = await h.engine!.relay.mark();
    const moves: [('add' | 'subtract'), number][] = [['add', 25], ['add', 5], ['add', 10], ['subtract', 20], ['subtract', 1]];
    const scores: unknown[] = [];
    for (const [action, points] of moves) {
      scores.push(said(await modify(grace.id, action, points)) === 'ok' ? await scoreOf(grace.id) : 'refused');
      await settle(2);
    }
    await booking(cal.id, kofi.id, freshDay(7), '09:00');
    const kofiScore = await scoreReaching(kofi.id, 33);
    await settle(2);
    const runs = async () => ({
      grace: { above: await runsOf(above, grace.id), below: await runsOf(below, grace.id), any: await runsOf(any, grace.id) },
      kofi: { above: await runsOf(above, kofi.id), below: await runsOf(below, kofi.id), any: await runsOf(any, kofi.id) },
    });
    const beforeRedelivery = await runs();
    await h.engine!.relay.rewind(mark);
    await settle(4);
    const afterRedelivery = await runs();
    const { rows: notices } = await h.pools.admin.query<{ id: string }>(
      "SELECT event_id::text AS id FROM outbox_events WHERE kind = 'change' AND record_kind = 'contact-score' AND ((record_id = $1 AND record_version > $2) OR (record_id = $3 AND record_version > $4))",
      [grace.id, since.grace, kofi.id, since.kofi],
    );
    const redelivered = notices.filter((r) => h.engine!.relay.deliveries(r.id) >= 2).length;
    const out = { scores, kofiScore, beforeRedelivery, afterRedelivery, notices: notices.length, redelivered, notes: { grace: await notesOn(grace.id), kofi: await notesOn(kofi.id) } };
    console.log(`ENGAGEMENT-SCORE crossing ${JSON.stringify(out)}`);
    const counts = { grace: { above: 1, below: 1, any: 5 }, kofi: { above: 1, below: 0, any: 2 } };
    expect({ scores, kofiScore, beforeRedelivery, afterRedelivery, redeliveredAll: notices.length > 0 && redelivered === notices.length, notes: out.notes }).toEqual({
      scores: [25, 30, 40, 20, 19],
      kofiScore: 33,
      beforeRedelivery: counts,
      afterRedelivery: counts,
      redeliveredAll: true,
      notes: {
        grace: ['Changed by -1', 'Changed by -20', 'Changed by 10', 'Changed by 25', 'Changed by 5', 'Crossed above: 25 to 30', 'Crossed below: 20 to 19'],
        kofi: ['Changed by 25', 'Changed by 8', 'Crossed above: 25 to 33'],
      },
    });
  }, SLOW);

  it("regression: a workflow's Modify score steps (add 7, then subtract 2) change the Contact's score by 5, each a change of its own to the score, and leave the Contact's version where it was", async () => {
    await setRules([]);
    const steps = await workflow(null, [
      { id: key('s'), kind: 'tool', tool: 'contacts.engagement-score.modify', input: { id: '{{contact.id}}', action: 'add', points: 7 } },
      { id: key('s'), kind: 'tool', tool: 'contacts.engagement-score.modify', input: { id: '{{contact.id}}', action: 'subtract', points: 2 } },
    ]);
    const leo = await patient('Leo', 'Marchetti');
    ok(await modify(leo.id, 'set', 10), 'the Owner setting a score of 10');
    const before = await contactOf(leo.id);
    const scoreBefore = await scoreVersionOf(leo.id);
    ok(await owner().call('workflows.enrol', { workflowId: steps, recordIds: [leo.id] }), 'enrolling Leo');
    const score = await scoreReaching(leo.id, 15);
    const after = await contactOf(leo.id);
    expect({ score, versions: after.version - before.version, scoreLines: await scoreLinesOf(leo.id, scoreBefore) }).toEqual({ score: 15, versions: 0, scoreLines: 2 });
  }, SLOW);
});

describe('rights', () => {
  it("regression: a Role hiding the score reads no engagementScore and is refused a change; view-only is refused a change and the rules; edit without settings changes a score but not the rules", async () => {
    await setRules([]);
    const ines = await patient('Ines', 'Okafor');
    ok(await modify(ines.id, 'set', 40), 'the Owner setting a score of 40');
    const byScore = { all: [{ field: 'email', op: 'is', value: ines.email }, { field: 'engagementScore', op: 'more_than', value: 30 }] };
    const finds = async (d: ReturnType<typeof rest>) => {
      const listed = await d.call('contacts.list', { filter: byScore });
      return listed.ok ? (listed.data as { contacts: { id: string }[] }).contacts.some((c) => c.id === ines.id) : listed.error.code;
    };
    const ownerFinds = await finds(owner());
    const hidden = await asRole(h, 'Sam', { rights: { contacts: ['view', 'edit'] }, hiddenFields: ['engagementScore'] }, async () => {
      const sam = rest(h, 'Sam');
      const got = ok<Record<string, unknown>>(await sam.call('contacts.get', { id: ines.id }), 'Sam reading Ines');
      const found = await finds(sam);
      return { get: 'engagementScore' in got, findsByScore: found === true, modify: codeOf(await modify(ines.id, 'add', 1, sam)) };
    });
    const viewOnly = await asRole(h, 'Sam', { rights: { contacts: ['view'] } }, async () => {
      const sam = rest(h, 'Sam');
      return { modify: codeOf(await modify(ines.id, 'add', 1, sam)), rules: codeOf(await sam.call('contacts.engagement-score.rules.set', { rules: [{ event: 'form-submitted', points: 5 }] })) };
    });
    const noSettings = await asRole(h, 'Sam', NO_SETTINGS, async () => {
      const sam = rest(h, 'Sam');
      return { modify: codeOf(await modify(ines.id, 'add', 2, sam)), rules: codeOf(await sam.call('contacts.engagement-score.rules.set', { rules: [{ event: 'form-submitted', points: 5 }] })) };
    });
    const rules = ok<{ rules: unknown[] }>(await owner().call('contacts.engagement-score.rules.get', {}), 'reading the rules').rules;
    expect({ ownerFinds, hidden, viewOnly, noSettings, score: await scoreOf(ines.id), rules }).toEqual({
      ownerFinds: true,
      hidden: { get: false, findsByScore: false, modify: 'forbidden' },
      viewOnly: { modify: 'forbidden', rules: 'forbidden' },
      noSettings: { modify: 'ok', rules: 'forbidden' },
      score: 42,
      rules: [],
    });
  }, SLOW);
});

describe('undo', () => {
  it("regression: undoing a change by hand puts the score back; undoing a rule's count puts it back too and leaves the event counted, so the firing handed on again adds nothing", async () => {
    const { cal } = await roomCalendar(h, { hours: allDay('UTC') }, 'UTC');
    const rules = await setRules([{ event: 'appointment-booked', points: 8 }]);
    const labels = labelsOf(rules);
    const sofia = await patient('Sofia', 'Rossi');
    ok(await modify(sofia.id, 'add', 12), 'the Owner adding 12');
    const byHand = said(await owner().call('activity-log.undo', { entryId: await entryOf(h, 'contacts.engagement-score.modify', sofia.id) }));
    const afterHandUndo = await scoreOf(sofia.id);
    await booking(cal.id, sofia.id, freshDay(2), '10:00');
    const scored = await scoreReaching(sofia.id, 8);
    const byRule = said(await owner().call('activity-log.undo', { entryId: await entryOf(h, 'contacts.engagement-score.apply', sofia.id) }));
    const afterRuleUndo = await scoreOf(sofia.id);
    await handAgain([sofia.id]);
    await settle(4);
    const out = { byHand, afterHandUndo, scored, byRule, afterRuleUndo, afterHandedAgain: await scoreOf(sofia.id), counted: await countedFor(sofia.id, labels) };
    console.log(`ENGAGEMENT-SCORE undo ${JSON.stringify(out)}`);
    expect(out).toEqual({ byHand: 'ok', afterHandUndo: 0, scored: 8, byRule: 'ok', afterRuleUndo: 0, afterHandedAgain: 0, counted: ['appointment-booked 8'] });
  }, SLOW);
});

describe('a merge (the accepted design)', () => {
  it('regression: the kept Contact takes the sum of both scores; what the rules counted for the merged one moves to the kept one, so a cap counts both; undoing the merge gives each Contact its score back', async () => {
    const { cal } = await roomCalendar(h, { hours: allDay('UTC') }, 'UTC');
    const rules = await setRules([{ event: 'appointment-booked', points: 10, cap: { points: 20, days: null } }]);
    const labels = labelsOf(rules);
    const rosa = await patient('Rosa', 'Delgado');
    const elena = await patient('Elena', 'Sokolova');
    const day = freshDay(3);
    await booking(cal.id, rosa.id, day, '09:00');
    await booking(cal.id, elena.id, day, '10:00');
    const scored = { rosa: await scoreReaching(rosa.id, 10), elena: await scoreReaching(elena.id, 10) };
    ok(await modify(elena.id, 'add', 5), "the Owner adding 5 to Elena's");
    const merged = said(await owner().call('contacts.merge.apply', { keepId: rosa.id, mergeId: elena.id }));
    const afterMerge = { rosa: await scoreOf(rosa.id), counted: { rosa: await countedFor(rosa.id, labels), elena: await countedFor(elena.id, labels) } };
    await booking(cal.id, rosa.id, day, '11:00');
    await settle(4);
    const afterCappedBooking = { rosa: await scoreOf(rosa.id), counted: (await countedFor(rosa.id, labels)).length };
    const undone = said(await owner().call('activity-log.undo', { entryId: await entryOf(h, 'contacts.merge.apply', rosa.id) }));
    const afterUndo = { rosa: await scoreOf(rosa.id), elena: (await contactOf(elena.id))['engagementScore'] };
    const out = { scored, merged, afterMerge, afterCappedBooking, undone, afterUndo };
    console.log(`ENGAGEMENT-SCORE merge ${JSON.stringify(out)}`);
    expect(out).toEqual({
      scored: { rosa: 10, elena: 10 },
      merged: 'ok',
      afterMerge: { rosa: 25, counted: { rosa: ['appointment-booked 10', 'appointment-booked 10'], elena: [] } },
      afterCappedBooking: { rosa: 25, counted: 3 },
      undone: 'ok',
      afterUndo: { rosa: 10, elena: 15 },
    });
  }, SLOW);
});

describe('caps over days', () => {
  it('regression: rules capped over two days, for good, and over one day with points taken away count up to their caps, and each counts again once its window has passed on the clock', async () => {
    const { cal } = await roomCalendar(h, { hours: allDay('UTC') }, 'UTC');
    await setRules([
      { event: 'appointment-booked', points: 5, cap: { points: 10, days: 2 } },
      { event: 'appointment-booked', points: 3, cap: { points: 6, days: null } },
      { event: 'appointment-booked', points: -1, cap: { points: 2, days: 1 } },
    ]);
    const amara = await patient('Amara', 'Nwosu');
    const day = freshDay(4);
    const scores: unknown[] = [];
    const want = [7, 14, 14, 13, 17];
    const books = async (i: number, time: string) => {
      await booking(cal.id, amara.id, day, time);
      scores.push(await scoreReaching(amara.id, want[i] ?? 0));
    };
    await books(0, '08:00');
    await books(1, '09:00');
    await books(2, '10:00');
    await h.clock.advance(1.5 * DAY);
    await books(3, '11:00');
    await h.clock.advance(1.2 * DAY);
    await books(4, '12:00');
    console.log(`ENGAGEMENT-SCORE caps ${JSON.stringify({ scores })}`);
    expect(scores).toEqual(want);
  }, SLOW);
});

describe("a score change leaves the Contact's version", () => {
  it("regression: a staff edit opened before a scored event (the version the page read) saves and keeps the score", async () => {
    const { cal } = await roomCalendar(h, { hours: allDay('UTC') }, 'UTC');
    await setRules([{ event: 'appointment-booked', points: 8 }]);
    const nadia = await patient('Nadia', 'Petrova');
    const opened = await contactOf(nadia.id);
    await booking(cal.id, nadia.id, freshDay(5), '09:00');
    const scored = await scoreReaching(nadia.id, 8);
    const saved = said(await owner().call('contacts.update', { id: nadia.id, version: opened.version, city: 'Leiden' }));
    const after = await contactOf(nadia.id);
    console.log(`ENGAGEMENT-SCORE edit opened before ${JSON.stringify({ scored, saved, after: { city: after['city'], score: after['engagementScore'], version: after.version } })}`);
    expect({ scored, saved, city: after['city'], score: after['engagementScore'] }).toEqual({ scored: 8, saved: 'ok', city: 'Leiden', score: 8 });
  }, SLOW);

  it("regression: undoing a staff change made before a scored event puts the change back and keeps the score", async () => {
    const { cal } = await roomCalendar(h, { hours: allDay('UTC') }, 'UTC');
    await setRules([{ event: 'appointment-booked', points: 8 }]);
    const yusuf = await patient('Yusuf', 'Demir');
    ok(await owner().call('contacts.update', { id: yusuf.id, city: 'Leiden' }), 'the Owner setting the city');
    const entry = await entryOf(h, 'contacts.update', yusuf.id);
    await booking(cal.id, yusuf.id, freshDay(6), '09:00');
    const scored = await scoreReaching(yusuf.id, 8);
    const undone = await owner().call('activity-log.undo', { entryId: entry });
    const conflicts = undone.ok ? ((undone.data as { conflicts?: unknown[] }).conflicts ?? []) : null;
    const after = await contactOf(yusuf.id);
    console.log(`ENGAGEMENT-SCORE undo after a scored event ${JSON.stringify({ scored, undone: said(undone), conflicts, after: { city: after['city'], score: after['engagementScore'] } })}`);
    expect({ scored, undone: said(undone), conflicts, city: after['city'] ?? null, score: after['engagementScore'] }).toEqual({ scored: 8, undone: 'ok', conflicts: [], city: null, score: 8 });
  }, SLOW);
});
