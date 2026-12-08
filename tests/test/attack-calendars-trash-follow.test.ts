// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { holdWrite } from '../src/hold.ts';
import { OWNER, allDay, freshDay, instant, ok, rest, said, slotsOn, userId, type BookingOut } from './attack-calendars.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { fund } from './attack-email.ts';

let h: Harness;
const W = 'Admin of Harbor';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h);
  for (const sub of ['Acme', 'Birch']) ok(await admin(sub).call('calendars.schedules.set', { userId: userId(h, W), hours: allDay('UTC') }), `${W}'s hours in ${sub}`);
  ok(await admin('Acme').call('calendars.schedules.set', { userId: userId(h, 'Kim'), hours: allDay('UTC') }), "Kim's hours");
}, 10 * 60_000);
afterAll(async () => {
  if (h) console.log(`TRASH-FOLLOW ${JSON.stringify({ ...tally, 'deadlocks broken in the whole file': await deadlocks() })}`);
  await h?.close();
});

const LONG = 6 * 60_000;
const MIN = 60_000;
const TAG = newId().slice(-5).toLowerCase();
const tally = { natural: {} as Record<string, string> };

const admin = (sub: string): Driver => rest(h, `${sub} Admin`, sub);
const owner = (sub: string): Driver => rest(h, OWNER, sub);
const at = (date: string, time: string) => instant(date, time, 'UTC');
const plus = (start: string, minutes: number) => new Date(Date.parse(start) + minutes * MIN).toISOString();
const code = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async () => {
  await h.engine?.settle();
};

async function until<T>(read: () => Promise<T>, wanted: (v: T) => boolean, ms = 30_000): Promise<T> {
  let seen = await read();
  for (let waited = 0; !wanted(seen) && waited < ms; waited += 250) {
    await sleep(250);
    seen = await read();
  }
  return seen;
}

const SOON = (() => {
  const start = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 21 * 86_400_000;
  const toMonday = (8 - new Date(start).getUTCDay()) % 7;
  return start + toMonday * 86_400_000 + Math.floor(Math.random() * 6) * 7 * 86_400_000;
})();
let soonWeeks = 0;
function soonDay(weekday = 0): string {
  return new Date(SOON + (++soonWeeks * 7 + weekday) * 86_400_000).toISOString().slice(0, 10);
}

const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Hannah', 'Okafor'],
  ['Luis', 'Moreno'],
  ['Grace', 'Whitfield'],
  ['Daniel', 'Park'],
  ['Amara', 'Osei'],
  ['Felix', 'Brandt'],
  ['Nora', 'Lindqvist'],
];
let met = 0;

interface Patient {
  id: string;
  name: string;
  email: string;
}

async function patient(sub = 'Acme'): Promise<Patient> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@inbox.example`.toLowerCase();
  const made = ok<{ id: string }>(await owner(sub).call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName} in ${sub}`);
  return { id: made.id, name: `${firstName} ${lastName}`, email };
}

let named = 0;
async function chair(sub: string, name: string, who: string[] = [W], extra: Record<string, unknown> = {}): Promise<string> {
  return ok<{ id: string }>(
    await admin(sub).call('calendars.create', {
      name: `${name} ${TAG}${++named}`,
      timeZone: 'UTC',
      durationMinutes: 60,
      slotIntervalMinutes: 60,
      noticeMinutes: 0,
      windowDays: 1500,
      hours: allDay('UTC'),
      assignment: { mode: 'one', userIds: who.map((w) => userId(h, w)), bookerPicks: false },
      ...extra,
    }),
    `adding the Calendar ${name} in ${sub}`,
  ).id;
}

const bookIn = (sub: string, calendarId: string, contactId: string, start: string, extra: Record<string, unknown> = {}) => admin(sub).call('calendars.bookings.create', { calendarId, contactId, start, ...extra });
async function booked(sub: string, calendarId: string, contactId: string, start: string, extra: Record<string, unknown> = {}): Promise<BookingOut> {
  return ok<BookingOut>(await bookIn(sub, calendarId, contactId, start, extra), `booking in ${sub} at ${start}`);
}
const offered = async (sub: string, calendarId: string, start: string) => (await slotsOn(admin(sub), calendarId, start.slice(0, 10), start.slice(0, 10), { timeZone: 'UTC' })).some((s) => s.start === new Date(start).toISOString());

const entryOf = (o: Outcome, what: string): string => {
  const id = o.ok ? o.operation?.entryId : undefined;
  if (!id) throw new Error(`${what} answered no Activity log entry: ${said(o)}`);
  return id;
};

async function trash(who: Patient, sub = 'Acme'): Promise<string> {
  const out = await owner(sub).call('contacts.delete', { id: who.id });
  ok(out, `moving ${who.name} to the trash`);
  await settle();
  return entryOf(out, 'the trash');
}

async function restore(who: Patient, sub = 'Acme'): Promise<string> {
  const out = await owner(sub).call('contacts.restore', { id: who.id });
  ok(out, `restoring ${who.name}`);
  await settle();
  return entryOf(out, 'the restore');
}

interface Stored {
  id: string;
  contact_id: string;
  status: string;
  start_at: Date;
  trashed: boolean;
  contact_trashed: boolean;
  version: number;
}

const STORED = `SELECT b.id, b.contact_id, b.status, b.start_at, r.deleted_at IS NOT NULL AS trashed, c.deleted_at IS NOT NULL AS contact_trashed, r.version::int AS version
  FROM bookings b JOIN records r ON r.sub_account_id = b.sub_account_id AND r.id = b.id
  JOIN records c ON c.sub_account_id = b.sub_account_id AND c.id = b.contact_id`;

async function bookingRow(id: string): Promise<Stored | null> {
  return (await h.pools.admin.query<Stored>(`${STORED} WHERE b.id = $1`, [id])).rows[0] ?? null;
}

async function deadlocks(): Promise<number> {
  return Number((await h.pools.admin.query<{ n: string }>('SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()')).rows[0]?.n ?? 0);
}

async function busyElsewhere(who: string, sub: string, ids: readonly string[], from: string, to: string): Promise<Record<string, unknown>[]> {
  return h.db.withTenantClient(await h.tenant(who, sub), (c) => c.query('SELECT * FROM calendars_users_busy_elsewhere($1::uuid[], $2, $3)', [[...ids], from, to])).then((r) => r.rows as Record<string, unknown>[]);
}

async function liveOnTrashed(contactIds: readonly string[]): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>(`${STORED} WHERE b.contact_id = ANY ($1::uuid[]) AND c.deleted_at IS NOT NULL AND r.deleted_at IS NULL AND b.status <> 'cancelled'`, [[...contactIds]]);
  return rows.map((r) => r.id);
}

async function clashItems(sub: string): Promise<{ key: string; detail: string; about: string | null }[]> {
  const { rows } = await h.pools.admin.query<{ key: string; detail: string; about: string | null }>(
    `SELECT data->>'key' AS key, coalesce(data->>'detail', '') AS detail, data->'about'->>'id' AS about FROM platform_attention WHERE sub_account_id = $1 AND data->>'kind' = 'booking-clash' ORDER BY 1`,
    [h.world.subAccount(sub).id],
  );
  return rows;
}
const keysOf = async (sub: string) => (await clashItems(sub)).map((i) => i.key);
const RESTORED = 'bookings-clash-restored';
const restoredItem = async () => (await clashItems('Acme')).find((i) => i.key === RESTORED) ?? null;

