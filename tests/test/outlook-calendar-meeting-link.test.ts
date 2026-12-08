// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { googleCalendar, icloudCalendar, outlookCalendar } from '@mados/calendar-providers';
import { createCalendarApis, type GraphPlace } from '../src/fakes-calendar-apis.ts';
import { PUBLIC_ADDRESS } from '../src/fakes-http.ts';

type Body = Record<string, unknown>;
type Write = { method: string; url: string; body: Body | string };

function recorder(writes: Write[]) {
  const made = new Set<string>();
  return {
    lookup: () => Promise.resolve(['8.8.8.8']),
    send: async (_address: string, request: Request) => {
      const url = new URL(request.url);
      if (url.host.endsWith('icloud.com')) {
        writes.push({ method: request.method, url: `${url.host}${url.pathname}`, body: await request.text() });
        return new Response(null, { status: 201 });
      }
      const body = (await request.json()) as Body;
      writes.push({ method: request.method, url: `${url.host}${url.pathname}`, body });
      const id = typeof body['id'] === 'string' ? body['id'] : 'event';
      if (request.method === 'POST' && made.has(id)) return Response.json({}, { status: 409 });
      made.add(id);
      return Response.json({ id });
    },
  };
}

const event = { ourId: 'booking-2041', title: 'Discovery call', start: '2026-12-07T15:00:00.000Z', end: '2026-12-07T15:30:00.000Z' };
const moved = { ...event, start: '2026-12-07T16:00:00.000Z', end: '2026-12-07T16:30:00.000Z' };
const app = { clientId: 'test-client', clientSecret: 'test-secret' };
const TEAMS = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0';
const ZOOM = 'https://us02web.zoom.us/j/81234567890?pwd=abc';
const ROOM: GraphPlace = { displayName: 'Front desk, Bayside Dental' };

function joinOf(body: Body | string) {
  if (typeof body === 'string') {
    const lines = body.replace(/\r\n[ \t]/g, '').split('\r\n');
    return { location: lines.find((l) => l.startsWith('LOCATION:'))?.slice('LOCATION:'.length) ?? null, url: lines.find((l) => l.startsWith('URL:'))?.slice('URL:'.length) ?? null };
  }
  return { location: typeof body['location'] === 'string' ? body['location'] : null };
}

it.each([
  ['a Teams meeting', TEAMS],
  ['a Zoom meeting', ZOOM],
  ['a Google Meet space', 'https://meet.google.com/abc-defg-hij'],
])("writes %s's join link into the booking's iCloud events, new and moved, as into its Google one", async (_maker, videoUrl) => {
  const googleWrites: Write[] = [];
  const google = googleCalendar({ app, now: Date.now, notifyUrl: 'https://hooks.example.test/google', channelToken: () => 'test-channel', network: recorder(googleWrites) });
  const icloudWrites: Write[] = [];
  const icloud = icloudCalendar({ now: Date.now, signInUrl: 'https://hooks.example.test/calendars/icloud/sign-in', network: recorder(icloudWrites) });
  for (const [driver, calendarId] of [[google, 'calendar-1'], [icloud, 'https://p01-caldav.icloud.com/123/calendars/home/']] as const) {
    if (!driver.push) throw new Error('a driver makes no calendar copies');
    await driver.push('Bearer test', calendarId, { ...event, videoUrl }, false);
    await driver.push('Bearer test', calendarId, { ...moved, videoUrl }, true);
    await driver.push('Bearer test', calendarId, { ...event, ourId: 'private-booking', title: 'Busy' }, false);
  }
  expect(googleWrites.map((w) => [w.method, joinOf(w.body)])).toEqual([
    ['POST', { location: videoUrl }],
    ['POST', { location: videoUrl }],
    ['PATCH', { location: videoUrl }],
    ['POST', { location: null }],
  ]);
  const patched = googleWrites[2]?.body;
  expect(typeof patched === 'object' ? Object.keys(patched).sort() : patched).toEqual(['end', 'extendedProperties', 'location', 'start', 'status', 'summary', 'transparency']);
  expect(icloudWrites.map((w) => [w.method, joinOf(w.body)])).toEqual([
    ['PUT', { location: videoUrl.replace(/[,;]/g, (c) => `\\${c}`), url: videoUrl }],
    ['PUT', { location: videoUrl.replace(/[,;]/g, (c) => `\\${c}`), url: videoUrl }],
    ['PUT', { location: null, url: null }],
  ]);
});

