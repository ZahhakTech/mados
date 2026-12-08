// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Harness } from '../src/index.ts';
import { ADMIN, book, freshDay, roomCalendar, unique } from './attack-calendars.ts';
import { FILE_SECRET, OWNER, ok, rest } from './attack-records.ts';
import { key, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true, records: { fileSecret: FILE_SECRET }, tools: defaultTools });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const admin = () => rest(h, ADMIN);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Delivered {
  event: string;
  subAccountId: string;
  data: Record<string, unknown>;
}

function deliveredTo(name: string): Delivered[] {
  return h.fakes.hooks.received(name).map((r) => JSON.parse(r.body) as Delivered);
}

async function untilDelivered(name: string, n: number): Promise<Delivered[]> {
  for (let i = 0; i < 40 && deliveredTo(name).length < n; i++) {
    await h.engine?.settle();
    await sleep(200);
  }
  await h.engine?.settle();
  await sleep(800);
  await h.engine?.settle();
  return deliveredTo(name);
}

async function person(firstName: string, lastName: string, sub = 'Acme'): Promise<string> {
  return ok<{ id: string }>(await rest(h, OWNER, sub).call('contacts.create', { firstName, lastName, email: `${firstName}.${lastName}.${key('r')}@example.com`.toLowerCase() }), `adding ${firstName}`).id;
}

async function tokenOf(id: string): Promise<string> {
  const out = ok<{ selfService: { token: string } | null }>(await admin().call('calendars.bookings.get', { id }), 'reading the booking');
  if (!out.selfService) throw new Error('no self-service token');
  return out.selfService.token;
}

async function onMoves(calendarId: string): Promise<string> {
  const step: Step = { id: key('note'), kind: 'note', body: 'Moved from {{trigger.previousStart}} to {{trigger.start}}', next: null };
  const t = { id: key('t'), kind: 'appointment.rescheduled', options: { calendarId }, filter: null, start: step.id };
  const made = ok<{ id: string }>(await rest(h).call('workflows.create', { name: unique('Bayside Dental moved appointment'), type: 'marketing', from: { format: 1, triggers: [t], steps: [step], settings: { reentry: true } } }), 'making the workflow');
  ok(await rest(h).call('workflows.publish', { id: made.id }), 'publishing it');
  return made.id;
}

async function settledRun(workflowId: string, n: number): Promise<void> {
  for (let i = 0; i < 40; i++) {
    await h.engine?.settle();
    const { rows } = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM workflow_enrollments WHERE workflow_id = $1 AND NOT test AND status <> 'active'", [workflowId]);
    if ((rows[0]?.n ?? 0) >= n) return;
    await sleep(200);
  }
}

async function enrollmentsOf(workflowId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM workflow_enrollments WHERE workflow_id = $1 AND NOT test', [workflowId]);
  return rows[0]?.n ?? 0;
}

