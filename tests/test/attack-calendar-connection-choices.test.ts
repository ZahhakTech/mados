// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { ADMIN, ok, rest, userId } from './attack-calendars.ts';

type CalendarChoice = { id: string; blocks: boolean; receivesBookings: boolean };
type Connection = { id: string; calendars: CalendarChoice[]; status: string };

function entryOf(result: Outcome) {
  if (!result.ok || !result.operation?.entryId) throw Error('Expected a saved Activity log entry');
  return result.operation.entryId;
}

async function connect(h: Harness, initialCalendars?: { id: string; name: string }[]) {
  const staff = rest(h, ADMIN);
  const staffId = userId(h, ADMIN);
  const provider = 'fake-calendar';
  if (initialCalendars) h.fakes.calendar.signIn(staffId, initialCalendars);
  const { state } = ok<{ state: string }>(await staff.call('calendars.connections.approval', { provider, kind: 'calendar' }), 'open calendar consent');
  const { code } = h.fakes.calendar.signIn(staffId);
  const made = await staff.call('calendars.connections.connect', { provider, kind: 'calendar', code, state });
  const connection = ok<Connection>(made, 'connect the outside calendar');
  const calendar = connection.calendars.find(c => c.receivesBookings);
  if (!calendar) throw Error('Expected a connected calendar receiving bookings');
  const choices = (blocks: boolean, receivesBookings: boolean) =>
    staff.call('calendars.connections.update', { id: connection.id, calendars: [{ id: calendar.id, blocks, receivesBookings }] });
  const list = async () => {
    const data = ok<{ connections: Connection[] }>(await staff.call('calendars.connections.list', {}), 'read my calendar choices');
    return data.connections.find(item => item.id === connection.id);
  };
  const undo = (entryId: string) => staff.call('activity-log.undo', { entryId });
  return { staff, staffId, connection, connectedEntry: entryOf(made), calendar, choices, list, undo };
}

it('undoes and redoes staff calendar choices across two provider updates while preserving both outside meetings', async () => {
  const h = await boot();
  try {
    const { staffId, connection, calendar, choices, list, undo } = await connect(h);
    const edit = entryOf(await choices(true, false));
    const busy = async () => {
      const result = await h.pools.migrator.query<{ ids: string[] }>(
        "SELECT ARRAY(SELECT b->>'id' FROM jsonb_array_elements(data->'busy') b) AS ids FROM calendar_objects WHERE account_id=$1 AND sub_account_id=$2 AND id=$3",
        [h.world.subAccount('Acme').accountId, h.world.subAccount('Acme').id, connection.id]);
      return result.rows[0]?.ids ?? [];
    };
    const meeting = async (day: number) => {
      const start = h.clock.now() + day * 86_400_000;
      const added = await h.fakes.calendar.addEvent(staffId, { calendarId: calendar.id, title: 'Planning meeting ' + day,
        start: new Date(start).toISOString(), end: new Date(start + 1_800_000).toISOString(), busy: true });
      await expect.poll(busy, { timeout: 20_000 }).toContain(added.id);
      return added.id;
    };
    const first = await meeting(1);
    const reverted = await undo(edit);
    expect(reverted, 'the provider refreshed only its own fields').toMatchObject({ ok: true, data: { conflicts: [] } });
    expect((await list())?.calendars.find(c => c.id === calendar.id)).toMatchObject(calendar);
    const second = await meeting(2);
    const redone = await undo(entryOf(reverted));
    expect(redone).toMatchObject({ ok: true, data: { conflicts: [] } });
    expect((await list())?.calendars.find(c => c.id === calendar.id)).toMatchObject({ blocks: true, receivesBookings: false });
    expect(await busy()).toEqual(expect.arrayContaining([first, second]));
  } finally { await h.close(); }
}, 180_000);

it('preserves newer staff choices and a disconnected provider when an older preference edit is undone', async () => {
  const h = await boot();
  try {
    const { staff, calendar, connection, choices, list, undo } = await connect(h);
    const first = entryOf(await choices(true, false));
    const second = entryOf(await choices(false, false));
    expect(await undo(first)).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect((await list())?.calendars.find(c => c.id === calendar.id)).toMatchObject({ blocks: false, receivesBookings: false });
    ok(await staff.call('calendars.connections.disconnect', { id: connection.id }), 'disconnect my outside calendar');
    expect(await undo(second)).toMatchObject({ ok: false });
    expect(await list()).toBeUndefined();
  } finally { await h.close(); }
}, 180_000);

it('lets staff undo connecting a quiet calendar after undoing the only subsequent preference change', async () => {
  const h = await boot();
  try {
    const { connectedEntry, choices, list, undo } = await connect(h);
    const edit = entryOf(await choices(true, false));
    expect(await undo(edit)).toMatchObject({ ok: true, data: { conflicts: [] } });
    expect(await undo(connectedEntry)).toMatchObject({ ok: true, data: { conflicts: [] } });
    expect(await list()).toBeUndefined();
  } finally { await h.close(); }
}, 180_000);

it('keeps one booking destination across partial calendar preferences and an explicit two-calendar switch', async () => {
  const h = await boot();
  try {
    const options = [{ id: 'clinic', name: 'Clinic appointments' }, { id: 'visits', name: 'Home visits' }];
    const { staff, connection, list } = await connect(h, options);
    const destinations = async () => (await list())?.calendars.filter(c => c.receivesBookings).map(c => c.id);
    const update = (calendars: CalendarChoice[]) => staff.call('calendars.connections.update', { id: connection.id, calendars });
    const clinic = { id: 'clinic', blocks: true, receivesBookings: true };
    const visits = { id: 'visits', blocks: true, receivesBookings: false };
    expect(await destinations()).toEqual(['clinic']);
    const original = (await list())?.calendars;
    const invalid = await update([{ ...visits, receivesBookings: true }]);
    expect(invalid).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect((await list())?.calendars).toEqual(original);
    ok(await update([clinic]), 'retain the one selected calendar');
    expect(await destinations()).toEqual(['clinic']);
    ok(await update([{ ...clinic, receivesBookings: false }, { ...visits, receivesBookings: true }]), 'switch the booking destination');
    expect(await destinations()).toEqual(['visits']);
    ok(await update([visits]), 'clear the booking destination');
    expect(await destinations()).toEqual([]);
    ok(await update([clinic]), 'select a destination from none');
    expect(await destinations()).toEqual(['clinic']);
  } finally { await h.close(); }
}, 180_000);
