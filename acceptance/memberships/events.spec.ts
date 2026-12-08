// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import {
  DAY, M, MISSING, USER, asKim, asMissing, call, community, done, forbidden, mailsTo, member, mentions, named, refused, rest, settle, undo, without, type SignedIn,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.communities.create', 'memberships.communities.join', 'memberships.events.create', 'memberships.events.list',
];

export const uses: BindingFile['uses'] = {
  'memberships.event.schedule.ac1': BASE,
  'memberships.event.schedule.ac2': [...BASE, 'memberships.events.rsvp'],
  'memberships.event.schedule.ac3': BASE,
  'memberships.event.schedule.ac4': BASE,
  'memberships.event.schedule.ac5': [...BASE, 'memberships.events.rsvp'],
  'memberships.event.schedule.ac7': [...BASE, 'memberships.portal.profile.update', 'memberships.portal.profile.get'],
  'memberships.event.schedule.ac8': [...BASE, 'memberships.events.rsvp', 'memberships.events.cancel', 'activity-log.undo'],
};

export const pending: BindingFile['pending'] = {
  'memberships.event.schedule.ac6': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
};

function nextThursday(h: Harness): Date {
  const at = new Date(h.clock.now() + 60 * 60_000);
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), 18, 0, 0));
  while (day.getUTCDay() !== 4 || day.getTime() <= at.getTime()) day.setUTCDate(day.getUTCDate() + 1);
  return day;
}

async function studio(h: Harness, expect: Expect, names: readonly string[]) {
  const group = await community(h, expect, 'Studio', { joinPolicy: 'open' });
  const members: SignedIn[] = [];
  for (const [i, name] of names.entries()) {
    const m = await member(h, expect, name, i === 0 ? {} : { open: false });
    await done(expect, m.d, M.CommunitiesJoin, { id: group.id }, `${name} joining 'Studio'`);
    members.push(m);
  }
  return { group, members };
}

async function qa(h: Harness, expect: Expect, communityId: string) {
  const start = nextThursday(h);
  const name = named('Q&A');
  const event = await done(expect, rest(h, USER), M.EventsCreate, {
    name, communityId, startsAt: start.toISOString(), endsAt: new Date(start.getTime() + 60 * 60_000).toISOString(), timeZone: 'UTC', repeat: { every: 'week' }, location: { kind: 'live' },
  }, "scheduling the weekly 'Q&A' for 'Studio'");
  return { event, start, name };
}

function offsetOf(zone: string, at: Date): number {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
}

const upcoming = async (expect: Expect, m: SignedIn, eventId: string) => (await done(expect, m.d, M.EventsList, {}, `${m.contact.firstName ?? 'the Member'} opening her events`)).events.find((e) => e.id === eventId);
const staffCount = async (h: Harness, expect: Expect) => (await done(expect, rest(h, USER), M.EventsList, { includeCancelled: true }, 'listing the events')).events.length;

