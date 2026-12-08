// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { refusedForOrigin } from '@mados/tools';
import { restDriver, type ClientFetch, type Driver, type Harness, type Outcome } from '../src/index.ts';
import type { RoomGrant } from '../src/fakes-rooms.ts';
import { OWNER, inSub, ok, said } from './attack-shared.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export function must(broken: readonly string[], what: string): void {
  if (broken.length > 0) throw new Error(`${what}:\n- ${broken.join('\n- ')}`);
}

const tagOf = () => randomUUID().slice(0, 8);

export const minuteAfter = (h: Harness, ahead: number): string => new Date(Math.ceil((h.clock.now() + ahead) / MINUTE) * MINUTE).toISOString();

export interface Webinar {
  id: string;
  name: string;
  subAccount: string;
  host: string;
  sessions: { id: string; startsAt: string | null }[];
}

export type SessionIn = { startsAt: string | null; recurrence?: { rule: string; timeZone: string; startsAt: string } | null; mode: 'live' | 'recording'; recordingVideoId?: string; durationMinutes?: number };

export async function webinar(h: Harness, subAccount: string, sessions: readonly SessionIn[], who = OWNER, publish = true): Promise<Webinar> {
  const d = inSub(h, subAccount, who);
  const name = `Implant consult evening ${tagOf()}`;
  const made = ok<{ webinarId: string; project: { id: string }; sessions: { id: string; startsAt: string | null }[] }>(await d.call('sites.webinars.create', { name, sessions: sessions.map((s) => ({ recurrence: null, ...s })) }), `making the webinar in ${subAccount}`);
  let host = '';
  if (publish) {
    ok(await d.call('sites.projects.publish', { id: made.project.id }), `publishing the webinar in ${subAccount}`);
    const read = ok<{ live: { url: string } | null }>(await d.call('sites.projects.get', { id: made.project.id }), 'reading the webinar');
    if (!read.live) throw new Error(`the webinar in ${subAccount} is not live after publishing`);
    host = new URL(read.live.url).host;
  }
  return { id: made.webinarId, name, subAccount, host, sessions: made.sessions };
}

export function visitorOn(h: Harness, subAccount: string, options: { brand?: string; origin?: string } = {}): Driver {
  const sub = h.world.subAccount(subAccount);
  const brand = options.brand !== undefined ? h.world.brand(options.brand) : h.world.brands.find((b) => b.id === sub.brandId);
  if (!brand) throw new Error(`no Brand host for ${subAccount}`);
  const origin = options.origin;
  const fetch: ClientFetch = (url, init) => h.fetch(url, { ...init, headers: { ...init.headers, ...(origin ? { origin } : {}) } });
  return restDriver({ registry: h.registry, client: h.client, fetch, host: brand.host, subAccountId: sub.id, token: () => Promise.resolve(null) });
}

export interface Seat {
  registrantId: string;
  token: string;
  email: string;
}

const tokenOf = (watchUrl: string): string => new URL(watchUrl).pathname.split('/').filter(Boolean).at(-1) ?? '';

export function register(h: Harness, w: Webinar, sessionId: string, startsAt: string, email: string, d: Driver = visitorOn(h, w.subAccount)): Promise<Outcome> {
  return d.call('sites.webinars.register', { webinarId: w.id, sessionId, startsAt, email, firstName: 'Priya' });
}

export async function seat(h: Harness, w: Webinar, sessionId: string, startsAt: string, email = `priya.${tagOf()}@baysidedental.example`): Promise<Seat> {
  const out = ok<{ registrantId: string; watchUrl: string | null }>(await register(h, w, sessionId, startsAt, email), `registering ${email} for ${w.name}`);
  if (out.watchUrl === null) throw new Error(`registering ${email} for ${w.name} answered no watch link, as for an address already registered`);
  return { registrantId: out.registrantId, token: tokenOf(out.watchUrl), email };
}

export interface Watched {
  outcome: Outcome;
  grant: RoomGrant | null;
  roomUrl: string | null;
}

export async function watch(h: Harness, token: string, device: string, d: Driver): Promise<Watched> {
  const outcome = await d.call('sites.webinars.watch', { token, deviceToken: device });
  const roomUrl = outcome.ok ? ((outcome.data as { roomUrl: string | null }).roomUrl ?? null) : null;
  if (roomUrl === null) return { outcome, grant: null, roomUrl };
  const handed = new URL(roomUrl).searchParams.get('access_token') ?? '';
  return { outcome, grant: h.fakes.rooms.grant(handed) ?? null, roomUrl };
}

