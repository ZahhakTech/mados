// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { OWNER, allDay, contact, freshDay, instant, liveRowsHolding, ok, rest, said, slotsOn, unique, userId, visitor } from './attack-calendars.ts';

let h: Harness;
const W = 'Admin of Harbor';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  for (const sub of ['Acme', 'Birch', 'Cedar']) {
    ok(await admin(sub).call('calendars.schedules.set', { userId: userId(h, W), hours: allDay('UTC') }), `${W}'s hours in ${sub}`);
    if (sub !== 'Acme') ok(await admin(sub).call('calendars.schedules.set', { userId: userId(h, 'Lee'), hours: allDay('UTC') }), `Lee's hours in ${sub}`);
  }
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const admin = (sub: string): Driver => rest(h, `${sub} Admin`, sub);
const at = (date: string, time: string, zone = 'UTC') => instant(date, time, zone);
const plus = (start: string, minutes: number) => new Date(Date.parse(start) + minutes * 60_000).toISOString();
const code = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
const SECRET = `Root canal for Rosa Delgado ${newId().slice(-6)}`;

interface Block {
  id: string;
  covers: { elsewhere: number; warning: string | null };
}

async function calendarIn(sub: string, mode: 'one' | 'round-robin' | 'collective', who: string[]) {
  return ok<{ id: string; link: string }>(
    await admin(sub).call('calendars.create', { name: unique('Bayside Dental exam'), timeZone: 'UTC', durationMinutes: 60, slotIntervalMinutes: 60, noticeMinutes: 0, windowDays: 1500, hours: allDay('UTC'), assignment: { mode, userIds: who.map((w) => userId(h, w)), bookerPicks: false } }),
    `a ${mode} Calendar in ${sub}`,
  );
}

async function block(sub: string, owner: { userId?: string; calendarId?: string; resourceId?: string }, start: string, end: string, extra: Record<string, unknown> = {}): Promise<Block> {
  return ok<Block>(await admin(sub).call('calendars.blocks.create', { title: SECRET, ...owner, start, end, timeZone: 'UTC', ...extra }), `blocking time in ${sub}`);
}

const book = (sub: string, calendarId: string, start: string, contactId: string) => admin(sub).call('calendars.bookings.create', { calendarId, contactId, start });
const offered = async (sub: string, calendarId: string, start: string) => (await slotsOn(admin(sub), calendarId, start.slice(0, 10))).some((s) => s.start === new Date(start).toISOString());

describe("a User's block holds them in the Account's other Sub-accounts", () => {
  it('Birch cannot book the User blocked in Acme, by staff or the public page; the hour after is free', async () => {
    const birch = await calendarIn('Birch', 'one', [W]);
    const day = freshDay(1);
    const start = at(day, '10:00');
    await block('Acme', { userId: userId(h, W) }, start, plus(start, 60));
    const staff = await book('Birch', birch.id, start, await contact(h, {}, 'Birch'));
    const page = await visitor(h, 'Birch').call('calendars.bookings.create', { calendarId: birch.id, start, person: { firstName: 'Rosa', lastName: 'Delgado', email: `rosa.${newId().slice(-6)}@example.com` } });
    const later = await book('Birch', birch.id, plus(start, 60), await contact(h, {}, 'Birch'));
    expect({ staff: code(staff), page: code(page), offered: await offered('Birch', birch.id, start), later: code(later) }, `${said(staff)} | ${said(page)}`).toEqual({ staff: 'invalid_input', page: 'invalid_input', offered: false, later: 'ok' });
  }, 120_000);

  it('round robin in Birch passes over the blocked User, and a collective Calendar needing them is refused', async () => {
    const rr = await calendarIn('Birch', 'round-robin', [W, 'Lee']);
    const together = await calendarIn('Birch', 'collective', [W, 'Lee']);
    const day = freshDay(2);
    const start = at(day, '11:00');
    await block('Acme', { userId: userId(h, W) }, start, plus(start, 60));
    const byRr = await book('Birch', rr.id, start, await contact(h, {}, 'Birch'));
    const byAll = await book('Birch', together.id, plus(start, 0), await contact(h, {}, 'Birch'));
    expect({ rr: byRr.ok ? (byRr.data as { userIds: string[] }).userIds : said(byRr), collective: code(byAll) }).toEqual({ rr: [userId(h, 'Lee')], collective: 'invalid_input' });
  }, 120_000);

  it("a Calendar's or a Resource's block stays in its Sub-account: Birch still books the User then", async () => {
    const acmeCal = await calendarIn('Acme', 'one', [W]);
    const room = ok<{ id: string }>(await admin('Acme').call('calendars.resources.create', { name: unique('Chair'), timeZone: 'UTC', hours: allDay('UTC') }), 'an Acme Resource');
    const birch = await calendarIn('Birch', 'one', [W]);
    const day = freshDay(3);
    const start = at(day, '12:00');
    await block('Acme', { calendarId: acmeCal.id }, start, plus(start, 60));
    await block('Acme', { resourceId: room.id }, start, plus(start, 60));
    const out = await book('Birch', birch.id, start, await contact(h, {}, 'Birch'));
    expect(code(out), said(out)).toBe('ok');
  }, 120_000);

  it('a block placed over a booking elsewhere moves nothing there and says so in covers.elsewhere', async () => {
    const birch = await calendarIn('Birch', 'one', [W]);
    const start = at(freshDay(4), '13:00');
    const booked = ok<{ id: string; start: string; status: string }>(await book('Birch', birch.id, start, await contact(h, {}, 'Birch')), 'booking in Birch');
    const b = await block('Acme', { userId: userId(h, W) }, plus(start, -30), plus(start, 90));
    const after = ok<{ start: string; status: string }>(await admin('Birch').call('calendars.bookings.get', { id: booked.id }), 'reading it');
    expect({ elsewhere: b.covers.elsewhere, warned: b.covers.warning !== null, start: after.start, status: after.status }).toEqual({ elsewhere: 1, warned: true, start: booked.start, status: booked.status });
  }, 120_000);
});