export default {
  'memberships.event.schedule.ac8': async ({ h, expect }) => {
    const { group, members } = await studio(h, expect, ['Ada Lovelace']);
    const [ada] = members as [SignedIn];
    const { event, start, name } = await qa(h, expect, group.id);
    await done(expect, ada.d, M.EventsRsvp, { id: event.id, answer: 'going' }, 'Ada going');
    const mark = h.fakes.email.sent.length;
    await done(expect, rest(h, USER), M.EventsCancel, { id: event.id, occurrence: start.toISOString() }, "cancelling this week's 'Q&A'");
    await settle(h);
    const about = (since: number) => mailsTo(h, ada.contact.email ?? '', since).filter((mail) => `${mail.subject ?? ''} ${mail.text ?? ''}`.includes(name));
    expect.equal(about(mark).length, 1, 'Members were emailed of the cancellation');
    await h.clock.advance(60_000);
    const told = h.fakes.email.sent.length;
    await undo(h, expect, event.id);
    await settle(h);
    expect.equal((await upcoming(expect, ada, event.id))?.next?.startsAt, start.toISOString(), "the event is back: this week's 'Q&A' is next again");
    expect.equal(about(told).length, 1, 'and Ada gets one email saying it is on again');
  },
  'memberships.event.schedule.ac5': async ({ h, expect }) => {
    const { group, members } = await studio(h, expect, ['Ada Lovelace', 'Bob']);
    const [ada, bob] = members as [SignedIn, SignedIn];
    const { event, start, name } = await qa(h, expect, group.id);
    await done(expect, ada.d, M.EventsRsvp, { id: event.id, answer: 'going', reminders: false }, 'Ada turning reminders off');
    await done(expect, bob.d, M.EventsRsvp, { id: event.id, answer: 'going', reminders: true }, 'Bob keeping them on');
    const mark = h.fakes.email.sent.length;
    await h.clock.advance(start.getTime() - DAY + 60_000 - h.clock.now());
    await settle(h);
    const reminders = (m: SignedIn) => mailsTo(h, m.contact.email ?? '', mark).filter((mail) => `${mail.subject ?? ''} ${mail.text ?? ''}`.includes(name));
    expect.equal([reminders(bob).length, reminders(ada).length], [1, 0], 'a day before, Bob gets one reminder email, and Ada gets none');
  },
  'memberships.event.schedule.ac1': async ({ h, expect }) => {
    const { group, members } = await studio(h, expect, ['Ada Lovelace']);
    const [ada] = members as [SignedIn];
    const { event, start } = await qa(h, expect, group.id);
    const shown = await upcoming(expect, ada, event.id);
    expect.equal(shown?.next?.startsAt, start.toISOString(), "Ada sees the next 'Q&A' in her portal");
    expect.equal(shown?.next?.joinable, false, 'its join button does not work yet');
    await h.clock.advance(start.getTime() - 11 * 60_000 - h.clock.now());
    expect.equal((await upcoming(expect, ada, event.id))?.next?.joinable, false, '11 minutes before, not yet');
    await h.clock.advance(2 * 60_000);
    expect.equal((await upcoming(expect, ada, event.id))?.next?.joinable, true, 'from 10 minutes before the start, the join button works');
  },
  'memberships.event.schedule.ac2': async ({ h, expect }) => {
    const { group } = await studio(h, expect, ['Ada Lovelace']);
    const { event } = await qa(h, expect, group.id);
    const cy = await member(h, expect, 'Cy', { open: false });
    asMissing(expect, await call(cy.d, M.EventsRsvp, { id: event.id, answer: 'going' }), await call(cy.d, M.EventsRsvp, { id: MISSING, answer: 'going' }), 'Cy, not in Studio, opening the event by its link');
    expect.equal(await upcoming(expect, cy, event.id), undefined, 'nor is it among her events');
  },
  'memberships.event.schedule.ac3': async ({ h, expect }) => {
    const { group } = await studio(h, expect, ['Ada Lovelace']);
    const before = await staffCount(h, expect);
    const start = nextThursday(h);
    await asKim(h, without('create'), async (kim) =>
      forbidden(expect, await call(kim, M.EventsCreate, { name: 'Q&A', communityId: group.id, startsAt: start.toISOString(), endsAt: new Date(start.getTime() + 3_600_000).toISOString(), timeZone: 'UTC' }), "Kim scheduling an event for 'Studio'"),
    );
    expect.equal(await staffCount(h, expect), before, 'nothing is written');
  },
  'memberships.event.schedule.ac4': async ({ h, expect }) => {
    const { group } = await studio(h, expect, ['Ada Lovelace']);
    const before = await staffCount(h, expect);
    const start = nextThursday(h);
    const message = refused(expect, await call(rest(h, USER), M.EventsCreate, { name: 'Q&A', communityId: group.id, startsAt: start.toISOString(), endsAt: new Date(start.getTime() - 3_600_000).toISOString(), timeZone: 'UTC' }), 'invalid_input', 'an event that ends before it starts', 'endsAt');
    mentions(expect, message, ['start', 'end'], 'naming both times');
    expect.equal(await staffCount(h, expect), before, 'nothing is written');
  },
  'memberships.event.schedule.ac7': async ({ h, expect }) => {
    const { group, members } = await studio(h, expect, ['Ada Lovelace']);
    const [ada] = members as [SignedIn];
    const profile = await done(expect, ada.d, M.PortalProfileUpdate, { timeZone: 'Europe/Paris' }, 'Ada setting her profile to the time zone of Paris');
    expect.equal(profile.timeZone, 'Europe/Paris', 'her profile uses Paris time');
    expect.equal((await done(expect, ada.d, M.PortalProfileGet, {}, 'reading her profile')).timeZone, 'Europe/Paris', 'and keeps it');
    const day = new Date(h.clock.now() + 3 * DAY);
    const noon = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 12));
    const behind = ['America/Bogota', 'America/New_York', 'America/Santo_Domingo'].find((z) => offsetOf('Europe/Paris', noon) - offsetOf(z, noon) === 6 * 60);
    if (behind === undefined) throw new Error('no zone six hours behind Paris on that day');
    const start = new Date(Date.UTC(noon.getUTCFullYear(), noon.getUTCMonth(), noon.getUTCDate(), 18) - offsetOf(behind, noon) * 60_000);
    const event = await done(expect, rest(h, USER), M.EventsCreate, {
      name: named('Q&A'), communityId: group.id, startsAt: start.toISOString(), endsAt: new Date(start.getTime() + 60 * 60_000).toISOString(), timeZone: behind, location: { kind: 'live' },
    }, `scheduling 'Q&A' at 18:00 in ${behind}`);
    const shown = await upcoming(expect, ada, event.id);
    expect.equal(shown?.next?.startsAt, start.toISOString(), 'Ada opens the event');
    const local = shown?.next?.local ?? '';
    expect.ok(/\b00:00\b/.test(local) && !/18:00/.test(local), `it shows at midnight her time (${local})`);
    expect.ok(local.includes('Europe/Paris'), `with the time zone named (${local})`);
  },
} satisfies Bindings;