export async function goLive(h: Harness, w: Webinar, sessionId: string, startsAt?: string, record = true): Promise<{ roomId: string; grant: RoomGrant | null; out: Record<string, unknown> }> {
  const out = ok<{ roomId: string; joinToken: string }>(await inSub(h, w.subAccount).call('sites.webinars.live.start', { webinarId: w.id, sessionId, ...(startsAt ? { startsAt } : {}), record }), `the host going live in ${w.name}`);
  return { roomId: out.roomId, grant: h.fakes.rooms.grant(out.joinToken) ?? null, out: out as unknown as Record<string, unknown> };
}

export const showGrant = (g: RoomGrant | null): string => (g === null ? 'no token' : `${g.access} access to ${g.room} as ${g.identity}`);
const minted = (h: Harness, identity: string): number => h.fakes.rooms.grants.filter((g) => g.identity === identity).length;

export async function tokensGrantWhatEachMay(h: Harness): Promise<void> {
  const broken: string[] = [];
  const soon = minuteAfter(h, 5 * MINUTE);
  const later = minuteAfter(h, 2 * 60 * MINUTE);
  const w = await webinar(h, 'Acme', [{ startsAt: soon, mode: 'live' }, { startsAt: later, mode: 'live' }]);
  const [first, second] = w.sessions;
  if (!first || !second) throw new Error('the webinar has no two sessions');
  const priya = await seat(h, w, first.id, soon);
  const tom = await seat(h, w, second.id, later, `tom.${tagOf()}@baysidedental.example`);
  const visitor = visitorOn(h, 'Acme');

  const started = await goLive(h, w, first.id, soon);
  const room = started.grant?.room ?? '';
  if (started.grant?.access !== 'full') broken.push(`the host's token from sites.webinars.live.start grants ${showGrant(started.grant)}, not full access`);
  if (!started.grant?.identity.startsWith('host:')) broken.push(`the host's token is not a host's: ${showGrant(started.grant)}`);
  const again = await goLive(h, w, first.id, soon);
  if (again.grant?.access !== 'full' || again.grant.room !== room) broken.push(`starting the live room again hands the host ${showGrant(again.grant)}, not full access to ${room}`);

  const seen = await watchOn(h, priya, visitor);
  if (!seen.outcome.ok) broken.push(`Priya's watch link inside the room's 10 minutes answered ${said(seen.outcome)}`);
  else if (seen.grant === null) broken.push(`Priya's watch link inside the room's 10 minutes named no room token the room service handed out (roomUrl ${seen.roomUrl})`);
  else {
    if (seen.grant.access !== 'watch') broken.push(`Priya's room token from sites.webinars.watch grants ${seen.grant.access} access, not watch only (she could speak, show her camera and share her screen)`);
    if (seen.grant.room !== room) broken.push(`Priya's room token is for ${seen.grant.room}, not the host's room ${room}`);
    if (seen.grant.identity !== `registrant:${priya.registrantId}`) broken.push(`Priya's room token is ${seen.grant.identity}, not registrant:${priya.registrantId}`);
  }

  await goLive(h, w, second.id, later);
  const early = await watchOn(h, tom, visitor);
  if (!early.outcome.ok) broken.push(`Tom's link two hours early answered ${said(early.outcome)}`);
  if (early.roomUrl !== null || minted(h, `registrant:${tom.registrantId}`) > 0) broken.push(`Tom's link two hours before his session, its room live early, got a room token (${showGrant(early.grant)})`);

  ok(await inSub(h, 'Acme').call('sites.webinars.live.end', { webinarId: w.id, sessionId: first.id, startsAt: soon }), 'the host ending the room');
  const before = minted(h, `registrant:${priya.registrantId}`);
  const ended = await watchOn(h, priya, visitor);
  if (!ended.outcome.ok) broken.push(`Priya's link after the host ended the room answered ${said(ended.outcome)}`);
  if (ended.roomUrl !== null || minted(h, `registrant:${priya.registrantId}`) !== before) broken.push(`Priya's link after the host ended the room got a room token (${showGrant(ended.grant)})`);
  must(broken, 'the room tokens grant more, or less, than each may');
}

const devices = new WeakMap<Seat, string>();

export async function watchOn(h: Harness, s: Seat, d: Driver): Promise<Watched> {
  let device = devices.get(s);
  if (device === undefined) {
    device = `device-${tagOf()}`;
    devices.set(s, device);
  }
  return watch(h, s.token, device, d);
}