describe('appointment rescheduled: trigger and webhook', () => {
  it('each move (staff over REST and the CLI, an assistant over MCP, the Contact through their link) starts the workflow once and delivers one event with its new time; making, a status change and a cancel deliver none', async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental hygiene'), timeZone: 'UTC' }, 'UTC');
    const acmeHook = key('acme-moves-');
    const birchHook = key('birch-moves-');
    const acmeSub = ok<{ id: string }>(await rest(h).call('webhooks.subscriptions.create', { events: ['appointment.rescheduled'], url: h.fakes.hooks.url(acmeHook) }), 'subscribing in Acme');
    const birchSub = ok<{ id: string }>(await rest(h, OWNER, 'Birch').call('webhooks.subscriptions.create', { events: ['appointment.rescheduled'], url: h.fakes.hooks.url(birchHook) }), 'subscribing in Birch');
    try {
      const wf = await onMoves(cal.id);
      const rosa = await person('Rosa', 'Delgado');
      const day = freshDay(1);
      const at = (time: string) => `${day}T${time}:00.000Z`;
      const booking = await book(admin(), { calendarId: cal.id, contactId: rosa, start: at('09:00') }, "Rosa's appointment");
      await h.engine?.settle();
      expect({ delivered: (await untilDelivered(acmeHook, 0)).length, enrolled: await enrollmentsOf(wf) }, 'making the booking is no move').toEqual({ delivered: 0, enrolled: 0 });

      const moves: [string, string][] = [];
      ok(await admin().call('calendars.bookings.reschedule', { id: booking.id, start: at('10:00') }), 'staff move it over REST');
      await settledRun(wf, moves.length + 1);
      moves.push([at('09:00'), at('10:00')]);
      ok(await h.as('Acme Admin', { subAccount: 'Acme' }).driver('cli').call('calendars.bookings.reschedule', { id: booking.id, start: at('11:00') }), 'staff move it with the CLI');
      await settledRun(wf, moves.length + 1);
      moves.push([at('10:00'), at('11:00')]);
      ok(await h.assistant('Acme Admin', { subAccount: 'Acme' }).driver('mcp').call('calendars.bookings.reschedule', { id: booking.id, start: at('11:30') }), "the Admin's assistant moves it over MCP");
      await settledRun(wf, moves.length + 1);
      moves.push([at('11:00'), at('11:30')]);
      ok(await h.anonymous('Harbor Digital', 'Acme').driver('rest').call('calendars.bookings.reschedule', { id: booking.id, token: await tokenOf(booking.id), start: at('12:00') }), 'Rosa moves it through her link');
      moves.push([at('11:30'), at('12:00')]);
      const delivered = await untilDelivered(acmeHook, moves.length);
      for (let i = 0; i < 40 && (await enrollmentsOf(wf)) < moves.length; i++) {
        await h.engine?.settle();
        await sleep(200);
      }
      expect({ events: delivered.map((d) => d.event), enrolled: await enrollmentsOf(wf) }, 'one event and one Enrollment per move').toEqual({ events: moves.map(() => 'appointment.rescheduled'), enrolled: moves.length });
      for (const [i, [, to]] of moves.entries()) {
        const data = delivered[i]?.data ?? {};
        expect({ move: i + 1, start: Date.parse(String(data['start'])), booking: data['id'] }, `delivery ${i + 1}`).toEqual({ move: i + 1, start: Date.parse(to), booking: booking.id });
      }

      ok(await admin().call('calendars.bookings.update', { id: booking.id, status: 'confirmed' }), 'staff confirm it');
      ok(await admin().call('calendars.bookings.cancel', { id: booking.id }), 'staff cancel it');
      expect({ delivered: (await untilDelivered(acmeHook, moves.length + 1)).length, enrolled: await enrollmentsOf(wf) }, 'a status change and a cancel are no moves').toEqual({ delivered: moves.length, enrolled: moves.length });
      expect(deliveredTo(birchHook), "nothing of Acme's reaches Birch").toEqual([]);
    } finally {
      await rest(h).call('webhooks.subscriptions.delete', { id: acmeSub.id });
      await rest(h, OWNER, 'Birch').call('webhooks.subscriptions.delete', { id: birchSub.id });
    }
  }, 240_000);

  it("the workflow's trigger hands its steps the time it moved from and to", async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental implants'), timeZone: 'UTC' }, 'UTC');
    const wf = await onMoves(cal.id);
    const rosa = await person('Rosa', 'Delgado');
    const day = freshDay(2);
    const booking = await book(admin(), { calendarId: cal.id, contactId: rosa, start: `${day}T09:00:00.000Z` }, "Rosa's appointment");
    ok(await admin().call('calendars.bookings.reschedule', { id: booking.id, start: `${day}T13:30:00.000Z` }), 'moving it');
    let note = '';
    for (let i = 0; i < 30 && note === ''; i++) {
      await h.engine?.settle();
      const { rows } = await h.pools.admin.query<{ body: string }>(
        `SELECT n.data ->> 'body' AS body FROM workflow_enrollments e, jsonb_array_elements(e.log) l, LATERAL (SELECT l -> 'output' AS data) n WHERE e.workflow_id = $1 AND l ->> 'stepId' IS NOT NULL`,
        [wf],
      );
      note = rows[0]?.body ?? '';
      if (note === '') await sleep(200);
    }
    const said = [...note.matchAll(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g)].map((m) => Date.parse(m[0]));
    expect({ from: said.includes(Date.parse(`${day}T09:00:00Z`)), to: said.includes(Date.parse(`${day}T13:30:00Z`)) }, `the note said: ${note}`).toEqual({ from: true, to: true });
  }, 180_000);
});