describe('nothing of the block reaches the other Sub-account', () => {
  it("Birch's slots, refusal, bookings list, Needs attention and Activity log never name the block, its id, its Calendar or Acme", async () => {
    const acmeCal = await calendarIn('Acme', 'one', [W]);
    const birch = await calendarIn('Birch', 'one', [W]);
    const day = freshDay(5);
    const start = at(day, '14:00');
    ok(await book('Birch', birch.id, plus(start, 120), await contact(h, {}, 'Birch')), 'a Birch booking');
    const b = await block('Acme', { userId: userId(h, W) }, start, plus(start, 180), { title: SECRET });
    await h.engine?.settle();
    const reads: Outcome[] = [
      await admin('Birch').call('calendars.slots.list', { calendarId: birch.id, from: day, to: day }),
      await book('Birch', birch.id, start, await contact(h, {}, 'Birch')),
      await admin('Birch').call('calendars.bookings.list', { filter: 'all', from: day, to: day, timeZone: 'UTC', userIds: [userId(h, W)] }),
      await admin('Birch').call('needs-attention.list', {}),
      await admin('Birch').call('activity-log.list', {}),
      await admin('Birch').call('calendars.bookings.clashes.check', {}),
    ];
    const secrets = [SECRET, b.id, acmeCal.id, h.world.subAccount('Acme').id, 'Acme'];
    const leaks = reads.flatMap((o, i) => secrets.filter((s) => JSON.stringify(o).includes(s)).map((s) => `read ${i} names ${s}`));
    expect(leaks, reads.map((o) => JSON.stringify(o).slice(0, 200)).join(' | ')).toEqual([]);
  }, 120_000);
});

describe('when a block holds and when it does not', () => {
  it("Lee's block in Cedar holds nothing once Lee no longer reaches Cedar, and holds again when Cedar is given back", async () => {
    const birch = await calendarIn('Birch', 'one', ['Lee']);
    const start = at(freshDay(6), '15:00');
    await block('Cedar', { userId: userId(h, 'Lee') }, start, plus(start, 60));
    const ids = (names: string[]) => names.map((n) => h.world.subAccount(n).id);
    const reach = (names: string[]) => rest(h, OWNER, null).call('users.reach.set', { userId: userId(h, 'Lee'), reach: { subAccountIds: ids(names) } });
    const before = await offered('Birch', birch.id, start);
    ok(await reach(['Birch']), 'Lee no longer reaches Cedar');
    const removed = await (async () => {
      try {
        return await offered('Birch', birch.id, start);
      } finally {
        ok(await reach(['Birch', 'Cedar']), 'Cedar given back');
      }
    })();
    const back = await offered('Birch', birch.id, start);
    expect({ before, removed, back }).toEqual({ before: false, removed: true, back: false });
  }, 180_000);

  it("a block in Cedar holds nothing while Cedar is in the trash, and holds again once restored", async () => {
    const birch = await calendarIn('Birch', 'one', [W]);
    const start = at(freshDay(6), '09:00');
    await block('Cedar', { userId: userId(h, W) }, start, plus(start, 60));
    const before = await offered('Birch', birch.id, start);
    const cedarId = h.world.subAccount('Cedar').id;
    ok(await rest(h, OWNER, null).call('clients.delete', { id: cedarId, confirmName: 'Cedar' }), 'Cedar to the trash');
    const trashed = await (async () => {
      try {
        return await offered('Birch', birch.id, start);
      } finally {
        ok(await rest(h, OWNER, null).call('clients.restore', { id: cedarId }), 'Cedar back');
      }
    })();
    const restored = await offered('Birch', birch.id, start);
    expect({ before, trashed, restored }).toEqual({ before: false, trashed: true, restored: false });
  }, 180_000);

  it("a weekly block at 09:00 London and one at 09:00 New York hold that local hour across each country's clock change", async () => {
    const birch = await calendarIn('Birch', 'one', [W]);
    ok(await admin('Acme').call('calendars.blocks.create', { title: SECRET, userId: userId(h, W), local: { date: '2027-03-15', time: '09:00' }, endLocal: { date: '2027-03-15', time: '10:00' }, timeZone: 'Europe/London', recurrence: { rule: 'FREQ=WEEKLY', timeZone: 'Europe/London', startsOn: '2027-03-15', count: 4 } }), 'a weekly London block');
    ok(await admin('Acme').call('calendars.blocks.create', { title: SECRET, userId: userId(h, W), local: { date: '2027-03-09', time: '09:00' }, endLocal: { date: '2027-03-09', time: '10:00' }, timeZone: 'America/New_York', recurrence: { rule: 'FREQ=WEEKLY', timeZone: 'America/New_York', startsOn: '2027-03-09', count: 3 } }), 'a weekly New York block');
    const checks: Record<string, boolean> = {};
    for (const [label, date, zone] of [['london-before', '2027-03-22', 'Europe/London'], ['london-after', '2027-03-29', 'Europe/London'], ['ny-before', '2027-03-09', 'America/New_York'], ['ny-after', '2027-03-16', 'America/New_York']] as const) {
      checks[`${label} 09:00 held`] = !(await offered('Birch', birch.id, at(date, '09:00', zone)));
      checks[`${label} 11:00 free`] = await offered('Birch', birch.id, at(date, '11:00', zone));
    }
    expect(Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)).toEqual([]);
  }, 180_000);
});