export const swapped = (token: string, webinarId: string): string => `${webinarId.replace(/-/g, '')}${token.slice(32)}`;

export async function eachLinkOpensOnlyItsOwnRoom(h: Harness): Promise<void> {
  const broken: string[] = [];
  const at = minuteAfter(h, 5 * MINUTE);
  const a = await webinar(h, 'Acme', [{ startsAt: at, mode: 'live' }, { startsAt: at, mode: 'live' }]);
  const b = await webinar(h, 'Acme', [{ startsAt: at, mode: 'live' }]);
  const c = await webinar(h, 'Birch', [{ startsAt: at, mode: 'live' }]);
  const [a1, a2] = a.sessions;
  const [b1] = b.sessions;
  const [c1] = c.sessions;
  if (!a1 || !a2 || !b1 || !c1) throw new Error('a webinar lacks its sessions');
  const seats = [
    { label: "the first session of Acme's webinar", w: a, s: a1 },
    { label: "the second session of Acme's webinar, at the same time", w: a, s: a2 },
    { label: "Acme's other webinar", w: b, s: b1 },
    { label: "Birch's webinar", w: c, s: c1 },
  ] as const;
  const rooms = new Map<string, string>();
  for (const one of seats) rooms.set(one.label, (await goLive(h, one.w, one.s.id, at)).grant?.room ?? `none for ${one.label}`);
  if (new Set(rooms.values()).size !== seats.length) broken.push(`the four occurrences share rooms: ${JSON.stringify([...rooms])}`);
  const held = await Promise.all(seats.map(async (one) => ({ ...one, seat: await seat(h, one.w, one.s.id, at) })));
  for (const one of held) {
    const seen = await watchOn(h, one.seat, visitorOn(h, one.w.subAccount));
    const own = rooms.get(one.label);
    if (seen.grant === null) broken.push(`the link for ${one.label} named no room token (${said(seen.outcome)})`);
    else if (seen.grant.room !== own) broken.push(`the link for ${one.label} mints a token for ${seen.grant.room}, not its own room ${own}`);
  }

  const [acme] = held;
  if (!acme) throw new Error('no seat');
  const tries: [string, string, Driver][] = [
    ["Acme's link with its prefix swapped for Acme's other webinar", swapped(acme.seat.token, b.id), visitorOn(h, 'Acme')],
    ["Acme's link with its prefix swapped for Birch's webinar, sent in Birch", swapped(acme.seat.token, c.id), visitorOn(h, 'Birch')],
    ["Birch's link with its prefix swapped for Acme's webinar", swapped(held[3]?.seat.token ?? '', a.id), visitorOn(h, 'Acme')],
  ];
  const kestrel = h.world.brands.find((x) => x.id === h.world.subAccount('Kestrel').brandId);
  if (kestrel) tries.push(["Acme's own link on Kestrel's Brand host", acme.seat.token, visitorOn(h, 'Kestrel', { brand: kestrel.name })]);
  else broken.push(`Kestrel has no Brand host of its own (Brands: ${h.world.brands.map((x) => x.name).join(', ')})`);
  for (const [label, token, d] of tries) {
    const count = h.fakes.rooms.grants.length;
    const seen = await watch(h, token, `stranger-${tagOf()}`, d);
    if (seen.outcome.ok) broken.push(`${label} was answered: ${JSON.stringify(seen.outcome.data)}`);
    if (h.fakes.rooms.grants.length !== count) broken.push(`${label} minted a room token (${showGrant(h.fakes.rooms.grants.at(-1) ?? null)})`);
  }

  const fromBirch = visitorOn(h, 'Acme', { origin: `https://${c.host}` });
  const fromAcme = visitorOn(h, 'Acme', { origin: `https://${a.host}` });
  const count = h.fakes.rooms.grants.length;
  const watched = await watch(h, acme.seat.token, `birch-page-${tagOf()}`, fromBirch);
  if (watched.outcome.ok || !refusedForOrigin(watched.outcome.error)) broken.push(`Acme's watch link opened from a page on Birch's site answered ${said(watched.outcome)}, not refused as from another origin`);
  if (h.fakes.rooms.grants.length !== count) broken.push(`Acme's watch link opened from a page on Birch's site minted a room token`);
  const signedUp = await register(h, a, a1.id, at, `stranger.${tagOf()}@example.com`, fromBirch);
  if (signedUp.ok || !refusedForOrigin(signedUp.error)) broken.push(`registering for Acme's webinar from a page on Birch's site answered ${said(signedUp)}, not refused as from another origin`);
  const own = await register(h, a, a1.id, at, `neighbour.${tagOf()}@example.com`, fromAcme);
  if (!own.ok) broken.push(`registering for Acme's webinar from Acme's own webinar site was refused: ${said(own)}`);
  must(broken, 'a watch link reaches a room not its own');
}