describe('a booking in the trash holds no time in another Sub-account', () => {
  it("Birch is offered, and its definer answers free, the hour Rosa's Acme booking held once Rosa is in the trash; held again once she is restored", async () => {
    const acme = await chair('Acme', 'Bayside Dental hygiene visit');
    const birch = await chair('Birch', 'Harbourside Smiles check-up');
    const start = at(freshDay(1), '10:00');
    const rosa = await patient('Acme');
    const made = await booked('Acme', acme, rosa.id, start);
    const read = async () => ({
      offered: await offered('Birch', birch, start),
      heldElsewhere: (await busyElsewhere('Birch Admin', 'Birch', [userId(h, W)], start, plus(start, 60))).length,
    });
    const before = await read();
    await settle();
    const mails = () => h.fakes.email.sent.filter((m) => [...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])].map((a) => a.toLowerCase()).includes(rosa.email)).length;
    const mailed = mails();
    await trash(rosa);
    const inTrash = await read();
    const row = await bookingRow(made.id);
    await restore(rosa);
    const back = await read();
    await sleep(2_000);
    const told = mails() - mailed;
    const refused = await bookIn('Birch', birch, (await patient('Birch')).id, start);
    expect({ before, trashed: row?.trashed, inTrash, back, birchBooks: code(refused), told }, said(refused)).toEqual({
      told: 0,
      before: { offered: false, heldElsewhere: 1 },
      trashed: true,
      inTrash: { offered: true, heldElsewhere: 0 },
      back: { offered: false, heldElsewhere: 1 },
      birchBooks: 'invalid_input',
    });
  }, LONG);
});

const DAY_MS = 86_400_000;
const dayPlus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

async function rereadOf(sub: string): Promise<{ runAt: string; data: unknown } | null> {
  const { rows } = await h.pools.admin.query<{ run_at: Date; data: unknown }>(`SELECT run_at, data FROM engine.scheduled_event WHERE sub_account_id = $1 AND key = 'calendars.clashes-recheck'`, [h.world.subAccount(sub).id]);
  const row = rows[0];
  return row ? { runAt: row.run_at.toISOString(), data: row.data } : null;
}

async function reread(fn: 'calendars_recheck_clashes_elsewhere' | 'calendars_recheck_clashes_trashing', who: string, sub: string, ids: readonly string[], from: string, to: string): Promise<unknown[]> {
  return h.db.withTenantClient(await h.tenant(who, sub), (c) => c.query(`SELECT ${fn}($1::uuid[], $2, $3) AS answer`, [[...ids], from, to])).then((r) => r.rows as unknown[]);
}

describe('the definers 0025 changed leak nothing to a caller who cannot see the booking', () => {
  it('calendars_users_busy_elsewhere answers times alone: no name, id or title, a trashed series nothing, another Account nothing', async () => {
    const acme = await chair('Acme', 'Bayside Dental root canal');
    const day = freshDay(3);
    const rosa = await patient();
    const marcus = await patient();
    const title = `Rosa Delgado private consult ${TAG}`;
    const single = await booked('Acme', acme, rosa.id, at(day, '09:00'), { title });
    const series = await booked('Acme', acme, marcus.id, at(day, '13:00'), { recurrence: { rule: 'FREQ=WEEKLY', timeZone: 'UTC', startsOn: day, count: 6 } });
    ok(await admin('Acme').call('calendars.bookings.reschedule', { id: series.id, occurrenceDate: dayPlus(day, 7), start: at(dayPlus(day, 7), '15:00') }), 'moving one appointment of the series');
    const ids = [userId(h, W)];
    const from = at(day, '00:00');
    const to = at(dayPlus(day, 50), '00:00');
    const mine = (rows: Record<string, unknown>[]) => rows.filter((r) => [single.start, series.start].includes(new Date(r['start_at'] as string).toISOString()));
    const live = mine(await busyElsewhere('Birch Admin', 'Birch', ids, from, to));
    await trash(marcus);
    const trashedNow = mine(await busyElsewhere('Birch Admin', 'Birch', ids, from, to));
    const juniper = await busyElsewhere('Owner of Juniper', 'Juniper', ids, from, to);
    const crafted = mine(await busyElsewhere('Birch Admin', 'Birch', [crypto.randomUUID(), userId(h, 'Owner of Juniper')], from, to));
    await restore(marcus);
    const secrets = [rosa.id, marcus.id, single.id, series.id, acme, title, 'Delgado', 'Bell', 'Bayside', h.world.subAccount('Acme').id];
    const leaks = secrets.filter((s) => JSON.stringify([live, trashedNow]).includes(s));
    const columns = [...new Set(live.flatMap((r) => Object.keys(r)))].sort();
    expect({ live: live.length, inTrash: trashedNow.map((r) => new Date(r['start_at'] as string).toISOString()), juniper: juniper.length, crafted: crafted.length, leaks, columns }).toEqual({
      live: 2,
      inTrash: [single.start],
      juniper: 0,
      crafted: 0,
      leaks: [],
      columns: ['buffer_after', 'buffer_before', 'end_at', 'exceptions', 'recurrence', 'start_at', 'user_ids'],
    });
  }, LONG);

  it('calendars_recheck_clashes_in stays no one\'s to call: the app role is refused, and the two definers keep their settings and grants', async () => {
    const direct = await h.db
      .withTenantClient(await h.tenant('Birch Admin', 'Birch'), (c) => c.query(`SELECT calendars_recheck_clashes_in($1, $2::uuid[], $3::uuid[], now(), now() + interval '1 day')`, [h.world.subAccount('Birch').accountId, [], [userId(h, W)]]))
      .then(
        () => 'ran',
        (e: { code?: string }) => e.code ?? 'error',
      );
    const { rows } = await h.pools.admin.query<{ name: string; definer: boolean; config: string[] | null; app: boolean; anyone: boolean }>(
      `SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
              has_function_privilege('mados_app', p.oid, 'EXECUTE') AS app,
              coalesce(p.proacl::text LIKE '%=X/%' AND p.proacl::text NOT LIKE '%mados_app=X%', p.proacl IS NULL) AS anyone
         FROM pg_proc p WHERE p.proname IN ('calendars_users_busy_elsewhere', 'calendars_recheck_clashes_in', 'calendars_recheck_clashes_trashing') ORDER BY 1`,
    );
    expect({ direct, functions: rows.map((r) => ({ name: r.name, definer: r.definer, config: r.config, app: r.app })) }).toEqual({
      direct: '42501',
      functions: [
        { name: 'calendars_recheck_clashes_in', definer: false, config: ['search_path=pg_catalog, pg_temp'], app: false },
        { name: 'calendars_recheck_clashes_trashing', definer: true, config: ['search_path=pg_catalog, pg_temp'], app: true },
        { name: 'calendars_users_busy_elsewhere', definer: true, config: ['search_path=pg_catalog, pg_temp'], app: true },
      ],
    });
  }, LONG);

  it("the two re-reads answer nothing, and touch Acme's planned re-read only for a live booking: one in the trash, another Account and made-up Users leave it as it was", async () => {
    const acme = await chair('Acme', 'Bayside Dental crown prep');
    const birch = await chair('Birch', 'Harbourside Smiles crown prep');
    const day = soonDay(4);
    const rosa = await patient();
    const marcus = await patient();
    await booked('Acme', acme, rosa.id, at(day, '10:00'));
    await booked('Acme', acme, marcus.id, at(day, '14:00'));
    await trash(rosa);
    await trash(marcus);
    await booked('Birch', birch, (await patient('Birch')).id, at(day, '10:00'));
    await booked('Birch', birch, (await patient('Birch')).id, at(day, '14:00'));
    await restore(rosa);
    await restore(marcus);
    const keys = await until(() => keysOf('Acme'), (k) => k.includes('bookings-clash-elsewhere'));
    await trash(marcus);
    const stable = async () => {
      for (let i = 0; i < 20; i++) {
        const a = JSON.stringify(await rereadOf('Acme'));
        await sleep(2_000);
        if (JSON.stringify(await rereadOf('Acme')) === a) return a;
      }
      return 'never stable';
    };
    const parked = await stable();
    const ids = [userId(h, W)];
    const calls: [string, () => Promise<unknown[]>][] = [
      ['elsewhere, Birch, the trashed 14:00', () => reread('calendars_recheck_clashes_elsewhere', 'Birch Admin', 'Birch', ids, at(day, '14:00'), at(day, '15:00'))],
      ['trashing, Birch, the trashed 14:00', () => reread('calendars_recheck_clashes_trashing', 'Birch Admin', 'Birch', ids, at(day, '14:00'), at(day, '15:00'))],
      ['elsewhere, Juniper, the live 10:00', () => reread('calendars_recheck_clashes_elsewhere', 'Owner of Juniper', 'Juniper', ids, at(day, '10:00'), at(day, '11:00'))],
      ['trashing, Juniper, the live 10:00', () => reread('calendars_recheck_clashes_trashing', 'Owner of Juniper', 'Juniper', ids, at(day, '10:00'), at(day, '11:00'))],
      ['trashing, Birch, a made-up User at 10:00', () => reread('calendars_recheck_clashes_trashing', 'Birch Admin', 'Birch', [crypto.randomUUID()], at(day, '10:00'), at(day, '11:00'))],
    ];
    const answers: unknown[] = [];
    const touchedBy: string[] = [];
    for (const [what, call] of calls) {
      const was = JSON.stringify(await rereadOf('Acme'));
      for (const a of await call()) answers.push(a);
      if (JSON.stringify(await rereadOf('Acme')) !== was) touchedBy.push(what);
    }
    const was = JSON.stringify(await rereadOf('Acme'));
    await reread('calendars_recheck_clashes_trashing', 'Birch Admin', 'Birch', ids, at(day, '10:00'), at(day, '11:00'));
    const touched = JSON.stringify(await rereadOf('Acme')) !== was;
    expect({ elsewhereItem: keys.includes('bookings-clash-elsewhere'), planned: parked !== 'null' && parked !== 'never stable', answers, touchedBy, touched }, parked).toEqual({
      elsewhereItem: true,
      planned: true,
      answers: answers.map(() => ({ answer: null })),
      touchedBy: [],
      touched: true,
    });
    await restore(marcus);
  }, LONG);
});