async function outlookAtGraph() {
  const apis = createCalendarApis();
  const outlook = outlookCalendar({ app: apis.apps.microsoft, network: apis.network, now: Date.now, notifyUrl: 'https://hooks.example.test/graph', lifecycleUrl: 'https://hooks.example.test/graph/lifecycle', clientState: () => 'test-state' });
  if (!outlook.grant || !outlook.calendars || !outlook.push) throw new Error('the Outlook driver makes no calendar copies');
  const { code } = apis.outlook.signIn('kim');
  const auth = (await outlook.grant(code, 'https://hooks.example.test/calendars/callback/outlook', 'verifier')).access.header;
  const calendarId = (await outlook.calendars(auth))[0]?.id ?? '';
  const push = outlook.push.bind(outlook);
  const of = (ourId: string) => {
    const found = apis.outlook.events.find((e) => e.ourId === ourId);
    if (!found) throw new Error(`Graph holds no event for ${ourId}`);
    return found;
  };
  return {
    apis,
    write: (e: { ourId: string; title: string; start: string; end: string; videoUrl?: string }, again: boolean) => push(auth, calendarId, e, again),
    of,
    place: (ourId: string, locations: GraphPlace[]) => {
      of(ourId).locations = locations;
    },
    async held(ourId: string) {
      const id = of(ourId).id;
      const answer = await apis.network.send(PUBLIC_ADDRESS, new Request(`https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(id)}`, { headers: { authorization: auth } }));
      const e = (await answer.json()) as { subject: string; start: { dateTime: string }; location: { displayName: string }; locations: { displayName: string; locationUri?: string }[]; singleValueExtendedProperties?: { id: string; value: string }[] };
      return {
        subject: e.subject,
        start: new Date(`${e.start.dateTime.slice(0, 19)}Z`).toISOString(),
        location: e.location.displayName,
        locations: e.locations.map((l) => l.displayName),
        mark: e.singleValueExtendedProperties?.find((p) => p.id.endsWith('Name bookingLink'))?.value ?? null,
      };
    },
  };
}

it("puts the join link on a new Outlook event, and moves it without writing where it takes place again, keeping a room the person typed", async () => {
  const g = await outlookAtGraph();
  await g.write({ ...event, videoUrl: TEAMS }, false);
  expect(await g.held(event.ourId), 'the new event').toEqual({ subject: 'Discovery call', start: event.start, location: TEAMS, locations: [TEAMS], mark: TEAMS });
  g.place(event.ourId, [...(g.of(event.ourId).locations ?? []), ROOM]);
  await g.write({ ...moved, videoUrl: TEAMS }, true);
  expect(await g.held(event.ourId), 'moved, with the room kept').toEqual({ subject: 'Discovery call', start: moved.start, location: `${TEAMS}; ${ROOM.displayName}`, locations: [TEAMS, ROOM.displayName], mark: TEAMS });
  g.place(event.ourId, [ROOM]);
  await g.write({ ...event, videoUrl: TEAMS }, true);
  expect(await g.held(event.ourId), 'moved back, the room alone kept').toEqual({ subject: 'Discovery call', start: event.start, location: ROOM.displayName, locations: [ROOM.displayName], mark: TEAMS });
});

it('replaces only our own link when the meeting changes, beside a room the person typed', async () => {
  const g = await outlookAtGraph();
  await g.write({ ...event, videoUrl: TEAMS }, false);
  g.place(event.ourId, [ROOM, ...(g.of(event.ourId).locations ?? [])]);
  await g.write({ ...event, videoUrl: ZOOM }, true);
  expect(await g.held(event.ourId)).toEqual({ subject: 'Discovery call', start: event.start, location: `${ROOM.displayName}; ${ZOOM}`, locations: [ROOM.displayName, ZOOM], mark: ZOOM });
});

