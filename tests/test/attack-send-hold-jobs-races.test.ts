// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { allDay, userId } from './attack-calendars.ts';
import {
  ADMIN,
  LONG,
  TAG,
  bootSendHold,
  burst,
  code,
  count,
  deadlockWindow,
  job,
  merge,
  messagesWith,
  newTally,
  offsets,
  ok,
  parked,
  patient,
  queuedOnContact,
  rest,
  said,
  whileHeld,
  type Patient,
  type Send,
} from './attack-send-hold.ts';

const tally = newTally();
let h: Harness;
beforeAll(async () => {
  h = await bootSendHold();
  ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, 'Kim'), hours: allDay('UTC') }), "Kim's hours");
}, 10 * 60_000);
afterAll(async () => {
  console.log(`SEND-HOLD-JOBS ${JSON.stringify(tally)}`);
  await h?.close();
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const REMINDER_MARK = `reminder-${TAG}`;
const CONFIRM_MARK = `booked-${TAG}`;
const REVIEW_MARK = `review-${TAG}`;

let chair: string | null = null;
async function chairId(): Promise<string> {
  if (chair !== null) return chair;
  const admin = rest(h, ADMIN);
  const id = ok<{ id: string }>(
    await admin.call('calendars.create', {
      name: `Bayside Dental check-up ${TAG}`,
      timeZone: 'UTC',
      durationMinutes: 60,
      slotIntervalMinutes: 60,
      noticeMinutes: 0,
      windowDays: 1500,
      hours: allDay('UTC'),
      assignment: { mode: 'one', userIds: [userId(h, 'Kim')], bookerPicks: false },
    }),
    "Kim's chair",
  ).id;
  ok(
    await admin.call('calendars.notifications.update', { calendarId: id, confirmations: [{ channel: 'email', subject: `Booked at Bayside Dental (${CONFIRM_MARK})`, body: 'See you on {{booking.start}}.' }], notifyStaff: false }),
    'its confirmation',
  );
  ok(await admin.call('calendars.reminders.set', { calendarId: id, reminders: [{ minutesBefore: 60, channel: 'email', body: `Your check-up is on {{booking.start}} (${REMINDER_MARK}).` }], window: null }), 'its reminder');
  chair = id;
  return id;
}

let hour = 0;
function nextStart(): string {
  const base = Math.ceil(h.clock.now() / HOUR) * HOUR + 2 * HOUR;
  return new Date(base + hour++ * HOUR).toISOString();
}

async function booking(p: Patient): Promise<string> {
  const start = nextStart();
  const id = ok<{ id: string }>(await rest(h, ADMIN).call('calendars.bookings.create', { calendarId: await chairId(), contactId: p.id, start }), `booking ${p.firstName}`).id;
  await h.clock.advance(Date.parse(start) - 30 * MINUTE - h.clock.now());
  return id;
}

const bookingContact = async (id: string): Promise<string> => (await h.pools.admin.query<{ contact_id: string }>('SELECT contact_id FROM bookings WHERE id = $1', [id])).rows[0]?.contact_id ?? '';

type Kind = 'reminder' | 'confirmation';
const KINDS: readonly Kind[] = ['reminder', 'confirmation'];
const MARK: Record<Kind, string> = { reminder: REMINDER_MARK, confirmation: CONFIRM_MARK };

const calendarJob =
  (kind: Kind, bookingId: string): Send =>
  () => {
    tally.calls += 1;
    return kind === 'reminder'
      ? job(h, 'calendars.reminders.send', { eventId: newId(), type: 'calendars.reminder.due', recordKind: 'booking', recordId: bookingId })
      : job(h, 'calendars.confirmations.send', { eventId: newId(), type: 'calendars.booking.created', recordKind: 'booking', recordId: bookingId });
  };
const sentBy = (o: Outcome): number | string => (o.ok ? Number((o.data as { sent?: number }).sent ?? 0) : code(o));

let reviewsReady = false;
async function readyToAsk(): Promise<void> {
  if (reviewsReady) return;
  const site = h.fakes.marketing.reviews.profile({ reviews: [] });
  ok(await rest(h, ADMIN).call('review-sources.connect', { site: 'fake-reviews', code: site.code }), 'connecting the practice’s review site');
  ok(
    await rest(h, ADMIN).call('review-requests.settings.update', {
      subject: `How was your visit? (${REVIEW_MARK})`,
      email: { enabled: true, repeat: { every: 1, unit: 'days' }, maxRetries: 3 },
    }),
    'review requests by email, repeated daily',
  );
  reviewsReady = true;
}

async function asked(p: Patient): Promise<string> {
  await readyToAsk();
  ok(await rest(h, ADMIN).call('consent.record', { contactId: p.id, destination: { email: p.email }, channel: 'email', purpose: 'marketing', source: 'attack', wording: 'Yes, email me about my visits.' }), 'recording consent to email');
  const out = ok<{ status: string; statusDetail: string | null; request: { id: string } | null }>(await rest(h, ADMIN).call('review-requests.send', { contactId: p.id, channel: 'email' }), 'asking for a review');
  if (!out.request) throw new Error(`the review request was not made: ${out.status} ${out.statusDetail ?? ''}`);
  return out.request.id;
}

const dueAt = new Map<string, string>();
async function dueNow(requestId: string): Promise<string> {
  const eventId = newId();
  dueAt.set(eventId, new Date().toISOString());
  const { rows } = await h.pools.admin.query<{ event_id: string }>("UPDATE engine.scheduled_event SET event_id = $2, run_at = now() - interval '1 second' WHERE key = $1 RETURNING event_id::text", [
    `review-requests.repeat:${requestId}`,
    eventId,
  ]);
  if (rows.length !== 1) throw new Error(`no reminder planned for request ${requestId}`);
  return eventId;
}

const repeat =
  (requestId: string, eventId: string): Send =>
  () => {
    tally.calls += 1;
    return job(h, 'review-requests.repeat', {
      eventId,
      type: 'review-requests.repeat-due',
      recordKind: null,
      recordId: null,
      data: { requestId },
      activityId: null,
      occurredAt: dueAt.get(eventId) ?? new Date(0).toISOString(),
    });
  };
const statusOf = (o: Outcome): string => (o.ok ? String((o.data as { status?: string }).status) : code(o));
const requestContact = async (id: string): Promise<string> => (await h.pools.admin.query<{ contact_id: string }>('SELECT contact_id FROM review_requests WHERE id = $1', [id])).rows[0]?.contact_id ?? '';
const reviewMessages = (ids: readonly string[]) => count(h, "SELECT count(*)::int AS n FROM messages WHERE contact_id = ANY ($1::uuid[]) AND direction = 'outbound' AND coalesce(subject, '') LIKE $2", [[...ids], `%${REVIEW_MARK}%`]);

describe("5. Calendars' reminder and confirmation jobs against a merge of the booking's Contact", () => {
  it('with no race: each job sends once, and run again sends nothing more (the check every round reads against)', async () => {
    const out: Record<string, unknown> = {};
    for (const kind of KINDS) {
      const p = await patient(h);
      const b = await booking(p);
      const first = await calendarJob(kind, b)();
      const again = await calendarJob(kind, b)();
      out[kind] = { first: sentBy(first), again: sentBy(again), messages: await messagesWith(h, [p.id], MARK[kind]) };
    }
    expect(out).toEqual({ reminder: { first: 1, again: 0, messages: 1 }, confirmation: { first: 1, again: 0, messages: 1 } });
  }, LONG);

  it("the booking's Contact held with the lock a merge takes: each job waits for it (seen behind the hold, unanswered while it stands), then sends once", async () => {
    const out: Record<string, unknown> = {};
    for (const kind of KINDS) {
      const p = await patient(h);
      const b = await booking(p);
      const held = await whileHeld(h, p.id, calendarJob(kind, b));
      out[kind] = { blocked: held.blocked, answeredWhileHeld: held.answeredWhileHeld, sent: sentBy(held.out), messages: await messagesWith(h, [p.id], MARK[kind]) };
    }
    const waits = { blocked: true, answeredWhileHeld: false, sent: 1, messages: 1 };
    expect(out).toEqual({ reminder: waits, confirmation: waits });
  }, LONG);

  it("fired at once with a merge, over rounds (the booking's Contact merged away, then another merged into it): the merge applies; each job sends once, to the kept Contact, its booking on it; nothing is left on the merged-away Contact; no deadlock broken", async () => {
    const closed = await deadlockWindow(h);
    for (let round = 0; round < 4; round++) {
      for (const kind of KINDS) {
        const p = await patient(h);
        const other = await patient(h);
        const b = await booking(p);
        const [keep, gone] = round % 2 === 0 ? [other, p] : [p, other];
        const [a = 0, c = 0] = offsets(round);
        const [merged, sent] = (await burst(tally, [merge(h, keep.id, gone.id), calendarJob(kind, b)], [a, c])) as [Outcome, Outcome];
        expect({
          round,
          kind,
          merged: code(merged),
          sent: sentBy(sent),
          onKept: await messagesWith(h, [keep.id], MARK[kind]),
          onMerged: await messagesWith(h, [gone.id], MARK[kind]),
          booking: (await bookingContact(b)) === keep.id,
        }).toEqual({ round, kind, merged: 'ok', sent: 1, onKept: 1, onMerged: 0, booking: true });
      }
    }
    expect({ deadlocks: await closed() }).toEqual({ deadlocks: 0 });
  }, LONG);

  it("driven: a merge queued on the booking's Contact and the job queued behind it: the job waits its turn, then sends once to the kept Contact, its booking moved there; no deadlock broken", async () => {
    const closed = await deadlockWindow(h);
    const out: Record<string, unknown> = {};
    for (const kind of KINDS) {
      const keep = await patient(h);
      const p = await patient(h);
      const b = await booking(p);
      const met = await queuedOnContact(h, p.id, merge(h, keep.id, p.id), calendarJob(kind, b));
      out[kind] = { waited: met.waited, merged: code(met.first), sent: sentBy(met.second), onKept: await messagesWith(h, [keep.id], MARK[kind]), onMerged: await messagesWith(h, [p.id], MARK[kind]), booking: (await bookingContact(b)) === keep.id };
    }
    const done = { waited: true, merged: 'ok', sent: 1, onKept: 1, onMerged: 0, booking: true };
    expect({ ...out, deadlocks: await closed() }).toEqual({ reminder: done, confirmation: done, deadlocks: 0 });
  }, LONG);
});

describe('2. a nested send whose caller took the Contact first (the reminder and confirmation jobs, review-requests.repeat), parked at its message, against a merge', () => {
  it('the merge waits for the whole call; the message goes once; the merge then moves it, with the booking or request, to the kept Contact; no deadlock broken', async () => {
    const closed = await deadlockWindow(h);
    const out: Record<string, unknown> = {};
    for (const kind of KINDS) {
      const keep = await patient(h);
      const p = await patient(h);
      const b = await booking(p);
      const met = await parked(h, { table: 'messages', match: { contact_id: p.id } }, calendarJob(kind, b), merge(h, keep.id, p.id));
      out[kind] = { waited: met.waited, sent: sentBy(met.first), merged: code(met.second), onKept: await messagesWith(h, [keep.id], MARK[kind]), onMerged: await messagesWith(h, [p.id], MARK[kind]), moved: (await bookingContact(b)) === keep.id };
    }
    {
      const keep = await patient(h);
      const p = await patient(h);
      const id = await asked(p);
      const eventId = await dueNow(id);
      const held = await reviewMessages([keep.id, p.id]);
      const met = await parked(h, { table: 'messages', match: { contact_id: p.id } }, repeat(id, eventId), merge(h, keep.id, p.id));
      out['review reminder'] = { waited: met.waited, sent: statusOf(met.first), merged: code(met.second), onKept: (await reviewMessages([keep.id])) - held, onMerged: await reviewMessages([p.id]), moved: (await requestContact(id)) === keep.id };
    }
    const done = { waited: true, sent: 1, merged: 'ok', onKept: 1, onMerged: 0, moved: true };
    expect({ ...out, deadlocks: await closed() }).toEqual({
      reminder: done,
      confirmation: done,
      'review reminder': { ...done, sent: 'sent' },
      deadlocks: 0,
    });
  }, LONG);
});

describe("5. review-requests.repeat against a merge of the request's Contact", () => {
  it('with no race: the reminder goes once (sent), and the same due event handed again sends nothing more', async () => {
    const p = await patient(h);
    const id = await asked(p);
    const eventId = await dueNow(id);
    const before = await reviewMessages([p.id]);
    const first = await repeat(id, eventId)();
    const again = await repeat(id, eventId)();
    expect({ first: statusOf(first), again: statusOf(again), messages: (await reviewMessages([p.id])) - before }, `${said(first)} / ${said(again)}`).toEqual({ first: 'sent', again: 'stopped', messages: 1 });
  }, LONG);

  it("the request's Contact held with the lock a merge takes: the reminder waits for it, then goes once", async () => {
    const p = await patient(h);
    const id = await asked(p);
    const eventId = await dueNow(id);
    const before = await reviewMessages([p.id]);
    const held = await whileHeld(h, p.id, repeat(id, eventId));
    expect({ blocked: held.blocked, answeredWhileHeld: held.answeredWhileHeld, status: statusOf(held.out), messages: (await reviewMessages([p.id])) - before }).toEqual({ blocked: true, answeredWhileHeld: false, status: 'sent', messages: 1 });
  }, LONG);

  it("fired at once with a merge, over rounds (the request's Contact merged away, then another merged into it): the merge applies; the reminder goes once, to the kept Contact, the request on it; no deadlock broken", async () => {
    const closed = await deadlockWindow(h);
    for (let round = 0; round < 4; round++) {
      const p = await patient(h);
      const other = await patient(h);
      const id = await asked(p);
      const eventId = await dueNow(id);
      const [keep, gone] = round % 2 === 0 ? [other, p] : [p, other];
      const held = await reviewMessages([p.id, other.id]);
      const [a = 0, c = 0] = offsets(round);
      const [merged, repeated] = (await burst(tally, [merge(h, keep.id, gone.id), repeat(id, eventId)], [a, c])) as [Outcome, Outcome];
      expect({ round, merged: code(merged), repeated: statusOf(repeated), onKept: (await reviewMessages([keep.id])) - held, onMerged: await reviewMessages([gone.id]), request: (await requestContact(id)) === keep.id }).toEqual({
        round,
        merged: 'ok',
        repeated: 'sent',
        onKept: 1,
        onMerged: 0,
        request: true,
      });
    }
    expect({ deadlocks: await closed() }).toEqual({ deadlocks: 0 });
  }, LONG);
});