async function lockWaits(): Promise<number> {
  return Number(
    (await h.pools.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IS DISTINCT FROM 'advisory'`)).rows[0]?.n ?? 0,
  );
}

async function parked(table: string, match: Record<string, unknown>, first: () => Promise<Outcome>, second: () => Promise<Outcome>): Promise<{ first: Outcome; second: Outcome; waited: boolean }> {
  const held = await holdWrite(h, table, match);
  let one: Promise<Outcome> | undefined;
  let two: Promise<Outcome> | undefined;
  let waited = false;
  try {
    one = first();
    await held.reached('the first call');
    const answered = { yet: false };
    two = second();
    const done = () => {
      answered.yet = true;
    };
    void two.then(done, done);
    const until20 = Date.now() + 20_000;
    while (!answered.yet && Date.now() < until20) {
      if ((await lockWaits()) > 0) {
        waited = !answered.yet;
        break;
      }
      await sleep(20);
    }
  } finally {
    await held.release();
  }
  if (one === undefined || two === undefined) throw new Error('a parked call was not sent');
  return { first: await one, second: await two, waited };
}

const OFFSETS: readonly [number, number][] = [
  [0, 0],
  [0, 4],
  [4, 0],
  [0, 12],
  [12, 0],
  [0, 30],
];
const later = (ms: number, call: () => Promise<Outcome>) => (async () => (ms > 0 ? (await sleep(ms), call()) : call()))();

type Change = 'reschedule' | 'cancel';
const changeOf = (kind: Change, id: string, start: string): (() => Promise<Outcome>) =>
  kind === 'reschedule' ? () => admin('Acme').call('calendars.bookings.reschedule', { id, start: plus(start, 120) }) : () => admin('Acme').call('calendars.bookings.cancel', { id });
const trashCall = (who: Patient) => () => owner('Acme').call('contacts.delete', { id: who.id });

async function raced(kind: Change, made: BookingOut, change: Outcome) {
  const row = await bookingRow(made.id);
  const changed = kind === 'reschedule' ? row?.start_at.toISOString() === plus(made.start, 120) : row?.status === 'cancelled';
  const untouched = row?.start_at.toISOString() === made.start && row.status === made.status;
  return { trashed: row?.trashed === true, change: change.ok ? 'ok' : 'refused', changeKept: change.ok ? changed : untouched };
}

describe("a Contact's trash against a booking of theirs being made, moved or cancelled", () => {
  let before = 0;
  beforeAll(async () => {
    before = await deadlocks();
  });

  for (const kind of ['reschedule', 'cancel'] as const) {
    it(`fired at once (${kind}): the trash applies, the booking goes with it, and the ${kind} is either in it or refused, never lost`, async () => {
      const cal = await chair('Acme', `Bayside Dental filling ${kind}`, ['Kim']);
      const seen: string[] = [];
      for (let round = 0; round < OFFSETS.length; round++) {
        const who = await patient();
        const made = await booked('Acme', cal, who.id, at(freshDay(2), '10:00'));
        const [a, b] = OFFSETS[round] ?? [0, 0];
        const [trashed, change] = await Promise.all([later(a, trashCall(who)), later(b, changeOf(kind, made.id, made.start))]);
        await settle();
        seen.push(`${code(change)}`);
        const { trashed: inTrash, changeKept } = await raced(kind, made, change);
        expect({ round, trash: code(trashed), change: ['ok', 'invalid_input', 'not_found'].includes(code(change)) ? 'ok-or-refused' : said(change), trashed: inTrash, changeKept, live: await liveOnTrashed([who.id]) }).toEqual({
          round,
          trash: 'ok',
          change: 'ok-or-refused',
          trashed: true,
          changeKept: true,
          live: [],
        });
      }
      tally.natural[`trash against a ${kind}, fired at once`] = JSON.stringify(seen);
    }, LONG);

    it(`parked both ways (${kind}): a trash under way makes the ${kind} wait and refuses it; a ${kind} under way makes the trash wait, which then takes the booking as changed`, async () => {
      const cal = await chair('Acme', `Bayside Dental extraction ${kind}`, ['Kim']);
      const rosa = await patient();
      const first = await booked('Acme', cal, rosa.id, at(freshDay(2), '11:00'));
      const trashFirst = await parked('records', { id: rosa.id }, trashCall(rosa), changeOf(kind, first.id, first.start));
      await settle();
      const marcus = await patient();
      const second = await booked('Acme', cal, marcus.id, at(freshDay(2), '11:00'));
      const change = kind === 'cancel' ? { id: second.id, status: 'cancelled' } : { id: second.id, reschedules: 1 };
      const changeFirst = await parked('bookings', change, changeOf(kind, second.id, second.start), trashCall(marcus));
      await settle();
      tally.natural[`parked ${kind}`] = JSON.stringify({ trashFirst: [code(trashFirst.first), code(trashFirst.second), trashFirst.waited], changeFirst: [code(changeFirst.first), code(changeFirst.second), changeFirst.waited] });
      expect({
        trashFirst: { trash: code(trashFirst.first), ...(await raced(kind, first, trashFirst.second)), live: await liveOnTrashed([rosa.id]) },
        changeFirst: { waited: changeFirst.waited, trash: code(changeFirst.second), ...(await raced(kind, second, changeFirst.first)), live: await liveOnTrashed([marcus.id]) },
      }).toEqual({
        trashFirst: { trash: 'ok', trashed: true, change: trashFirst.second.ok ? 'ok' : 'refused', changeKept: true, live: [] },
        changeFirst: { waited: true, trash: 'ok', trashed: true, change: 'ok', changeKept: true, live: [] },
      });
    }, LONG);
  }

  it('fired at once (create): a booking made for the Contact is in the trash with them, or refused as not found', async () => {
    const cal = await chair('Acme', 'Bayside Dental scale and polish', ['Kim']);
    for (let round = 0; round < OFFSETS.length; round++) {
      const who = await patient();
      const [a, b] = OFFSETS[round] ?? [0, 0];
      const [trashed, made] = await Promise.all([later(a, trashCall(who)), later(b, () => bookIn('Acme', cal, who.id, at(freshDay(2), '12:00')))]);
      await settle();
      const row = made.ok ? await bookingRow((made.data as BookingOut).id) : null;
      expect({ round, trash: code(trashed), made: ['ok', 'not_found'].includes(code(made)) ? 'ok' : said(made), inTrash: made.ok ? row?.trashed : true, live: await liveOnTrashed([who.id]) }).toEqual({ round, trash: 'ok', made: 'ok', inTrash: true, live: [] });
    }
  }, LONG);

  it('no deadlock was broken in these races (read after the database settles)', async () => {
    await sleep(12_000);
    expect(await deadlocks()).toBe(before);
  }, LONG);
});

async function raisedFor(contactId: string): Promise<{ key: string; detail: string; about: string | null }> {
  const item = await until(restoredItem, (i) => i !== null);
  if (!item) throw new Error(`no ${RESTORED} item: ${await followDiagnosis(contactId)}`);
  return item;
}

async function followDiagnosis(contactId: string): Promise<string> {
  const q = async (sql: string, args: unknown[] = []) => (await h.pools.admin.query<Record<string, unknown>>(sql, args)).rows;
  const acme = h.world.subAccount('Acme').id;
  return JSON.stringify({
    runs: await q(`SELECT action, at FROM activity_log WHERE sub_account_id = $1 AND action LIKE 'calendars.bookings.trash%' ORDER BY at DESC LIMIT 5`, [acme]),
    events: await q(`SELECT event_type, record_id, seq FROM outbox_events WHERE sub_account_id = $1 AND (event_type LIKE 'calendars.contact%' OR event_type LIKE 'calendars.bookings.clashes-restored%') ORDER BY seq DESC LIMIT 8`, [acme]),
    planned: await q(`SELECT key, type, tool, run_at FROM engine.scheduled_event WHERE sub_account_id = $1 AND (key LIKE 'calendars.contact-trash%' OR key LIKE 'calendars.restored%') ORDER BY 1`, [acme]),
    contact: contactId,
    attention: await q(`SELECT data->>'key' AS key FROM platform_attention WHERE sub_account_id = $1`, [acme]),
    errors: h.unexpectedErrors.map((e) => JSON.stringify(e).slice(0, 700)),
  });
}

describe('a restore whose time was taken meanwhile warns, never blocks', () => {
  it('another booking: the restore goes through, one item names the appointment brought back, and cancelling the other clears it', async () => {
    const cal = await chair('Acme', 'Bayside Dental implant review', ['Kim']);
    const start = at(soonDay(5), '10:00');
    const rosa = await patient();
    const mine = await booked('Acme', cal, rosa.id, start);
    await trash(rosa);
    const other = await booked('Acme', cal, (await patient()).id, start);
    const back = await owner('Acme').call('contacts.restore', { id: rosa.id });
    await settle();
    const raised = await raisedFor(rosa.id);
    ok(await admin('Acme').call('calendars.bookings.cancel', { id: other.id }), 'cancelling the other booking');
    await settle();
    const why = await followDiagnosis(rosa.id);
    const cleared = await until(restoredItem, (i) => i === null);
    expect({ restore: code(back), raised: raised?.about, cleared, row: (await bookingRow(mine.id))?.trashed }, why).toEqual({ restore: 'ok', raised: mine.id, cleared: null, row: false });
  }, LONG);

  it('moving the appointment brought back off the taken time clears the item too', async () => {
    const cal = await chair('Acme', 'Bayside Dental bridge fitting', ['Kim']);
    const start = at(soonDay(5), '13:00');
    const rosa = await patient();
    const mine = await booked('Acme', cal, rosa.id, start);
    await trash(rosa);
    await booked('Acme', cal, (await patient()).id, start);
    await restore(rosa);
    const raised = await raisedFor(rosa.id);
    ok(await admin('Acme').call('calendars.bookings.reschedule', { id: mine.id, start: plus(start, 180) }), 'moving it off the taken time');
    await settle();
    expect({ raised: raised?.about, cleared: await until(restoredItem, (i) => i === null) }).toEqual({ raised: mine.id, cleared: null });
  }, LONG);

  it('a full class: the seats taken meanwhile are named, and the restore is not refused', async () => {
    const cal = await chair('Acme', 'Bayside Dental hygiene class', ['Kim'], { seats: 2 });
    const start = at(soonDay(5), '15:00');
    const rosa = await patient();
    const mine = await booked('Acme', cal, rosa.id, start);
    await trash(rosa);
    const one = await booked('Acme', cal, (await patient()).id, start);
    await booked('Acme', cal, (await patient()).id, start);
    const back = await owner('Acme').call('contacts.restore', { id: rosa.id });
    await settle();
    const raised = await raisedFor(rosa.id);
    ok(await admin('Acme').call('calendars.bookings.cancel', { id: one.id }), 'a seat given up');
    await settle();
    expect({ restore: code(back), raised: raised?.about, cleared: await until(restoredItem, (i) => i === null) }).toEqual({ restore: 'ok', raised: mine.id, cleared: null });
  }, LONG);

  it('a series: the first appointment taken meanwhile is named; cancelling the other clears it', async () => {
    const cal = await chair('Acme', 'Bayside Dental orthodontic adjustment', ['Kim']);
    const day = soonDay(0);
    const rosa = await patient();
    const mine = await booked('Acme', cal, rosa.id, at(day, '09:00'), { recurrence: { rule: 'FREQ=WEEKLY', timeZone: 'UTC', startsOn: day, count: 5 } });
    await trash(rosa);
    const third = dayPlus(day, 14);
    const other = await booked('Acme', cal, (await patient()).id, at(third, '09:00'));
    const back = await owner('Acme').call('contacts.restore', { id: rosa.id });
    await settle();
    const raised = await raisedFor(rosa.id);
    ok(await admin('Acme').call('calendars.bookings.cancel', { id: other.id }), 'cancelling the other booking');
    await settle();
    expect({ restore: code(back), raised: raised?.about, namesTheDay: raised?.detail.includes(` ${Number(third.slice(8))} `) ?? false, cleared: await until(restoredItem, (i) => i === null) }).toEqual({ restore: 'ok', raised: mine.id, namesTheDay: true, cleared: null });
  }, LONG);

  let blocked: { block: string; booking: string } | null = null;
  it("Kim's block placed meanwhile: the restore goes through and the item names the appointment brought back", async () => {
    const cal = await chair('Acme', 'Bayside Dental veneer consult', ['Kim']);
    const start = at(soonDay(5), '17:00');
    const rosa = await patient();
    const mine = await booked('Acme', cal, rosa.id, start);
    await trash(rosa);
    const block = ok<{ id: string }>(await admin('Acme').call('calendars.blocks.create', { title: 'Staff training', userId: userId(h, 'Kim'), start, end: plus(start, 60), timeZone: 'UTC' }), 'blocking Kim');
    const back = await owner('Acme').call('contacts.restore', { id: rosa.id });
    await settle();
    const raised = await raisedFor(rosa.id);
    blocked = { block: block.id, booking: mine.id };
    expect({ restore: code(back), raised: raised.about }).toEqual({ restore: 'ok', raised: mine.id });
  }, LONG);

  it('regression: taking that block away clears the item', async () => {
    if (blocked === null) throw new Error('the case before did not leave a block');
    ok(await admin('Acme').call('calendars.blocks.delete', { id: blocked.block }), 'taking the block away');
    await settle();
    const cleared = await until(restoredItem, (i) => i === null, 15_000);
    if (cleared !== null) {
      const row = await bookingRow(blocked.booking);
      ok(await admin('Acme').call('calendars.bookings.reschedule', { id: blocked.booking, start: plus(row?.start_at.toISOString() ?? '', 180) }), 'moving it on');
      await settle();
    }
    expect(cleared).toBeNull();
  }, LONG);

  it('regression: a clash brought back 400 days ahead is named too', async () => {
    const cal = await chair('Acme', 'Bayside Dental annual review', ['Kim']);
    const far = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 400 * 86_400_000).toISOString().slice(0, 10);
    const rosa = await patient();
    await booked('Acme', cal, rosa.id, at(far, '06:00'));
    await trash(rosa);
    const other = await booked('Acme', cal, (await patient()).id, at(far, '06:00'));
    await restore(rosa);
    const raised = await until(restoredItem, (i) => i !== null, 10_000);
    ok(await admin('Acme').call('calendars.bookings.cancel', { id: other.id }), 'cancelling the other');
    await settle();
    expect(raised).not.toBeNull();
  }, LONG);

  it('a clash with another Sub-account raises only the elsewhere item in Acme', async () => {
    const acme = await chair('Acme', 'Bayside Dental sedation visit');
    const birch = await chair('Birch', 'Harbourside Smiles sedation visit');
    const start = at(soonDay(5), '19:00');
    const rosa = await patient();
    await booked('Acme', acme, rosa.id, start);
    await trash(rosa);
    await booked('Birch', birch, (await patient('Birch')).id, start);
    const back = await owner('Acme').call('contacts.restore', { id: rosa.id });
    await settle();
    const keys = await until(() => keysOf('Acme'), (k) => k.includes('bookings-clash-elsewhere'));
    await sleep(2_000);
    expect({ restore: code(back), elsewhere: keys.includes('bookings-clash-elsewhere'), restored: (await keysOf('Acme')).includes(RESTORED) }).toEqual({ restore: 'ok', elsewhere: true, restored: false });
  }, LONG);
});

describe('a merge, an undo and a bulk job move bookings with their Contact', () => {
  it('a merge of Marcus into Rosa against a trash of Marcus, fired at once: the booking is on Rosa and live, or in the trash with Marcus; never live on a Contact in the trash', async () => {
    const cal = await chair('Acme', 'Bayside Dental wisdom tooth review', ['Kim']);
    const before = await deadlocks();
    const seen: string[] = [];
    for (let round = 0; round < OFFSETS.length; round++) {
      const rosa = await patient();
      const marcus = await patient();
      const made = await booked('Acme', cal, marcus.id, at(freshDay(1), '14:00'));
      const preview = ok<{ id: string }>(await owner('Acme').call('contacts.merge.preview', { keepId: rosa.id, mergeId: marcus.id }), 'previewing the merge').id;
      const [a, b] = OFFSETS[round] ?? [0, 0];
      const [merged, trashed] = await Promise.all([later(a, () => owner('Acme').call('contacts.merge.apply', { previewId: preview })), later(b, trashCall(marcus))]);
      await settle();
      const row = await bookingRow(made.id);
      seen.push(`${code(merged)}/${code(trashed)}`);
      const where = row?.contact_id === rosa.id ? (row.trashed ? 'on Rosa, in the trash' : 'on Rosa, live') : row?.contact_id === marcus.id ? (row.trashed ? 'on Marcus, in the trash' : 'on Marcus, live') : 'gone';
      expect({ round, where: merged.ok ? where === 'on Rosa, live' : where === 'on Marcus, in the trash', live: await liveOnTrashed([rosa.id, marcus.id]) }, `${where} ${said(merged)} ${said(trashed)}`).toEqual({ round, where: true, live: [] });
    }
    tally.natural['merge against a trash of the merged Contact'] = JSON.stringify(seen);
    await sleep(12_000);
    expect(await deadlocks()).toBe(before);
  }, LONG);

  it("undo of the trash brings the booking back holding Birch's time; undo of that undo takes it to the trash again and frees it", async () => {
    const acme = await chair('Acme', 'Bayside Dental periodontal check');
    const birch = await chair('Birch', 'Harbourside Smiles periodontal check');
    const start = at(freshDay(3), '16:00');
    const rosa = await patient();
    const made = await booked('Acme', acme, rosa.id, start);
    const entry = await trash(rosa);
    const free = await offered('Birch', birch, start);
    const undone = await owner('Acme').call('activity-log.undo', { entryId: entry });
    await settle();
    const back = { row: (await bookingRow(made.id))?.trashed, held: !(await offered('Birch', birch, start)), listed: ok<{ bookings: { id: string }[] }>(await admin('Acme').call('calendars.bookings.list', { filter: 'all', from: start.slice(0, 10), to: start.slice(0, 10), timeZone: 'UTC' }), 'listing').bookings.some((b) => b.id === made.id) };
    const again = await owner('Acme').call('activity-log.undo', { entryId: entryOf(undone, 'the undo') });
    await settle();
    expect({ free, undone: code(undone), back, again: code(again), trashedAgain: (await bookingRow(made.id))?.trashed, freeAgain: await offered('Birch', birch, start) }, said(undone)).toEqual({
      free: true,
      undone: 'ok',
      back: { row: false, held: true, listed: true },
      again: 'ok',
      trashedAgain: true,
      freeAgain: true,
    });
    await restore(rosa);
  }, LONG);

  it('undo of a restore after one of the bookings it brought back was moved: Rosa and both bookings go back to the trash (the moved one at its new time), and her next restore brings both back', async () => {
    const cal = await chair('Acme', 'Bayside Dental crown seat', ['Kim']);
    const day = freshDay(3);
    const rosa = await patient();
    const one = await booked('Acme', cal, rosa.id, at(day, '09:00'));
    const two = await booked('Acme', cal, rosa.id, at(day, '11:00'));
    await trash(rosa);
    const entry = await restore(rosa);
    ok(await admin('Acme').call('calendars.bookings.reschedule', { id: one.id, start: at(day, '13:00') }), 'moving one booking brought back');
    const undone = await owner('Acme').call('activity-log.undo', { entryId: entry });
    await settle();
    const conflicts = undone.ok ? (undone.data as { conflicts: { recordId: string }[] }).conflicts.map((c) => c.recordId) : said(undone);
    const row = async (id: string) => {
      const r = await bookingRow(id);
      return { trashed: r?.trashed, start: r?.start_at.toISOString() };
    };
    const undoneTo = { contact: (await bookingRow(two.id))?.contact_trashed, one: await row(one.id), two: await row(two.id), live: await liveOnTrashed([rosa.id]) };
    await restore(rosa);
    const back = { one: await row(one.id), two: await row(two.id) };
    tally.natural['undo of a restore with a moved booking: its conflicts'] = JSON.stringify(conflicts);
    expect({ undo: code(undone), undoneTo, back }, JSON.stringify(conflicts)).toEqual({
      undo: 'ok',
      undoneTo: { contact: true, one: { trashed: true, start: at(day, '13:00') }, two: { trashed: true, start: at(day, '11:00') }, live: [] },
      back: { one: { trashed: false, start: at(day, '13:00') }, two: { trashed: false, start: at(day, '11:00') } },
    });
  }, LONG);

  it('Account scope reaches no Contact to trash: contacts.delete and an undo of a Sub-account\'s trash are refused there, and the booking stays as it is', async () => {
    const cal = await chair('Acme', 'Bayside Dental tooth-coloured filling', ['Kim']);
    const rosa = await patient();
    const made = await booked('Acme', cal, rosa.id, at(freshDay(3), '15:00'));
    const account = rest(h, OWNER, null);
    const direct = await account.call('contacts.delete', { id: rosa.id });
    const entry = await trash(rosa);
    await restore(rosa);
    const undo = await account.call('activity-log.undo', { entryId: entry });
    await settle();
    expect({ direct: direct.ok ? 'ok' : 'refused', undo: undo.ok ? 'ok' : 'refused', row: (await bookingRow(made.id))?.trashed, contact: (await bookingRow(made.id))?.contact_trashed }, `${said(direct)} | ${said(undo)}`).toEqual({
      direct: 'refused',
      undo: 'refused',
      row: false,
      contact: false,
    });
  }, LONG);

  it('a bulk trash of three patients takes each one\'s booking and frees Birch\'s time', async () => {
    const acme = await chair('Acme', 'Bayside Dental recall visit');
    const birch = await chair('Birch', 'Harbourside Smiles recall visit');
    const day = freshDay(4);
    const people = [await patient(), await patient(), await patient()];
    const made: BookingOut[] = [];
    for (const [i, p] of people.entries()) made.push(await booked('Acme', acme, p.id, at(day, `0${i + 1}:00`)));
    ok(await owner('Acme').call('records.bulk.start', { kind: 'contact', selection: { ids: people.map((p) => p.id) }, action: { type: 'delete' } }), 'the bulk trash');
    const trashed = await until(
      async () => {
        await settle();
        return (await Promise.all(made.map((b) => bookingRow(b.id)))).map((r) => r?.trashed ?? false);
      },
      (t) => t.every(Boolean),
      60_000,
    );
    const free = [];
    for (const b of made) free.push(await offered('Birch', birch, b.start));
    expect({ trashed, free }).toEqual({ trashed: [true, true, true], free: [true, true, true] });
    for (const p of people) await restore(p);
  }, LONG);
});

describe("a service menu's add-on two services share, picked per service", () => {
  it('picked under both, it lengthens each service (a slot needs both longer), counts twice in the total; unticked under one, the other keeps its own', async () => {
    const clean = await chair('Acme', 'Bayside Dental cleaning', ['Kim'], { durationMinutes: 30, slotIntervalMinutes: 15 });
    const white = await chair('Acme', 'Bayside Dental whitening', [W], { durationMinutes: 30, slotIntervalMinutes: 15 });
    const fluoride = newId();
    const usd = (n: number) => ({ amountMicros: n * 1_000_000, currency: 'USD' });
    const addOn = { id: fluoride, name: 'Fluoride', price: usd(15), extraMinutes: 15 };
    ok(
      await admin('Acme').call('calendars.menus.update', { categories: [{ name: 'Dental care', services: [{ calendarId: clean, price: usd(80), addOns: [addOn] }, { calendarId: white, price: usd(120), addOns: [addOn] }] }] }),
      'setting the menu',
    );
    const day = freshDay(6);
    const start = at(day, '10:00');
    ok(await admin('Acme').call('calendars.blocks.create', { title: 'Lab delivery', userId: userId(h, W), start: at(day, '11:15'), end: at(day, '11:30'), timeZone: 'UTC' }), 'blocking W');
    const mcp = h.assistant('Acme Admin', { subAccount: 'Acme' }).driver('mcp');
    const at10 = async (serviceAddOns: { calendarId: string; addOnIds: string[] }[]) => (await slotsOn(mcp, clean, day, day, { timeZone: 'UTC', serviceIds: [white], serviceAddOns })).some((s) => s.start === start);
    const slots = {
      both: await at10([{ calendarId: clean, addOnIds: [fluoride] }, { calendarId: white, addOnIds: [fluoride] }]),
      cleaningOnly: await at10([{ calendarId: clean, addOnIds: [fluoride] }]),
      whiteningOnly: await at10([{ calendarId: white, addOnIds: [fluoride] }]),
    };
    type Visit = BookingOut & { visit: BookingOut[] };
    const minutes = (b: BookingOut | undefined) => (b ? (Date.parse(b.end) - Date.parse(b.start)) / MIN : null);
    const both = ok<Visit>(await bookIn('Acme', clean, (await patient()).id, at(day, '14:00'), { services: [{ calendarId: clean, addOnIds: [fluoride] }, { calendarId: white, addOnIds: [fluoride] }] }), 'booking both with fluoride');
    const unticked = ok<Visit>(await bookIn('Acme', clean, (await patient()).id, at(day, '16:00'), { services: [{ calendarId: clean, addOnIds: [] }, { calendarId: white, addOnIds: [fluoride] }] }), 'booking with fluoride on whitening only');
    const totalOf = (v: Visit) => [v, ...v.visit].reduce((n, b) => n + (b.total?.amountMicros ?? 0), 0) / 1_000_000;
    expect({
      slots,
      both: { cleaning: minutes(both), whitening: minutes(both.visit[0]), total: totalOf(both) },
      unticked: { cleaning: minutes(unticked), whitening: minutes(unticked.visit[0]), total: totalOf(unticked) },
    }).toEqual({
      slots: { both: false, cleaningOnly: true, whiteningOnly: true },
      both: { cleaning: 45, whitening: 45, total: 230 },
      unticked: { cleaning: 30, whitening: 45, total: 215 },
    });
  }, LONG);
});

describe('the booking page asks slots with its add-ons by service over REST', () => {
  it('regression: calendars.slots.list with serviceAddOns answers over REST, as the web app sends it', async () => {
    const clean = await chair('Acme', 'Bayside Dental polish', ['Kim'], { durationMinutes: 30, slotIntervalMinutes: 15 });
    const white = await chair('Acme', 'Bayside Dental bleaching', [W], { durationMinutes: 30, slotIntervalMinutes: 15 });
    const usd = (n: number) => ({ amountMicros: n * 1_000_000, currency: 'USD' });
    const fluoride = newId();
    const addOn = { id: fluoride, name: 'Fluoride', price: usd(15), extraMinutes: 15 };
    ok(await admin('Acme').call('calendars.menus.update', { categories: [{ name: 'Dental care', services: [{ calendarId: clean, price: usd(80), addOns: [addOn] }, { calendarId: white, price: usd(120), addOns: [addOn] }] }] }), 'setting the menu');
    const day = freshDay(6);
    const asked = await admin('Acme').call('calendars.slots.list', { calendarId: clean, from: day, to: day, timeZone: 'UTC', serviceIds: [white], serviceAddOns: [{ calendarId: white, addOnIds: [fluoride] }] });
    expect(code(asked), said(asked)).toBe('ok');
  }, LONG);
});

const ACME_ADMIN = 'Acme Admin';
async function connectOutside(provider: 'fake-video', kind: 'video'): Promise<string> {
  const asked = ok<{ url: string; state: string }>(await admin('Acme').call('calendars.connections.approval', { provider, kind }), `opening ${provider}'s approval screen`);
  const code2 = new URL(asked.url).searchParams.get('code') ?? '';
  return ok<{ id: string }>(await admin('Acme').call('calendars.connections.connect', { provider, kind, code: code2, state: asked.state }), `connecting ${provider}`).id;
}
let outsideReady: Promise<void> | null = null;
const outside = () =>
  (outsideReady ??= (async () => {
    ok(await admin('Acme').call('calendars.schedules.set', { userId: userId(h, ACME_ADMIN), hours: allDay('UTC') }), "Acme's Admin's hours");
    const asked = ok<{ url: string; state: string }>(await admin('Acme').call('calendars.connections.approval', { provider: 'google', kind: 'calendar' }), "opening Google's approval screen");
    const approved = await h.fakes.calendarApis.google.approve(asked.url, userId(h, ACME_ADMIN));
    ok(await admin('Acme').call('calendars.connections.connect', { provider: 'google', kind: 'calendar', code: approved.code, state: approved.state }), 'connecting Google');
    await connectOutside('fake-video', 'video');
  })());

const eventsOf = (bookingId: string) => h.fakes.calendarApis.google.events.filter((e) => e.ourId === bookingId).length;
const meetingsOf = (bookingId: string) => h.fakes.video.meetings.filter((m) => m.bookingId === bookingId);
const videoUrlOf = async (bookingId: string) => (await h.pools.admin.query<{ url: string | null }>(`SELECT location->>'videoUrl' AS url FROM bookings WHERE id = $1`, [bookingId])).rows[0]?.url ?? null;

describe("a booking's outside copies follow it into the trash and back", () => {
  it('its event leaves the outside calendar while in the trash and comes back once (one event); its meeting and link are kept, never ended', async () => {
    await outside();
    const cal = await chair('Acme', 'Bayside Dental video consult', [ACME_ADMIN], { locations: [{ kind: 'video', provider: 'fake-video' }] });
    const rosa = await patient();
    const made = await booked('Acme', cal, rosa.id, at(freshDay(1), '18:00'));
    const pushed = await until(() => Promise.resolve({ events: eventsOf(made.id), meetings: meetingsOf(made.id).length }), (v) => v.events === 1 && v.meetings === 1);
    const link = await videoUrlOf(made.id);
    await trash(rosa);
    const inTrash = await until(async () => ({ events: eventsOf(made.id), ended: meetingsOf(made.id).some((m) => m.ended === true), link: (await videoUrlOf(made.id)) === link }), (v) => v.events === 0);
    await restore(rosa);
    const back = await until(async () => ({ events: eventsOf(made.id), meetings: meetingsOf(made.id).length, ended: meetingsOf(made.id).some((m) => m.ended === true), link: (await videoUrlOf(made.id)) === link }), (v) => v.events >= 1);
    await sleep(4_000);
    expect({ pushed, linked: link !== null, inTrash, back, later: eventsOf(made.id) }).toEqual({
      pushed: { events: 1, meetings: 1 },
      linked: true,
      inTrash: { events: 0, ended: false, link: true },
      back: { events: 1, meetings: 1, ended: false, link: true },
      later: 1,
    });
  }, LONG);
});

describe('gaps a trashed booking leaves', () => {
  it("regression: Reporting's appointments count leaves out a booking in the trash with its Contact", async () => {
    const cal = await chair('Acme', 'Bayside Dental new patient exam', ['Kim']);
    const day = freshDay(1);
    const rosa = await patient();
    await booked('Acme', cal, rosa.id, at(day, '07:00'));
    const count = async () =>
      ok<{ total: { value: number | null } }>(
        await admin('Acme').call('metrics.query', { metric: 'calendars.bookings', period: { from: `${day}T00:00:00.000Z`, to: `${dayPlus(day, 1)}T00:00:00.000Z` }, timeZone: 'UTC', dateBy: 'appointment', filter: { field: 'calendarId', op: 'is', value: cal } }),
        'reading the appointments count',
      ).total.value;
    const before = await until(count, (v) => v === 1);
    await trash(rosa);
    const after = await until(count, (v) => v === 0, 15_000);
    await restore(rosa);
    expect({ before, after }).toEqual({ before: 1, after: 0 });
  }, LONG);

  it('regression: calendars.bookings.get answers a booking in the trash with its Contact as not found, as the list and the link do', async () => {
    const cal = await chair('Acme', 'Bayside Dental emergency visit', ['Kim']);
    const rosa = await patient();
    const made = await booked('Acme', cal, rosa.id, at(freshDay(1), '08:00'));
    await trash(rosa);
    const got = await admin('Acme').call('calendars.bookings.get', { id: made.id });
    await restore(rosa);
    expect(code(got), said(got)).toBe('not_found');
  }, LONG);
});

describe('a confirmation whose job comes while the booking is in the trash', () => {
  it('regression: sends nothing to Rosa in the trash, and her confirmation goes once she is restored', async () => {
    const cal = await chair('Acme', 'Bayside Dental first visit', ['Kim']);
    const rosa = await patient();
    const mails = () => h.fakes.email.sent.filter((m) => [...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])].map((a) => a.toLowerCase()).includes(rosa.email)).length;
    const stop = h.engine?.relay.hold((e) => e.kind === 'business' && e.type === 'calendars.booking.created' && e.subAccountId === h.world.subAccount('Acme').id);
    try {
      await booked('Acme', cal, rosa.id, at(freshDay(1), '21:00'));
    } finally {
      stop?.();
    }
    await trash(rosa);
    await h.engine?.relay.release();
    await settle();
    const inTrash = mails();
    await restore(rosa);
    const afterRestore = await until(() => Promise.resolve(mails()), (count) => count > 0);
    await settle();
    expect({ inTrash, afterRestore, afterJobsSettle: mails() }).toEqual({ inTrash: 0, afterRestore: 1, afterJobsSettle: 1 });
  }, LONG);

  it('keeps the confirmation when its delivery overlaps moving the patient to the trash', async () => {
    const calendar = await chair('Acme', 'Bayside Dental consultation', ['Kim']);
    const who = await patient();
    const relay = h.engine!.relay;
    const stop = relay.hold((event) => event.kind === 'business' && event.type === 'calendars.booking.created' && event.subAccountId === h.world.subAccount('Acme').id);
    let booking: BookingOut;
    try {
      booking = await booked('Acme', calendar, who.id, at(freshDay(1), '20:00'));
      await settle();
    } finally {
      stop();
    }

    const held = await holdWrite(h, 'records', { id: who.id });
    const moving = trashCall(who)();
    let delivery: Promise<number> | undefined;
    let waited: boolean;
    try {
      await held.reached('the owner moving the patient to the trash');
      delivery = relay.release();
      waited = await until(async () => {
        const { rows } = await h.pools.admin.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity confirmation
             JOIN pg_stat_activity owner ON owner.pid = ANY(pg_blocking_pids(confirmation.pid))
             WHERE confirmation.datname = current_database() AND owner.wait_event = 'advisory'
               AND confirmation.wait_event_type = 'Lock' AND confirmation.query LIKE '%FROM records%FOR SHARE%'
           ) AS waiting`,
        );
        return rows[0]?.waiting === true;
      }, Boolean);
    } finally {
      await held.release();
    }
    ok(await moving, 'moving the patient to the trash');
    expect(await delivery).toBe(1);
    expect(waited).toBe(true);
    await settle();

    const readState = async () => {
      const { rows } = await h.pools.admin.query<{ retries: number; emails: number }>(
        `SELECT (SELECT count(*)::int FROM engine.scheduled_event WHERE record_id = $1 AND type = 'calendars.booking.confirm-again') AS retries,
                (SELECT count(*)::int FROM messages WHERE contact_id = $2 AND channel = 'email') AS emails`,
        [booking.id, who.id],
      );
      const delivered = h.fakes.email.sent.filter((message) => message.to.includes(who.email)).length;
      return { ...rows[0], delivered };
    };
    expect(await bookingRow(booking.id)).toMatchObject({ trashed: true, contact_trashed: true });
    expect(await readState()).toEqual({ retries: 1, emails: 0, delivered: 0 });

    await restore(who);
    await until(readState, (state) => state.delivered === 1);
    await settle();
    expect(await bookingRow(booking.id)).toMatchObject({ trashed: false, contact_trashed: false });
    expect(await readState()).toEqual({ retries: 0, emails: 1, delivered: 1 });
  }, LONG);
});

const HOUR = 60 * MIN;
const mailsTo = (address: string, marker: string) => h.fakes.email.sent.filter((m) => [...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])].map((a) => a.toLowerCase()).includes(address) && `${m.subject}\n${m.text ?? ''}\n${m.html ?? ''}`.includes(marker)).length;
const reminderStatuses = async (id: string) => (await h.pools.admin.query<{ s: string[] }>(`SELECT ARRAY(SELECT r->>'status' FROM jsonb_array_elements(reminders) r) AS s FROM bookings WHERE id = $1`, [id])).rows[0]?.s ?? [];

describe('timers whose time comes while the booking is in the trash', () => {
  it('a reminder due in the trash is not sent there; after the restore it goes at most once; one due after the restore goes exactly once', async () => {
    const cal = await chair('Acme', 'Bayside Dental reminder visit', ['Kim']);
    const marker = `Bayside Dental reminder ${TAG}`;
    ok(await admin('Acme').call('calendars.reminders.set', { calendarId: cal, reminders: [{ minutesBefore: 60, channel: 'email', body: `${marker} for {{booking.start}}` }], window: null }), 'setting a reminder');
    const base = Math.ceil(h.clock.now() / HOUR) * HOUR;
    const rosa = await patient();
    const marcus = await patient();
    const early = await booked('Acme', cal, rosa.id, new Date(base + 3 * HOUR).toISOString());
    await booked('Acme', cal, marcus.id, new Date(base + 6 * HOUR).toISOString());
    await trash(rosa);
    await trash(marcus);
    await h.clock.advance(base + 2.5 * HOUR - h.clock.now());
    await settle();
    const inTrash = { rosa: mailsTo(rosa.email, marker), statuses: await reminderStatuses(early.id) };
    await restore(rosa);
    await restore(marcus);
    await h.clock.advance(2 * MIN);
    const afterRestore = mailsTo(rosa.email, marker);
    await h.clock.advance(base + 5.5 * HOUR - h.clock.now());
    await settle();
    await h.clock.advance(MIN);
    tally.natural['a reminder due while in the trash, after the restore'] = JSON.stringify({ afterRestore, statuses: await reminderStatuses(early.id) });
    expect({ inTrash, rosaAtMostOnce: mailsTo(rosa.email, marker) <= 1, rosaNoMoreLater: mailsTo(rosa.email, marker) === afterRestore, marcus: mailsTo(marcus.email, marker) }).toEqual({
      inTrash: { rosa: 0, statuses: ['queued'] },
      rosaAtMostOnce: true,
      rosaNoMoreLater: true,
      marcus: 1,
    });
  }, LONG);

  it('a follow-up due in the trash is not sent there, nor twice after the restore', async () => {
    const cal = await chair('Acme', 'Bayside Dental follow-up visit', ['Kim']);
    const marker = `Thank you for visiting Bayside Dental ${TAG}`;
    ok(await admin('Acme').call('calendars.notifications.update', { calendarId: cal, confirmations: [{ channel: 'email', body: 'Your Bayside Dental appointment is booked for {{booking.start}}.' }], followUp: { minutesAfter: 30, messages: [{ channel: 'email', subject: 'Thank you', body: marker }] } }), 'setting a follow-up');
    const start = Math.ceil(h.clock.now() / HOUR) * HOUR + HOUR;
    const rosa = await patient();
    const made = await booked('Acme', cal, rosa.id, new Date(start).toISOString());
    await h.clock.advance(start + 5 * MIN - h.clock.now());
    ok(await admin('Acme').call('calendars.bookings.update', { id: made.id, status: 'showed' }), 'marking Rosa showed');
    await settle();
    await trash(rosa);
    await h.clock.advance(40 * MIN);
    await settle();
    const inTrash = mailsTo(rosa.email, marker);
    await restore(rosa);
    await h.clock.advance(2 * MIN);
    await settle();
    tally.natural['a follow-up due while in the trash, after the restore'] = String(mailsTo(rosa.email, marker));
    expect({ inTrash, atMostOnce: mailsTo(rosa.email, marker) <= 1 }).toEqual({ inTrash: 0, atMostOnce: true });
  }, LONG);

  it("a rental's rest whose time comes in the trash charges nothing then, and at most once after the restore", async () => {
    const after = await attackCheck<number>('trash-follow-rest.ts', 'the rest waits while the booking is in the trash', { h, expect: acceptanceExpect });
    tally.natural['a rest charge due while in the trash, charges after the restore'] = String(after);
  }, LONG);

  it('regression: a booking purged from the trash 30 days on has its video meeting ended', async () => {
    await outside();
    const cal = await chair('Acme', 'Bayside Dental video review', [ACME_ADMIN], { locations: [{ kind: 'video', provider: 'fake-video' }] });
    const rosa = await patient();
    const made = await booked('Acme', cal, rosa.id, at(freshDay(1), '20:00'));
    await until(() => Promise.resolve(meetingsOf(made.id).length), (n) => n === 1);
    await trash(rosa);
    await h.pools.admin.query(`UPDATE records SET deleted_at = now() - interval '31 days' WHERE id = ANY ($1::uuid[])`, [[rosa.id, made.id]]);
    await h.pools.admin.query('SELECT engine.raise_platform_due(100)');
    await h.clock.advance(5_000);
    await h.clock.advance(5_000);
    const gone = await until(async () => (await bookingRow(made.id)) === null, (g) => g);
    await sleep(3_000);
    expect({ gone, ended: meetingsOf(made.id).every((m) => m.ended === true) }).toEqual({ gone: true, ended: true });
  }, LONG);
});