it('takes our link off a copy that turns private, keeping a room the person typed, and clears our mark when the person had replaced the link', async () => {
  const g = await outlookAtGraph();
  await g.write({ ...event, videoUrl: TEAMS }, false);
  await g.write({ ...moved, title: 'Busy' }, true);
  expect(await g.held(event.ourId), 'private, alone').toEqual({ subject: 'Busy', start: moved.start, location: '', locations: [], mark: '' });
  const beside = { ...event, ourId: 'booking-2042' };
  await g.write({ ...beside, videoUrl: TEAMS }, false);
  g.place(beside.ourId, [...(g.of(beside.ourId).locations ?? []), ROOM]);
  await g.write({ ...beside, title: 'Busy' }, true);
  expect(await g.held(beside.ourId), 'private, beside a room').toEqual({ subject: 'Busy', start: event.start, location: ROOM.displayName, locations: [ROOM.displayName], mark: '' });
  const replaced = { ...event, ourId: 'booking-2043' };
  await g.write({ ...replaced, videoUrl: TEAMS }, false);
  g.place(replaced.ourId, [ROOM]);
  await g.write({ ...replaced, title: 'Busy' }, true);
  expect(await g.held(replaced.ourId), 'private, the link replaced').toEqual({ subject: 'Busy', start: event.start, location: ROOM.displayName, locations: [ROOM.displayName], mark: '' });
});

it('leaves an event Graph will not read as it was, failing the update so it is tried again, and makes it private once Graph reads it', async () => {
  const g = await outlookAtGraph();
  await g.write({ ...event, videoUrl: TEAMS }, false);
  const before = await g.held(event.ourId);
  const id = g.of(event.ourId).id;
  g.apis.graphFault((request) => (request.method === 'GET' && new URL(request.url).pathname.endsWith(`/me/events/${encodeURIComponent(id)}`) ? { status: 403, body: { error: { code: 'ErrorAccessDenied', message: 'Access is denied. Check credentials and try again.' } } } : null));
  const refused = await g.write({ ...moved, title: 'Busy' }, true).then(
    () => null,
    (error: unknown) => ({ kind: (error as { kind?: unknown }).kind }),
  );
  g.apis.graphFault(null);
  expect(refused, 'the update fails, to be tried again').toEqual({ kind: 'unavailable' });
  expect(await g.held(event.ourId), 'the event is as it was').toEqual(before);
  await g.write({ ...moved, title: 'Busy' }, true);
  expect(await g.held(event.ourId), 'read again: private').toEqual({ subject: 'Busy', start: moved.start, location: '', locations: [], mark: '' });
});

it('adds the link to a copy made before Outlook copies carried one, beside a room the person typed, and moves an in-person booking without writing its place', async () => {
  const g = await outlookAtGraph();
  await g.write(event, false);
  const typed = { ...event, ourId: 'booking-2044' };
  await g.write(typed, false);
  g.place(typed.ourId, [ROOM]);
  await g.write({ ...event, videoUrl: ZOOM }, true);
  await g.write({ ...typed, videoUrl: ZOOM }, true);
  expect([await g.held(event.ourId), await g.held(typed.ourId)]).toEqual([
    { subject: 'Discovery call', start: event.start, location: ZOOM, locations: [ZOOM], mark: ZOOM },
    { subject: 'Discovery call', start: event.start, location: `${ROOM.displayName}; ${ZOOM}`, locations: [ROOM.displayName, ZOOM], mark: ZOOM },
  ]);
  const inPerson = { ...event, ourId: 'booking-2045' };
  await g.write(inPerson, false);
  g.place(inPerson.ourId, [ROOM]);
  await g.write({ ...moved, ourId: inPerson.ourId }, true);
  expect(await g.held(inPerson.ourId)).toEqual({ subject: 'Discovery call', start: moved.start, location: ROOM.displayName, locations: [ROOM.displayName], mark: null });
});
