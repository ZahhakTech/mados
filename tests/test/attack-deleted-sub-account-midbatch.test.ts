// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { OutboxEvent } from '@mados/outbox';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { holdWrite } from '../src/hold.ts';
import { boot, type Driver, type Harness } from '../src/index.ts';
import { allDay, book, calendar, contact, freshDay, instant, resource } from './attack-calendars.ts';
import { CEDAR, CEDAR_ADMIN, MINUTE, OWNER, bringBack, cedarId, inTrash, ok, rest, sleep, trash, until } from './attack-deleted-sub-account.ts';
import { fund, readySender } from './attack-email.ts';
import { key, live, tag } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h);
  await fund(h, CEDAR);
  const sender = await readySender(h, CEDAR);
  ok(await rest(h, CEDAR_ADMIN, CEDAR).call('email-senders.update', { id: sender.id, default: 'sub-account' }), "making it Cedar's default sender");
}, 10 * MINUTE);
afterAll(async () => {
  await h?.close();
});
afterEach(async () => {
  if (await inTrash(h)) await bringBack(h);
});

const BOOKED = 'calendars.booking.created';
const CONFIRM = 'calendars.confirmations.send';
const errorsSince = (mark: number) => h.unexpectedErrors.slice(mark).map((e) => `${e.tool}: ${e.error instanceof Error ? e.error.message : JSON.stringify(e.error)}`);

async function roomCalendar(d: Driver): Promise<{ id: string; name: string }> {
  const room = await resource(h, 'UTC', allDay('UTC'), d);
  const name = `Room ${key('c')}`;
  return { id: (await calendar(h, { name, timeZone: 'UTC', resources: { pick: 'all', resourceIds: [room] } }, d)).id, name };
}

const confirmations = (to: string, cal: { name: string }) => h.fakes.email.sent.filter((m) => m.to.some((a) => a.toLowerCase() === to) && m.subject.includes(cal.name)).length;

async function person(subAccount: string, firstName: string): Promise<{ id: string; email: string }> {
  const email = `${firstName.toLowerCase()}-${key('m')}@example.com`;
  return { id: await contact(h, { firstName, email }, subAccount), email };
}

describe('a Sub-account moved to the trash while its batch is handed out', () => {
  it("regression: its event is refused and said as trigger_frozen_kept, never a trigger_error, and nothing runs for it, while another Sub-account's work in the same batch goes on", async () => {
    const engine = h.engine;
    if (!engine) throw new Error('this file boots the engine');
    const acme = rest(h, OWNER, 'Acme');
    const cedar = rest(h, OWNER, CEDAR);
    const acmeId = h.world.subAccount('Acme').id;
    const acmeCal = await roomCalendar(acme);
    const cedarCal = await roomCalendar(cedar);
    const day = freshDay(2);
    const booked = (d: Driver, cal: { id: string }, who: { id: string }, at: string) => book(d, { calendarId: cal.id, contactId: who.id, start: instant(day, at, 'UTC') }, `a booking at ${at}`);

    const standing = await person(CEDAR, 'Stan');
    await booked(cedar, cedarCal, standing, '09:00');
    await engine.settle();
    await until(() => (confirmations(standing.email, cedarCal) === 1 ? true : null), "guard: Cedar's booking confirmed while Cedar stands");

    const step = tag(key('booked'));
    const wf = await live(h, { format: 1, triggers: [{ id: key('t'), kind: 'appointment.booked', options: { calendarId: acmeCal.id }, filter: null, start: step.id }], steps: [step], settings: {} }, acme);

    const caught = new Map<string, OutboxEvent>();
    const letGo = engine.relay.hold((e) => {
      const ours = e.kind === 'business' && e.type === BOOKED && (e.subAccountId === acmeId || e.subAccountId === cedarId(h));
      if (ours) caught.set(e.eventId, e);
      return ours;
    });
    const ada = await person('Acme', 'Ada');
    const bea = await person(CEDAR, 'Bea');
    let acmeEvent: OutboxEvent | undefined;
    let cedarEvent: OutboxEvent | undefined;
    try {
      const acmeBooking = await booked(acme, acmeCal, ada, '10:00');
      const cedarBooking = await booked(cedar, cedarCal, bea, '11:00');
      await until(() => {
        acmeEvent = [...caught.values()].find((e) => e.recordId === acmeBooking.id);
        cedarEvent = [...caught.values()].find((e) => e.recordId === cedarBooking.id);
        return acmeEvent && cedarEvent ? true : null;
      }, 'both bookings published and held back');
    } finally {
      letGo();
    }
    if (!acmeEvent || !cedarEvent) throw new Error('both bookings are held');
    const cedarEventId = cedarEvent.eventId;
    const mark = h.unexpectedErrors.length;
    const logged = engine.triggerLog.length;

    const held = await holdWrite(h, 'workflow_enrollments', { sub_account_id: acmeId });
    let handing: Promise<number> | undefined;
    let trashing: Promise<void> | undefined;
    try {
      handing = engine.engine.enrol([acmeEvent, cedarEvent]);
      handing.catch(() => undefined);
      await held.reached("Acme's workflow starting on its booking");
      trashing = trash(h);
      trashing.catch(() => undefined);
      await until(async () => ((await inTrash(h)) ? true : null), 'Cedar in the trash, with the batch half handed out');
    } finally {
      await held.release();
    }
    await handing;
    await trashing;
    await engine.settle();
    const said = engine.triggerLog.slice(logged);

    expect(errorsSince(mark), 'no trigger_error, nor any other error the engine could not explain, for the event of the Sub-account in the trash').toEqual([]);
    expect(
      said.filter((l) => l['eventId'] === cedarEventId).map((l) => ({ ev: l['ev'], tool: l['tool'], frozen: l['frozen'] })),
      "Cedar's event, refused by Calendars' confirmation job, is said as kept for a frozen place, with why",
    ).toContainEqual({ ev: 'trigger_frozen_kept', tool: CONFIRM, frozen: expect.stringMatching(/./) as unknown });
    expect(said.filter((l) => l['ev'] === 'trigger_error'), 'no trigger_error line at all').toEqual([]);

    const enrolled = ok<{ enrollments: { id: string }[] }>(await acme.call('workflows.enrollments.list', { workflowId: wf.id, limit: 10 }), "listing the workflow's Enrollments").enrollments;
    expect(enrolled.length, "Acme's workflow took its event and started once").toBe(1);
    await until(() => (confirmations(ada.email, acmeCal) === 1 ? true : null), "Acme's booking confirmed, in the batch Cedar's event was refused in");

    await sleep(1_000);
    expect(confirmations(bea.email, cedarCal), 'no confirmation for the booking whose event came after Cedar went to the trash').toBe(0);
    await bringBack(h);
    await engine.settle();
    await sleep(2_000);
    expect({ confirmed: confirmations(bea.email, cedarCal), errors: errorsSince(mark) }, 'restored and resumed, the refused event still starts nothing, and nothing failed on the way').toEqual({ confirmed: 0, errors: [] });
    await engine.relay.release(() => []);
  }, 6 * MINUTE);
});