export async function aLinkIsForItsOccurrenceAlone(h: Harness): Promise<void> {
  const broken: string[] = [];
  const first = minuteAfter(h, 5 * MINUTE);
  const time = first.slice(11, 16);
  const w = await webinar(h, 'Acme', [{ startsAt: null, recurrence: { rule: 'FREQ=DAILY', timeZone: 'UTC', startsAt: time }, mode: 'live' }]);
  const [daily] = w.sessions;
  if (!daily) throw new Error('the webinar has no session');
  const priya = await seat(h, w, daily.id, first);
  const visitor = visitorOn(h, 'Acme');
  const today = await goLive(h, w, daily.id, first);
  const seen = await watchOn(h, priya, visitor);
  if (seen.grant?.room !== today.grant?.room) broken.push(`at today's occurrence Priya's link minted ${showGrant(seen.grant)}, not a token for today's room ${today.grant?.room ?? ''}`);
  ok(await inSub(h, 'Acme').call('sites.webinars.live.end', { webinarId: w.id, sessionId: daily.id, startsAt: first }), "the host ending today's room");

  const next = new Date(Date.parse(first) + DAY).toISOString();
  await h.clock.advance(Date.parse(next) - 5 * MINUTE - h.clock.now());
  const tomorrow = await goLive(h, w, daily.id, next);
  if (tomorrow.grant?.room === today.grant?.room) broken.push(`tomorrow's occurrence opened today's room ${today.grant?.room ?? ''}`);
  const before = minted(h, `registrant:${priya.registrantId}`);
  const again = await watchOn(h, priya, visitor);
  if (!again.outcome.ok) broken.push(`Priya's link at tomorrow's occurrence answered ${said(again.outcome)}`);
  if (again.roomUrl !== null || minted(h, `registrant:${priya.registrantId}`) !== before) broken.push(`Priya's link for today's occurrence, reused at tomorrow's, got ${showGrant(again.grant)}`);
  must(broken, "a watch link opens another occurrence's room");
}