describe('at once', () => {
  it('Acme and Birch booking the User at a blocked time at once are both refused', async () => {
    const acme = await calendarIn('Acme', 'one', [W]);
    const birch = await calendarIn('Birch', 'one', [W]);
    const start = at(freshDay(7), '10:00');
    await block('Acme', { userId: userId(h, W) }, start, plus(start, 60));
    const outs = await Promise.all([book('Acme', acme.id, start, await contact(h)), book('Birch', birch.id, start, await contact(h, {}, 'Birch')), book('Acme', acme.id, start, await contact(h)), book('Birch', birch.id, start, await contact(h, {}, 'Birch'))]);
    const rows = await liveRowsHolding(h, { userIds: [userId(h, W)] }, start, plus(start, 60));
    expect({ won: outs.filter((o) => o.ok).length, rows: rows.length }, outs.map(said).join(' | ').slice(0, 400)).toEqual({ won: 0, rows: 0 });
  }, 120_000);

  it('a block in Acme racing a booking in Birch: the booking is refused, or the block says it lands on a time held elsewhere', async () => {
    const birch = await calendarIn('Birch', 'one', [W]);
    const problems: string[] = [];
    for (let round = 0; round < 6; round++) {
      const start = at(freshDay(8), '16:00');
      const person = await contact(h, {}, 'Birch');
      const [b, booking] = await Promise.all([admin('Acme').call('calendars.blocks.create', { title: SECRET, userId: userId(h, W), start, end: plus(start, 60), timeZone: 'UTC' }), book('Birch', birch.id, start, person)]);
      if (!b.ok) problems.push(`round ${round}: the block failed: ${said(b)}`);
      else if (booking.ok && (b.data as Block).covers.elsewhere === 0) problems.push(`round ${round}: both stand and the block saw nothing elsewhere`);
    }
    expect(problems).toEqual([]);
  }, 180_000);
});

describe('the definer', () => {
  it("answers times only, for its own Account's Users alone, whatever ids it is given", async () => {
    const start = at(freshDay(9), '10:00');
    await block('Acme', { userId: userId(h, W) }, start, plus(start, 60));
    const call = async (who: string, sub: string, ids: string[]) =>
      h.db.withTenantClient(await h.tenant(who, sub), (c) => c.query('SELECT * FROM calendars_users_busy_elsewhere($1::uuid[], $2, $3)', [ids, plus(start, -60), plus(start, 120)])).then((r) => r.rows as Record<string, unknown>[]);
    const fromBirch = await call('Birch Admin', 'Birch', [userId(h, W)]);
    const fromJuniper = await call('Owner of Juniper', 'Juniper', [userId(h, W)]);
    const crafted = await call('Birch Admin', 'Birch', [crypto.randomUUID(), userId(h, 'Owner of Juniper')]);
    const columns = [...new Set(fromBirch.flatMap((r) => Object.keys(r)))].sort();
    expect({ birch: fromBirch.length > 0, columns, juniper: fromJuniper.length, crafted: crafted.length, leaks: JSON.stringify(fromBirch).includes(SECRET) }).toEqual({
      birch: true, columns: ['buffer_after', 'buffer_before', 'end_at', 'exceptions', 'recurrence', 'start_at', 'user_ids'], juniper: 0, crafted: 0, leaks: false,
    });
  }, 120_000);
});