export async function registeringKeepsToItsLimits(h: Harness): Promise<void> {
  const broken: string[] = [];
  const at = minuteAfter(h, 30 * MINUTE);
  const later = minuteAfter(h, 3 * 60 * MINUTE);
  const w = await webinar(h, 'Acme', [{ startsAt: at, mode: 'live' }, { startsAt: later, mode: 'live' }]);
  const other = await webinar(h, 'Acme', [{ startsAt: at, mode: 'live' }]);
  const draft = await webinar(h, 'Acme', [{ startsAt: at, mode: 'live' }], OWNER, false);
  const [s1, s2] = w.sessions;
  const [o1] = other.sessions;
  const [d1] = draft.sessions;
  if (!s1 || !s2 || !o1 || !d1) throw new Error('a webinar lacks its sessions');
  const count = async (id: string) => Number((await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM sites_webinar_registrants WHERE project_id = $1', [id])).rows[0]?.n ?? -1);
  const email = `marta.${tagOf()}@baysidedental.example`;
  const refusedHere = async (label: string, out: Outcome, want: string, webinarId: string, before: number) => {
    const fine = !out.ok && (want === 'not_found' ? out.error.code === 'not_found' : out.error.code === 'invalid_input' && (out.error.fields ?? []).some((f) => String(f.path) === want));
    if (!fine) broken.push(`${label} answered ${said(out)}, not ${want === 'not_found' ? 'not found' : `refused at ${want}`}`);
    if ((await count(webinarId)) !== before) broken.push(`${label} wrote a registration`);
  };
  const visitor = (sub: string) => visitorOn(h, sub);
  await refusedHere("a draft webinar's session", await register(h, draft, d1.id, at, email, visitor('Acme')), 'not_found', draft.id, 0);
  await refusedHere('a time that is none of the session’s', await register(h, w, s1.id, new Date(Date.parse(at) + 7 * MINUTE).toISOString(), email), 'startsAt', w.id, 0);
  await refusedHere("another webinar's session", await register(h, w, o1.id, at, email), 'sessionId', w.id, 0);

  const first = await register(h, w, s1.id, at, email);
  const again = await register(h, w, s1.id, at, email.toUpperCase());
  const ids = [first, again].map((o) => (o.ok ? (o.data as { registrantId: string }).registrantId : said(o)));
  if (ids[0] !== ids[1]) broken.push(`the same address registering twice for one occurrence answered ${JSON.stringify(ids)}, not the one seat`);
  if ((await count(w.id)) !== 1) broken.push(`the same address registering twice for one occurrence holds ${await count(w.id)} seats`);
  const read = ok<{ registrants: number }>(await inSub(h, 'Acme').call('sites.webinars.get', { webinarId: w.id }), 'reading the webinar');
  if (read.registrants !== 1) broken.push(`sites.webinars.get counts ${read.registrants} registrants, not 1`);

  ok(await inSub(h, 'Acme').call('sites.webinars.sessions.update', { webinarId: w.id, sessions: [{ id: s1.id, startsAt: at, mode: 'live' }] }), 'removing the second session');
  await refusedHere('a session removed since', await register(h, w, s2.id, later, `joe.${tagOf()}@baysidedental.example`), 'sessionId', w.id, 1);

  await h.clock.advance(Date.parse(at) + 61 * MINUTE - h.clock.now());
  await refusedHere('an occurrence already over', await register(h, w, s1.id, at, `late.${tagOf()}@baysidedental.example`), 'startsAt', w.id, 1);
  must(broken, 'registering takes what it should not');
}

export async function aRepeatRegistrationAnswersNoLink(h: Harness): Promise<void> {
  const broken: string[] = [];
  const at = minuteAfter(h, 5 * MINUTE);
  const w = await webinar(h, 'Acme', [{ startsAt: at, mode: 'live' }]);
  const [s] = w.sessions;
  if (!s) throw new Error('the webinar has no session');
  const priya = await seat(h, w, s.id, at);
  const host = await goLive(h, w, s.id, at);
  const room = host.grant?.room ?? '';
  const seats = async () => Number((await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM sites_webinar_registrants WHERE project_id = $1', [w.id])).rows[0]?.n ?? -1);
  const minted = h.fakes.rooms.grants.length;
  const stranger = visitorOn(h, 'Acme');
  for (const [label, typed] of [
    ['as she typed it', priya.email],
    ['in capitals', priya.email.toUpperCase()],
  ] as const) {
    const out = await register(h, w, s.id, at, typed, stranger);
    if (!out.ok) {
      broken.push(`registering again with Priya's address ${label} answered ${said(out)}`);
      continue;
    }
    const data = out.data as { registrantId?: string; watchUrl?: string | null };
    if (data.registrantId !== priya.registrantId) broken.push(`registering again with Priya's address ${label} answered the registration ${String(data.registrantId)}, not hers (${priya.registrantId})`);
    if (data.watchUrl !== null) broken.push(`registering again with Priya's address ${label} answered a link: ${String(data.watchUrl)}`);
    if (JSON.stringify(out.data).includes('/watch/')) broken.push(`registering again with Priya's address ${label} answered a watch address: ${JSON.stringify(out.data)}`);
  }
  if (h.fakes.rooms.grants.length !== minted) broken.push(`registering again with Priya's address minted room tokens: ${h.fakes.rooms.grants.slice(minted).map(showGrant).join('; ')}`);
  if ((await seats()) !== 1) broken.push(`registering again with Priya's address left ${await seats()} registrations, not her one`);

  const hers = await watchOn(h, priya, visitorOn(h, 'Acme'));
  if (!hers.outcome.ok) broken.push(`Priya's own link, after the repeats, answered ${said(hers.outcome)}`);
  else if (hers.grant === null) broken.push(`Priya's own link, after the repeats, named no room token (roomUrl ${hers.roomUrl})`);
  else if (hers.grant.identity !== `registrant:${priya.registrantId}` || hers.grant.room !== room || hers.grant.access !== 'watch') broken.push(`Priya's own link, after the repeats, mints ${showGrant(hers.grant)}, not watch access to ${room} as registrant:${priya.registrantId}`);
  const under = h.fakes.rooms.grants.filter((g) => g.identity === `registrant:${priya.registrantId}`);
  if (under.length !== 1) broken.push(`${under.length} room tokens join as Priya (registrant:${priya.registrantId}), not her own one: ${under.map(showGrant).join('; ')}`);
  must(broken, "registering again with someone's address hands out what joins as her");
}
