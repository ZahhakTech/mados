// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomUUID } from 'node:crypto';
import { OUTSIDE_NOTICE, outsideEither, type OutsideProvider } from '@mados/calendars';
import { GMAIL_SEND_NETWORK } from '@mados/email';
import { DIRECTION_VERSION, RELAY_EVENT_PATH, RelayRefusal, RelayUncertain, SIGN_IN_SEAM, handleOf, relaySignIn, signRelay } from '@mados/relay';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { relayCode } from '../src/modules/calendars.ts';
import { ADMIN, allDay, book, calendar, contact, freshDay, instant, ok, rest, userId, type CalendarOut } from './attack-calendars.ts';
import { CALENDAR_RETURN, calendarWorld, listening, mail, whereHeld, type CalendarWorld } from './attack-provider-relay-calendars.ts';
import { ACME, BIRCH, KEY_A, KEY_B, OTHER, RELAY, T0, UUID, holdsToken, may, storedAs, thrown } from './attack-provider-relay-sign-in.ts';

const GOOGLE = 'calendar.google';
const FROM = new Date(T0).toISOString();
const TO = new Date(T0 + 7 * 86_400_000).toISOString();
const PLACE = { accountId: 'account_of_install_a', subAccountId: ACME };
const notYours = (network: string) => `A connection this call names is not one this install made through this relay for ${network}.`;
const NO_HANDLE = 'This call names no connection made through this relay.';

async function refused403(promise: Promise<unknown> | undefined, what: string): Promise<string> {
  const error = await thrown(promise ?? Promise.resolve());
  expect(error, what).toBeInstanceOf(RelayRefusal);
  expect((error as RelayRefusal).status, what).toBe(403);
  return (error as RelayRefusal).message;
}

const withState = (state: string) => ({ state, redirectUri: CALENDAR_RETURN, place: PLACE });

async function connectedGoogle(w: CalendarWorld, a: ReturnType<CalendarWorld['install']>, user = 'user-sam') {
  const google = a.outside('google');
  const person = w.google.signIn('Sam', ['primary', 'team']);
  const link = await google.approvalUrl?.('state-of-the-install', CALENDAR_RETURN, user, PLACE);
  const { back } = await w.open(link ?? '', person.code);
  const connected = await google.connect(back?.searchParams.get('code') ?? '', user, withState('state-of-the-install'));
  return { google, person, link: new URL(link ?? ''), back, connected, handle: w.broker.directions.at(-1)?.handle ?? '' };
}

describe('a calendar through the relay, from the approval link to a call', () => {
  it("the approval link is the relay's page for that Sub-account and person, carrying the state and where it comes back to; the connect answers the handle marked as a relay's, the calendars and the direction; each call carries the handle and reaches the provider with the token, and the install hears no token", async () => {
    const w = calendarWorld();
    const a = w.install();
    const { google, person, link, back, connected, handle } = await connectedGoogle(w, a);
    expect([link.origin, link.searchParams.get('state'), link.searchParams.get('redirect_uri')]).toEqual([RELAY, 'state-of-the-install', CALENDAR_RETURN]);
    expect(link.pathname).toMatch(/^\/sign-in\/[\w-]{20,}$/);
    expect(w.sent[0]).toEqual({
      key: 'rk_a',
      id: expect.stringMatching(UUID) as string,
      call: { seam: 'relay.sign-in', method: 'start', args: [{ network: GOOGLE, subAccountId: ACME, returnTo: CALENDAR_RETURN, state: 'state-of-the-install', user: 'user-sam' }], subAccountId: ACME },
      status: 200,
    });
    expect(w.exchanges).toEqual([{ provider: 'google', installId: 'install_a', subAccountId: ACME, user: 'user-sam' }]);
    expect([`${back?.origin ?? ''}${back?.pathname ?? ''}`, back?.searchParams.get('state'), back?.searchParams.get('error')]).toEqual([CALENDAR_RETURN, 'state-of-the-install', null]);
    expect(handle).toMatch(/^rh_/);
    expect(connected).toEqual({
      account: storedAs(handle),
      calendars: [{ id: 'primary', name: "Sam's primary" }, { id: 'team', name: "Sam's team" }],
      direction: { version: DIRECTION_VERSION, givenAt: new Date(T0).toISOString() },
    });
    const pushed = await google.push?.(connected.account, 'primary', { ourId: 'booking-1', title: 'Cut', start: FROM, end: TO });
    expect(pushed?.eventId).toMatch(/^evt_/);
    expect(await google.busy?.(connected.account, ['primary'], FROM, TO)).toHaveLength(1);
    await google.remove?.(connected.account, 'primary', 'booking-1');
    expect(w.google.asked).toEqual([
      { method: 'push', args: [person.token, 'primary', { ourId: 'booking-1', title: 'Cut', start: FROM, end: TO }] },
      { method: 'busy', args: [person.token, ['primary'], FROM, TO] },
      { method: 'remove', args: [person.token, 'primary', 'booking-1'] },
    ]);
    expect(w.sent.slice(-3).map((s) => [s.call.seam, s.call.method, s.call.args[0], s.status])).toEqual([
      ['calendars.outside.google', 'push', handle, 200],
      ['calendars.outside.google', 'busy', handle, 200],
      ['calendars.outside.google', 'remove', handle, 200],
    ]);
    expect(w.google.events).toEqual([]);
    await expect(google.approvalUrl?.('state-2', CALENDAR_RETURN, 'user-sam')).rejects.toThrow('An approval through a relay is asked for a Sub-account.');
    expect(holdsToken(w.heard.join('\n'), w.tokens())).toEqual([]);
  });

  it("a connect whose answer was lost is not known, never a refusal; asked again with the same code it connects once, with the handle the relay made; and a relay that does not answer connects nothing", async () => {
    const w = calendarWorld();
    const a = w.install();
    const google = a.outside('google');
    const person = w.google.signIn('Sam');
    const { back } = await w.open((await google.approvalUrl?.('state-1', CALENDAR_RETURN, 'user-sam', PLACE)) ?? '', person.code);
    const code = back?.searchParams.get('code') ?? '';
    w.state.down = true;
    expect(await thrown(google.connect(code, 'user-sam', withState('state-1')))).toBeInstanceOf(RelayUncertain);
    w.state.down = false;
    w.state.lose = 1;
    expect(await thrown(google.connect(code, 'user-sam', withState('state-1')))).toBeInstanceOf(RelayUncertain);
    const handle = w.broker.directions[0]?.handle ?? '';
    expect((await google.connect(code, 'user-sam', withState('state-1'))).account).toBe(storedAs(handle));
    expect(w.broker.directions).toHaveLength(1);
    const finishes = w.sent.filter((s) => s.call.method === 'finish');
    expect(finishes.map((s) => [s.id, s.status])).toEqual([
      [`relay.sign-in:finish:${createHash('sha256').update(code).digest('hex')}`, null],
      [`relay.sign-in:finish:${createHash('sha256').update(code).digest('hex')}`, null],
      [`relay.sign-in:finish:${createHash('sha256').update(code).digest('hex')}`, 200],
    ]);
    expect(holdsToken(w.heard.join('\n'), w.tokens())).toEqual([]);
  });
});

describe("whose sign-in a relay's code is", () => {
  it("regression: a relay's code finishes a calendar's sign-in only with the state its approval link carried, and once: another User with the code and a state of her own is refused, before Sam used it or after; refused first, the code is spent and its connection ended, so Sam's own connect finishes nothing; and a code finished with its state works no second time", async () => {
    const w = calendarWorld();
    const a = w.install();
    const google = a.outside('google');
    const kim = withState('state-made-for-kim');
    await google.approvalUrl?.(kim.state, CALENDAR_RETURN, 'user-kim', PLACE);
    const samSignsIn = async (state: string) => {
      const link = await google.approvalUrl?.(state, CALENDAR_RETURN, 'user-sam', PLACE);
      const { back } = await w.open(link ?? '', w.google.signIn('Sam').code);
      expect(back?.searchParams.get('state')).toBe(state);
      return { code: back?.searchParams.get('code') ?? '', handle: w.broker.directions.at(-1)?.handle ?? '' };
    };

    const first = await samSignsIn('state-made-for-sam');
    await expect(google.connect(first.code, 'user-kim', kim)).rejects.toThrow('can no longer be finished');
    expect(await a.signIn.status({ handle: first.handle })).toMatchObject({ state: 'ended' });
    await expect(google.connect(first.code, 'user-sam', withState('state-made-for-sam'))).rejects.toThrow();
    expect(await a.signIn.status({ handle: first.handle })).toMatchObject({ state: 'ended' });

    const second = await samSignsIn('state-made-for-sam-2');
    expect((await google.connect(second.code, 'user-sam', withState('state-made-for-sam-2'))).account).toBe(storedAs(second.handle));
    await expect(google.connect(second.code, 'user-kim', kim)).rejects.toThrow();
    expect(await a.signIn.status({ handle: second.handle })).toMatchObject({ state: 'live' });
    expect(((await thrown(a.connector.seam(SIGN_IN_SEAM).finish({ code: second.code, state: 'state-made-for-sam-2' }))) as Error).message).toContain('used');
    expect(w.broker.directions.map((d) => d.handle)).toEqual([first.handle, second.handle]);
    expect(holdsToken(w.heard.join('\n'), w.tokens())).toEqual([]);
  });
});

describe('a calendar handle used where it does not belong is 403, and nothing is asked of the provider', () => {
  it("by another install with its own key, for another provider or network, for another Sub-account when the call names one, a handle nobody was given, the provider's token itself, and no handle at all; it still works where it belongs", async () => {
    const w = calendarWorld();
    const a = w.install(KEY_A);
    const b = w.install(KEY_B);
    const { connected, handle, person } = await connectedGoogle(w, a);
    const zoomed = await w.signedIn(a, 'calendar.zoom', ACME, w.zoom.signIn('Sam').code, 'user-sam');
    const mailbox = await w.signedIn(a, GMAIL_SEND_NETWORK, ACME, w.mail.signIn('sam@acme.example').code, 'user-sam');
    const reached = w.reached();
    const meeting = { bookingId: 'booking-1', title: 'Cut', start: FROM, end: TO };

    const theirs = b.outside('google');
    expect(await refused403(theirs.busy?.(connected.account, ['primary'], FROM, TO), "B's busy read")).toBe(notYours(GOOGLE));
    expect(await refused403(theirs.push?.(connected.account, 'primary', { ourId: 'b-1', title: 'Theirs', start: FROM, end: TO }), "B's push")).toBe(notYours(GOOGLE));
    expect(await refused403(theirs.remove?.(connected.account, 'primary', 'booking-1'), "B's remove")).toBe(notYours(GOOGLE));
    expect(await refused403(b.outside('zoom').meeting?.(storedAs(zoomed.handle), meeting), "B's meeting")).toBe(notYours('calendar.zoom'));
    expect(await b.mailbox.send(mail(mailbox.handle, OTHER), may)).toEqual({ status: 'refused', reason: notYours(GMAIL_SEND_NETWORK), code: 'relay_403' });
    expect((await thrown(b.signIn.status({ handle }))) instanceof Error).toBe(true);
    await b.signIn.disconnect({ handle });
    expect(await a.signIn.status({ handle })).toMatchObject({ state: 'live' });

    expect(await refused403(a.outside('outlook').busy?.(connected.account, ['primary'], FROM, TO), 'a Google handle at Outlook')).toBe(notYours('calendar.outlook'));
    expect(await refused403(a.outside('zoom').meeting?.(connected.account, meeting), 'a Google handle at Zoom')).toBe(notYours('calendar.zoom'));
    expect(await refused403(a.outside('google').busy?.(storedAs(zoomed.handle), [], FROM, TO), 'a Zoom handle at Google')).toBe(notYours(GOOGLE));
    expect(await refused403(a.outside('google').busy?.(storedAs(mailbox.handle), [], FROM, TO), "a mailbox's handle at Google")).toBe(notYours(GOOGLE));
    expect(await a.mailbox.send(mail(handle, ACME), may)).toEqual({ status: 'refused', reason: notYours(GMAIL_SEND_NETWORK), code: 'relay_403' });

    expect(await refused403(a.outside('google').busy?.('relay:rh_nobodys', [], FROM, TO), "nobody's handle")).toBe(notYours(GOOGLE));
    expect(await refused403(a.outside('google').busy?.(person.token, [], FROM, TO), 'the token itself')).toBe(notYours(GOOGLE));

    expect(await w.raw(KEY_A, { seam: 'calendars.outside.google', method: 'busy', args: [handle, ['primary'], FROM, TO], subAccountId: BIRCH })).toEqual({ status: 403, reason: notYours(GOOGLE) });
    expect(await w.raw(KEY_A, { seam: 'calendars.outside.google', method: 'busy', args: [], subAccountId: ACME })).toEqual({ status: 403, reason: NO_HANDLE });
    expect(await w.raw(KEY_A, { seam: 'calendars.outside.google', method: 'push', args: [{ handle }, 'primary', { ourId: 'x', title: 'x', start: FROM, end: TO }] })).toEqual({ status: 403, reason: NO_HANDLE });

    expect(w.reached()).toBe(reached);
    expect(holdsToken(w.heard.join('\n'), w.tokens())).toEqual([]);
    expect(await a.outside('google').busy?.(connected.account, ['primary'], FROM, TO)).toEqual([]);
    expect((await w.raw(KEY_A, { seam: 'calendars.outside.google', method: 'busy', args: [handle, ['primary'], FROM, TO], subAccountId: ACME })).status).toBe(200);
    expect(w.google.asked.map((c) => [c.method, c.args[0]])).toEqual([['busy', person.token], ['busy', person.token]]);
  });
});

describe("a provider on a server with an app of its own and a relay", () => {
  it("a new sign-in goes through the relay while the relay serves the provider and through the server's own app once it does not; each account's calls, and the account let go, go to whichever signed it in", async () => {
    const w = calendarWorld();
    const a = w.install();
    const ownAsked: string[] = [];
    const ownReleased: string[] = [];
    const own: OutsideProvider = {
      kind: 'calendar',
      connect: (code) => Promise.resolve({ account: `own-account-for-${code}`, calendars: [{ id: 'primary', name: 'Calendar' }] }),
      approvalUrl: (state) => `https://accounts.google.example/approve?state=${state}`,
      busy: (account) => {
        ownAsked.push(account);
        return Promise.resolve([]);
      },
      release: (account) => {
        ownReleased.push(account);
        return Promise.resolve();
      },
    };
    const relayed = a.outside('google');
    const through = outsideEither(own, relayed, true);
    const direct = outsideEither(own, relayed, false);

    const person = w.google.signIn('Sam');
    const link = await through.approvalUrl?.('state-1', CALENDAR_RETURN, 'user-sam', PLACE);
    expect(new URL(link ?? '').origin).toBe(RELAY);
    const viaRelay = await through.connect((await w.open(link ?? '', person.code)).back?.searchParams.get('code') ?? '', 'user-sam', withState('state-1'));
    expect(handleOf(viaRelay.account)).toBe(w.broker.directions[0]?.handle);
    expect(await direct.approvalUrl?.('state-2', CALENDAR_RETURN, 'user-kim', PLACE)).toBe('https://accounts.google.example/approve?state=state-2');
    const viaOwn = await direct.connect('code-of-the-own-app', 'user-kim');
    expect(viaOwn).toEqual({ account: 'own-account-for-code-of-the-own-app', calendars: [{ id: 'primary', name: 'Calendar' }] });
    expect(w.broker.directions).toHaveLength(1);

    const sent = w.sent.length;
    await direct.busy?.(viaRelay.account, ['primary'], FROM, TO);
    expect(ownAsked).toEqual([]);
    expect(w.google.asked).toEqual([{ method: 'busy', args: [person.token, ['primary'], FROM, TO] }]);
    await through.busy?.(viaOwn.account, ['primary'], FROM, TO);
    expect(ownAsked).toEqual([viaOwn.account]);
    expect(w.sent.length).toBe(sent + 1);
    await through.release?.(viaOwn.account);
    expect(ownReleased).toEqual([viaOwn.account]);
    expect(await a.signIn.status({ handle: handleOf(viaRelay.account) ?? '' })).toMatchObject({ state: 'live' });
    await direct.release?.(viaRelay.account);
    expect(ownReleased).toEqual([viaOwn.account]);
    expect(await a.signIn.status({ handle: handleOf(viaRelay.account) ?? '' })).toMatchObject({ state: 'ended', reason: 'disconnected' });

    const none = outsideEither(undefined, relayed, false);
    expect('approvalUrl' in none).toBe(false);
    await expect(none.connect('any-code', 'user-sam')).rejects.toThrow('This provider has no sign-in set up on this server.');
    await expect(none.busy?.(viaOwn.account, [], FROM, TO)).rejects.toThrow('The provider this account was signed in through is not set up on this server any more.');
    expect(holdsToken(w.heard.join('\n'), w.tokens())).toEqual([]);
  });
});

const SAM = 'Sam';
const KIM = 'Kim';
const INSTALL = 'install_harness';
const CAL = 'fake-calendar';
const VID = 'fake-video';
const SEAM = `calendars.outside.${CAL}`;
const BALANCE = "This install's relay balance cannot cover the call.";
const STAFF = 'Admin of Harbor';
const STATE_REFUSED = 'This approval was not started here for this account, or it expired.';
const LEVEL = "calendars.outside needs an Approved install, and this one is Instant. The install's Owner applies for Approved at https://relay.harness.example/account.";

interface Connection {
  id: string;
  userId: string;
  provider: string;
  kind: string;
  status: string;
  lastSyncedAt: string | null;
  calendars: { id: string; name: string; blocks: boolean; receivesBookings: boolean }[];
}
interface Booking {
  id: string;
  status: string;
  start: string;
  end: string;
  location: { kind: string; videoUrl: string | null };
}
interface Item {
  id: string;
  kind: string;
  title: string;
  detail: string;
}

let h: Harness;
const events: string[] = [];
const calendars = new Map<string, CalendarOut>();

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, relay: { calendars: true } });
  h.fakes.relay.bindInstall(async (request) => {
    events.push(await request.clone().text());
    return h.api.fetch(request);
  });
  for (const who of [SAM, KIM]) ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, who), hours: allDay('UTC') }), `setting ${who}'s hours`);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const said = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 500)}` : `refused ${o.error.code}: ${o.error.message} ${JSON.stringify(o.error.fields ?? [])}`);
const codeOf = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);
const directions = () => h.fakes.relay.broker.directions;
const relayed = (at: number) => h.fakes.relay.calls.slice(at).map((c) => `${c.seam ?? 'page'}.${c.method ?? 'open'}:${c.status ?? 'none'}`);
const mark = () => h.fakes.relay.calls.length;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function well(): void {
  h.fakes.relay.down(false);
  h.fakes.relay.garbleNext(0);
  h.fakes.relay.loseNext(0);
  h.fakes.relay.refuseNext(402, '', 0);
}

async function until<T>(check: () => Promise<T | null> | T | null, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(100);
  }
}

async function row(id: string): Promise<{ account: string; status: string; lastSyncedAt: string | null; version: number }> {
  const { rows } = await h.pools.admin.query<{ data: { account: string; status: string; lastSyncedAt: string | null }; version: number }>('SELECT data, version FROM calendar_objects WHERE id = $1', [id]);
  const found = rows[0];
  if (!found) throw new Error(`no connection ${id}`);
  return { account: found.data.account, status: found.data.status, lastSyncedAt: found.data.lastSyncedAt, version: Number(found.version) };
}

async function approve(who: string, provider: string, kind: 'calendar' | 'video', subAccount = 'Acme'): Promise<{ code: string; state: string }> {
  const asked = ok<{ url: string; state: string }>(await rest(h, who, subAccount).call('calendars.connections.approval', { provider, kind }), `${who} opening ${provider}'s approval screen`);
  return { code: new URL(asked.url).searchParams.get('code') ?? '', state: asked.state };
}

const mine = async (who: string): Promise<Connection[]> => ok<{ connections: Connection[] }>(await rest(h, who).call('calendars.connections.list', {}), `listing ${who}'s connections`).connections;

async function connect(who: string, provider = CAL, kind: 'calendar' | 'video' = 'calendar'): Promise<Connection & { handle: string }> {
  const { code, state } = await approve(who, provider, kind);
  const made = ok<Connection>(await rest(h, who).call('calendars.connections.connect', { provider, kind, code, state }), `${who} connecting ${provider}`);
  const handle = handleOf((await row(made.id)).account);
  if (handle === null) throw new Error(`${who}'s ${provider} connection keeps no handle of a relay's: ${(await row(made.id)).account}`);
  return { ...made, handle };
}

async function none(who: string): Promise<void> {
  well();
  for (const held of await mine(who)) ok(await rest(h, who).call('calendars.connections.disconnect', { id: held.id }), `disconnecting ${who}'s ${held.provider}`);
}

async function fresh(who: string, provider = CAL, kind: 'calendar' | 'video' = 'calendar'): Promise<Connection & { handle: string }> {
  await none(who);
  return connect(who, provider, kind);
}

async function calendarOf(who: string, video = false): Promise<CalendarOut> {
  const key = `${who}:${video}`;
  const known = calendars.get(key);
  if (known) return known;
  const made = await calendar(h, { timeZone: 'UTC', hours: allDay('UTC'), assignment: { mode: 'one', userIds: [userId(h, who)], bookerPicks: false }, ...(video ? { locations: [{ kind: 'video' }] } : {}) });
  calendars.set(key, made);
  return made;
}

async function booked(who: string, video = false, time = '10:00'): Promise<{ id: string; day: string }> {
  const day = freshDay(1);
  const made = await book(rest(h, ADMIN), { calendarId: (await calendarOf(who, video)).id, contactId: await contact(h), start: instant(day, time, 'UTC') }, `booking with ${who}`);
  return { id: made.id, day };
}

async function outsideOf(id: string): Promise<{ eventId: string | null; synced: boolean; claimed: boolean; videoUrl: string | null }> {
  const { rows } = await h.pools.admin.query<{ outside_event_id: string | null; synced: boolean; claimed: boolean; location: { videoUrl?: string | null } }>(
    'SELECT outside_event_id, synced_at IS NOT NULL AS synced, sync_claimed_until IS NOT NULL AS claimed, location FROM bookings WHERE id = $1',
    [id],
  );
  const found = rows[0];
  if (!found) throw new Error(`no booking ${id}`);
  return { eventId: found.outside_event_id, synced: found.synced, claimed: found.claimed, videoUrl: found.location.videoUrl ?? null };
}
const synced = (id: string, what: string) => until(async () => ((await outsideOf(id)).synced && !(await outsideOf(id)).claimed ? outsideOf(id) : null), `${what}: the sync`);

async function keptAtRelay(handle: string): Promise<string> {
  const kept = await h.fakes.relay.broker.token?.(INSTALL, handle);
  if (typeof kept !== 'string' || kept === '') throw new Error(`the relay keeps nothing for ${handle}`);
  return kept;
}
const ended = async (handle: string) => (await relaySignIn(h.fakes.relay.connector).status({ handle })).state === 'ended';

async function eventsOf(type: string, id: string): Promise<Record<string, unknown>[]> {
  const { rows } = await h.pools.admin.query<{ data: Record<string, unknown> }>("SELECT data FROM outbox_events WHERE kind = 'business' AND event_type = $1 AND data::text LIKE '%' || $2 || '%' ORDER BY seq", [type, id]);
  return rows.map((r) => r.data);
}

const notice = (provider: string, account: string, revoked = false) => h.fakes.relay.send(OUTSIDE_NOTICE, JSON.stringify({ provider, account, eventId: null, revoked }));

async function attention(): Promise<Item[]> {
  const lists = [
    ok<{ items: Item[] }>(await rest(h, ADMIN).call('needs-attention.list', {}), "Acme's Admin reading Needs attention").items,
    ok<{ items: Item[] }>(await rest(h, 'Owner of Harbor', null).call('needs-attention.list', { wholeAccount: true }), "Harbor's Owner reading Needs attention").items,
  ];
  return [...new Map(lists.flat().map((item) => [item.id, item])).values()];
}

describe('the token never reaches the install', () => {
  it("a calendar and a video account connect through the relay, a booking is pushed and gets its meeting, and an event made outside is read; what the relay keeps for them is in no answer, event, row, sealed secret or output of the install, each connection keeps its handle marked as a relay's, and every call to the provider is one the relay ran", async () => {
    await none(SAM);
    const answers: string[] = [];
    const eventsFrom = events.length;
    const at = mark();
    const before = directions().length;
    const writes = h.fakes.calendar.writes.length;
    const asked = async (who: string, tool: string, input: unknown): Promise<Outcome> => {
      const outcome = await rest(h, who).call(tool, input);
      answers.push(JSON.stringify(outcome));
      return outcome;
    };
    const sam = userId(h, SAM);
    const { out, written } = await listening(async () => {
      const made: Connection[] = [];
      for (const [provider, kind] of [[CAL, 'calendar'], [VID, 'video']] as const) {
        const screen = ok<{ url: string; state: string }>(await asked(SAM, 'calendars.connections.approval', { provider, kind }), `opening ${provider}'s approval screen`);
        made.push(ok<Connection>(await asked(SAM, 'calendars.connections.connect', { provider, kind, code: new URL(screen.url).searchParams.get('code') ?? '', state: screen.state }), `connecting ${provider}`));
      }
      const booking = await booked(SAM, true);
      await until(async () => ((await outsideOf(booking.id)).videoUrl !== null && (await outsideOf(booking.id)).eventId !== null ? true : null), 'the booking pushed, with its link');
      await synced(booking.id, 'the new booking');
      const start = instant(freshDay(2), '09:00', 'UTC');
      await h.fakes.calendar.addEvent(sam, { title: 'Dentist', start, end: new Date(Date.parse(start) + 1_800_000).toISOString(), busy: true });
      await until(async () => ((await row(made[0]?.id ?? '')).lastSyncedAt !== null ? true : null), "the calendar read again on the relay's notice");
      await asked(SAM, 'calendars.connections.list', {});
      await asked(ADMIN, 'calendars.bookings.get', { id: booking.id });
      return { made, booking };
    });
    const [cal, vid] = out.made;
    const made = directions().slice(before);
    expect(made.map((d) => [d.network, d.installId, d.subAccountId])).toEqual([
      [`calendar.${CAL}`, INSTALL, h.world.subAccount('Acme').id],
      [`calendar.${VID}`, INSTALL, h.world.subAccount('Acme').id],
    ]);
    const tokens = [await keptAtRelay(made[0]?.handle ?? ''), await keptAtRelay(made[1]?.handle ?? '')];
    expect(tokens.map((t) => t.slice(0, 4))).toEqual(['cal_', 'vid_']);
    expect([(await row(cal?.id ?? '')).account, (await row(vid?.id ?? '')).account]).toEqual([storedAs(made[0]?.handle ?? ''), storedAs(made[1]?.handle ?? '')]);
    expect(await whereHeld(h, tokens, { answers, events: events.slice(eventsFrom), written })).toEqual([]);
    expect(answers.filter((answer) => made.some((d) => answer.includes(d.handle)))).toEqual([]);
    expect(events.slice(eventsFrom).filter((e) => e.includes(OUTSIDE_NOTICE) && e.includes(made[0]?.handle ?? '')).length).toBeGreaterThanOrEqual(1);
    const calls = h.fakes.relay.calls.slice(at).filter((c) => c.seam?.startsWith('calendars.outside.'));
    expect(calls.every((c) => c.ran && c.status === 200), JSON.stringify(calls)).toBe(true);
    expect(relayed(at).filter((c) => c.startsWith('relay.sign-in.'))).toEqual(['relay.sign-in.start:200', 'relay.sign-in.finish:200', 'relay.sign-in.start:200', 'relay.sign-in.finish:200']);
    expect(calls.filter((c) => c.method === 'push')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'meeting')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'busy').length).toBeGreaterThanOrEqual(1);
    expect(h.fakes.calendar.writes.slice(writes).filter((w) => w.ourId === out.booking.id)).toHaveLength(1);
    expect(h.fakes.video.meetings.filter((m) => m.bookingId === out.booking.id)).toHaveLength(1);
    expect((await mine(SAM)).map((c) => [c.provider, c.status]).sort()).toEqual([[CAL, 'connected'], [VID, 'connected']]);
  }, 600_000);

  it("a booking moved takes its meeting with it and is written again, and one cancelled is taken out of the calendar and its meeting ended: each by a call to the relay with the connection's handle", async () => {
    await fresh(SAM);
    await connect(SAM, VID, 'video');
    const at = mark();
    const booking = await booked(SAM, true);
    await until(async () => ((await outsideOf(booking.id)).videoUrl !== null && (await outsideOf(booking.id)).eventId !== null ? true : null), 'the booking pushed, with its link');
    const first = await synced(booking.id, 'the new booking');
    const meeting = h.fakes.video.meetings.find((m) => m.url === first.videoUrl);
    expect(meeting?.bookingId).toBe(booking.id);
    const movedTo = instant(booking.day, '14:00', 'UTC');
    ok<Booking>(await rest(h, ADMIN).call('calendars.bookings.reschedule', { id: booking.id, start: movedTo }), 'moving the booking');
    await until(() => (relayed(at).includes(`calendars.outside.${VID}.moveMeeting:200`) ? true : null), 'the meeting moved through the relay');
    const moved = await synced(booking.id, 'the move');
    expect(moved.videoUrl).toBe(first.videoUrl);
    expect(Date.parse(meeting?.start ?? '')).toBe(Date.parse(movedTo));
    ok<Booking>(await rest(h, ADMIN).call('calendars.bookings.cancel', { id: booking.id }), 'cancelling the booking');
    await until(() => (relayed(at).includes(`calendars.outside.${VID}.endMeeting:200`) ? true : null), 'the meeting ended through the relay');
    const cancelled = await synced(booking.id, 'the cancel');
    expect([cancelled.videoUrl, meeting?.ended]).toEqual([null, true]);
    const calls = relayed(at).filter((c) => c.startsWith('calendars.outside.'));
    expect(calls.filter((c) => c === `${SEAM}.push:200`).length).toBeGreaterThanOrEqual(2);
    expect(calls.filter((c) => c === `${SEAM}.remove:200`).length).toBeGreaterThanOrEqual(1);
    expect([...new Set(calls.filter((c) => c.startsWith(`calendars.outside.${VID}.`)))].sort()).toEqual([`calendars.outside.${VID}.endMeeting:200`, `calendars.outside.${VID}.meeting:200`, `calendars.outside.${VID}.moveMeeting:200`]);
    expect(h.fakes.relay.calls.slice(at).filter((c) => c.seam?.startsWith('calendars.outside.')).every((c) => c.ran)).toBe(true);
    expect(h.fakes.video.meetings.filter((m) => m.bookingId === booking.id)).toHaveLength(1);
  }, 600_000);
});

describe('the direction, and who gives it', () => {
  it("a connect whose person did not agree at the relay is refused and keeps nothing; one that did records the direction in the connect's own entry: who connected it, the wording's version, and when the person agreed", async () => {
    await none(KIM);
    const before = { directions: directions().length, connections: (await mine(KIM)).length };
    const at = mark();
    const { code, state } = await approve(KIM, CAL, 'calendar');
    h.fakes.relay.refuseDirection();
    let refused: Outcome;
    try {
      refused = await rest(h, KIM).call('calendars.connections.connect', { provider: CAL, kind: 'calendar', code, state });
    } finally {
      h.fakes.relay.refuseDirection(false);
    }
    expect(codeOf(refused), said(refused)).toBe('invalid_input');
    expect(relayed(at)).toEqual(['relay.sign-in.start:200', 'page.open:302']);
    expect({ directions: directions().length, connections: (await mine(KIM)).length }).toEqual(before);
    const from = h.clock.now();
    const made = await connect(KIM);
    const direction = directions().at(-1);
    expect(direction?.handle).toBe(made.handle);
    expect(Date.parse(direction?.givenAt ?? '')).toBeGreaterThanOrEqual(from);
    expect(Date.parse(direction?.givenAt ?? '')).toBeLessThanOrEqual(h.clock.now());
    const kim = userId(h, KIM);
    expect(await eventsOf('calendars.connection.direction.recorded', made.id)).toEqual([{ connectionId: made.id, provider: CAL, version: direction?.version, givenAt: direction?.givenAt, by: kim }]);
    const { rows } = await h.pools.admin.query<{ action: string; principal_kind: string; principal_id: string }>(
      `SELECT l.action, l.principal_kind, l.principal_id FROM outbox_events e JOIN activity_log l ON l.account_id = e.account_id AND l.id = e.activity_id
        WHERE e.kind = 'business' AND e.event_type = 'calendars.connection.direction.recorded' AND e.data::text LIKE '%' || $1 || '%'`,
      [made.id],
    );
    expect(rows).toEqual([{ action: 'calendars.connections.connect', principal_kind: 'user', principal_id: kim }]);
  }, 300_000);

  it("only the User themselves connects, changes or disconnects their account: another User of the same Sub-account is refused each, a User of another Sub-account does not reach it, an assistant waits for a person, and the relay is asked nothing", async () => {
    const kim = await fresh(KIM);
    const at = mark();
    const before = directions().length;
    const own = await approve(ADMIN, CAL, 'calendar');
    const forKim = await rest(h, ADMIN).call('calendars.connections.connect', { provider: CAL, kind: 'calendar', ...own, userId: userId(h, KIM) });
    expect(codeOf(forKim), said(forKim)).toBe('forbidden');
    const disconnect = await rest(h, ADMIN).call('calendars.connections.disconnect', { id: kim.id });
    expect(codeOf(disconnect), said(disconnect)).toBe('forbidden');
    const update = await rest(h, ADMIN).call('calendars.connections.update', { id: kim.id, calendars: [] });
    expect(codeOf(update), said(update)).toBe('forbidden');
    expect((await mine(ADMIN)).filter((c) => c.id === kim.id)).toEqual([]);
    const birch = await rest(h, 'Birch Admin', 'Birch').call('calendars.connections.disconnect', { id: kim.id });
    expect(birch.ok, said(birch)).toBe(false);
    const hers = await approve(KIM, CAL, 'calendar');
    const asks = await h.assistant(KIM, { subAccount: 'Acme' }).driver('mcp').call('calendars.connections.connect', { provider: CAL, kind: 'calendar', ...hers });
    expect(codeOf(asks), said(asks)).toBe('approval_required');
    expect(relayed(at)).toEqual([]);
    expect(directions().length).toBe(before);
    expect([(await row(kim.id)).status, await ended(kim.handle)]).toEqual(['connected', false]);
  }, 300_000);

  it("a code counts only with the state made for that Sub-account, provider and User, unexpired: another User's, another Sub-account's, another provider's, a changed one and one an hour old are each refused in the same words, the relay asked only to spend the code; and a code works once", async () => {
    await none(KIM);
    const hers = await approve(KIM, CAL, 'calendar');
    const admins = await approve(ADMIN, CAL, 'calendar');
    const birch = await approve('Birch Admin', CAL, 'calendar', 'Birch');
    const video = await approve(KIM, VID, 'video');
    const at = mark();
    const before = directions().length;
    const tries: [string, string, { code: string; state: string }][] = [
      ["another User's state", KIM, { code: hers.code, state: admins.state }],
      ["another Sub-account's state", KIM, { code: hers.code, state: birch.state }],
      ["another provider's state", KIM, { code: hers.code, state: video.state }],
      ['a state changed after it was made', KIM, { code: hers.code, state: `${hers.state.slice(0, -3)}${hers.state.endsWith('AAA') ? 'BBB' : 'AAA'}` }],
      ["her code and state in another User's hands", ADMIN, hers],
    ];
    const heard: string[] = [];
    for (const [what, who, given] of tries) {
      const outcome = await rest(h, who).call('calendars.connections.connect', { provider: CAL, kind: 'calendar', ...given });
      expect(codeOf(outcome), `${what}: ${said(outcome)}`).toBe('invalid_input');
      heard.push(said(outcome));
    }
    await h.clock.advance(61 * 60_000);
    const late = await rest(h, KIM).call('calendars.connections.connect', { provider: CAL, kind: 'calendar', ...hers });
    expect(codeOf(late), said(late)).toBe('invalid_input');
    heard.push(said(late));
    expect([...new Set(heard)]).toHaveLength(1);
    expect(heard[0]).toMatch(/state/);
    expect(relayed(at)).toEqual(heard.map(() => 'relay.sign-in.finish:200'));
    expect([directions().length, (await mine(KIM)).length, (await mine(ADMIN)).filter((c) => c.provider === CAL).length]).toEqual([before, 0, 0]);
    const again = await approve(KIM, CAL, 'calendar');
    expect(codeOf(await rest(h, KIM).call('calendars.connections.connect', { provider: CAL, kind: 'calendar', ...again }))).toBe('ok');
    const replay = await rest(h, KIM).call('calendars.connections.connect', { provider: CAL, kind: 'calendar', ...again });
    expect(codeOf(replay), said(replay)).toBe('invalid_input');
    expect([directions().length, (await mine(KIM)).length]).toEqual([before + 1, 1]);
  }, 300_000);

  it("a code and state Harbor's Admin was given in Acme are refused from the same Admin in Birch, before they are used and after, the relay asked only to spend the code; in Acme they connect once", async () => {
    await none(STAFF);
    const theirs = await approve(STAFF, CAL, 'calendar');
    const at = mark();
    const before = directions().length;
    const inBirch = () => rest(h, STAFF, 'Birch').call('calendars.connections.connect', { provider: CAL, kind: 'calendar', ...theirs });
    const first = await inBirch();
    expect(codeOf(first), said(first)).toBe('invalid_input');
    expect(said(first)).toContain(STATE_REFUSED);
    expect(relayed(at)).toEqual(['relay.sign-in.finish:200']);
    try {
      ok(await rest(h, STAFF).call('calendars.connections.connect', { provider: CAL, kind: 'calendar', ...theirs }), "Harbor's Admin connecting in Acme");
      const after = mark();
      const second = await inBirch();
      expect(codeOf(second), said(second)).toBe('invalid_input');
      expect(said(second)).toContain(STATE_REFUSED);
      expect(relayed(after)).toEqual(['relay.sign-in.finish:200']);
      const birch = ok<{ connections: Connection[] }>(await rest(h, STAFF, 'Birch').call('calendars.connections.list', {}), "listing the Admin's connections in Birch").connections;
      expect([birch.filter((c) => c.provider === CAL).length, (await mine(STAFF)).filter((c) => c.provider === CAL).length, directions().length]).toEqual([0, 1, before + 1]);
    } finally {
      await none(STAFF);
    }
  }, 300_000);

  it("regression: a calendar's relay code and state offered by another User, or by the same User in another Sub-account, are refused and the code spent: its connection ends at the relay, and the User who began the sign-in connects nothing with it after", async () => {
    await none(STAFF);
    await none(KIM);
    const before = directions().length;
    const approval = ok<{ url: string; state: string }>(await rest(h, STAFF).call('calendars.connections.approval', { provider: CAL, kind: 'calendar' }), "Harbor's Admin opening the approval screen");
    const theirs = { code: await relayCode(h.fakes, CAL, approval, { subAccountId: h.world.subAccount('Acme').id, user: userId(h, STAFF) }), state: approval.state };
    const handle = directions().at(-1)?.handle ?? '';
    expect(directions().length).toBe(before + 1);
    try {
      const kim = await rest(h, KIM).call('calendars.connections.connect', { provider: CAL, kind: 'calendar', ...theirs });
      expect(codeOf(kim), said(kim)).toBe('invalid_input');
      expect(await ended(handle)).toBe(true);
      const birch = await rest(h, STAFF, 'Birch').call('calendars.connections.connect', { provider: CAL, kind: 'calendar', ...theirs });
      expect(codeOf(birch), said(birch)).toBe('invalid_input');
      const own = await rest(h, STAFF).call('calendars.connections.connect', { provider: CAL, kind: 'calendar', ...theirs });
      expect(codeOf(own), said(own)).not.toBe('ok');
      expect([(await mine(STAFF)).filter((c) => c.provider === CAL).length, (await mine(KIM)).length, directions().length]).toEqual([0, 0, before + 1]);
    } finally {
      await none(STAFF);
    }
  }, 300_000);
});

describe("a provider's notice, passed on by the relay", () => {
  it("a notice naming a connection's handle reads that account again and no other; one naming a handle that is nobody's here, the provider's own account id, a handle already marked, or another provider's connection reads nothing and breaks nothing, revoked or not; and a revoked one breaks its own connection alone", async () => {
    const sam = await fresh(SAM);
    const samVideo = await connect(SAM, VID, 'video');
    const kim = await fresh(KIM);
    const rows = async () => Promise.all([sam.id, samVideo.id, kim.id].map(async (id) => [(await row(id)).status, (await row(id)).version]));
    const before = await rows();
    let at = mark();
    expect((await notice(CAL, sam.handle)).status).toBe(200);
    expect(relayed(at)).toEqual([`${SEAM}.busy:200`]);
    const after = await rows();
    expect(after[0]?.[1]).toBeGreaterThan(Number(before[0]?.[1]));
    expect(after.slice(1)).toEqual(before.slice(1));
    expect((await row(sam.id)).lastSyncedAt).not.toBeNull();
    at = mark();
    const nobodys: [string, string][] = [
      [CAL, 'rh_a-handle-of-another-install'],
      [CAL, await keptAtRelay(sam.handle)],
      [CAL, storedAs(sam.handle)],
      [VID, sam.handle],
      [CAL, samVideo.handle],
      ['google', sam.handle],
      [CAL, ''],
    ];
    for (const [provider, account] of nobodys) {
      for (const revoked of [false, true]) expect((await notice(provider, account, revoked)).status, `${provider} ${account}`).toBeLessThan(500);
    }
    expect(relayed(at)).toEqual([]);
    expect(await rows()).toEqual(after);
    expect((await notice(CAL, kim.handle, true)).status).toBe(200);
    expect([(await row(sam.id)).status, (await row(samVideo.id)).status, (await row(kim.id)).status]).toEqual(['connected', 'connected', 'broken']);
    expect(relayed(at)).toEqual([]);
  }, 300_000);

  it("a notice is taken only signed with this install's relay key: unsigned, signed with another install's key, with this key's id and another secret, changed after signing, or signed more than five minutes ago it is refused 401 and writes nothing; signed, the same notice is taken", async () => {
    const kim = await fresh(KIM);
    const key = h.fakes.relay.key;
    const body = JSON.stringify({ to: OUTSIDE_NOTICE, body: JSON.stringify({ provider: CAL, account: kim.handle, eventId: null, revoked: true }) });
    const other = JSON.stringify({ to: OUTSIDE_NOTICE, body: JSON.stringify({ provider: CAL, account: 'rh_another', eventId: null, revoked: true }) });
    const post = (headers: Record<string, string>) => h.api.fetch(new Request(`https://install.harness.example${RELAY_EVENT_PATH}`, { method: 'POST', headers, body }));
    const now = h.clock.now();
    let n = 0;
    const id = () => `forged-${Date.now()}-${++n}`;
    const forged: [string, Record<string, string>][] = [
      ['unsigned', { 'content-type': 'application/json' }],
      ['unsigned, naming the key', { 'content-type': 'application/json', 'relay-key': key.id, 'webhook-id': id(), 'webhook-timestamp': String(Math.floor(now / 1000)) }],
      ["signed with another install's key", signRelay({ id: 'rk_of_another_install', secret: 'secret-of-another-install' }, id(), now, body)],
      ["this key's id, another secret", signRelay({ id: key.id, secret: 'not-the-secret' }, id(), now, body)],
      ['changed after signing', signRelay(key, id(), now, other)],
      ['signed six minutes ago', signRelay(key, id(), now - 6 * 60_000, body)],
    ];
    const at = mark();
    const before = await row(kim.id);
    for (const [what, headers] of forged) expect((await post(headers)).status, what).toBe(401);
    expect(await row(kim.id)).toEqual(before);
    expect(relayed(at)).toEqual([]);
    expect((await post(signRelay(key, id(), now, body))).status).toBe(200);
    expect((await row(kim.id)).status).toBe('broken');
  }, 300_000);
});

describe('the relay misbehaving', () => {
  async function pushedWhile(misbehave: () => void, tried: string): Promise<{ connection: string; synced: boolean; copies: number }> {
    const kim = await fresh(KIM);
    const writes = h.fakes.calendar.writes.length;
    const at = mark();
    misbehave();
    let booking: { id: string };
    try {
      booking = await booked(KIM);
      await until(() => (relayed(at).includes(tried) ? true : null), `the push tried (${tried})`);
      await pause(1_500);
    } finally {
      well();
    }
    return { connection: (await row(kim.id)).status, synced: (await outsideOf(booking.id)).synced, copies: h.fakes.calendar.writes.slice(writes).filter((w) => w.ourId === booking.id).length };
  }

  it('regression: a push the relay refuses for no balance leaves the connection connected and the booking not synced, to be pushed once the relay takes it', async () => {
    const now = await pushedWhile(() => h.fakes.relay.refuseNext(402, BALANCE, 100_000, 'balance'), `${SEAM}.push:402`);
    expect(now).toEqual({ connection: 'connected', synced: false, copies: 0 });
  }, 300_000);

  it("regression: a push whose answer was lost leaves the connection connected and the booking not synced, tried again as after a provider's timeout", async () => {
    const now = await pushedWhile(() => h.fakes.relay.loseNext(1), `${SEAM}.push:none`);
    expect(now).toEqual({ connection: 'connected', synced: false, copies: 1 });
  }, 300_000);

  it('regression: a busy read the relay refuses for no balance leaves the connection connected, to be read again later', async () => {
    const kim = await fresh(KIM);
    h.fakes.relay.refuseNext(402, BALANCE, 1, 'balance');
    try {
      await notice(CAL, kim.handle);
    } finally {
      well();
    }
    expect((await row(kim.id)).status).toBe('connected');
  }, 300_000);

  it('regression: a busy read the relay does not answer leaves the connection connected, to be read again later', async () => {
    const kim = await fresh(KIM);
    h.fakes.relay.down();
    try {
      await notice(CAL, kim.handle);
    } finally {
      well();
    }
    expect((await row(kim.id)).status).toBe('connected');
  }, 300_000);

  it("regression: a connect the relay refused for the install's level said the provider did not accept the code: it says the relay refused, with its reason", async () => {
    await none(KIM);
    const { code, state } = await approve(KIM, CAL, 'calendar');
    h.fakes.relay.refuseNext(403, LEVEL, 1, 'level');
    let refused: Outcome;
    try {
      refused = await rest(h, KIM).call('calendars.connections.connect', { provider: CAL, kind: 'calendar', code, state });
    } finally {
      well();
    }
    expect(refused.ok).toBe(false);
    expect({ relay: said(refused).includes('The relay refused this sign-in'), reason: said(refused).includes('needs an Approved install'), provider: said(refused).includes('did not accept') }).toEqual({ relay: true, reason: true, provider: false });
  }, 300_000);
});

describe('signing in again through the relay', () => {
  async function signedInAgain(): Promise<{ first: Connection & { handle: string }; listed: [string, string][] }> {
    const first = await fresh(KIM);
    expect((await notice(CAL, first.handle, true)).status).toBe(200);
    expect((await row(first.id)).status).toBe('broken');
    await connect(KIM);
    return { first, listed: (await mine(KIM)).map((c) => [c.id, c.status]) };
  }

  it('regression: signing in again through the relay to a calendar whose connection broke made a second connection and left the broken one: it reconnects it, with its choices kept', async () => {
    const before = await fresh(KIM);
    const chose = ok<Connection>(await rest(h, KIM).call('calendars.connections.update', { id: before.id, calendars: before.calendars.map((c) => ({ id: c.id, blocks: false, receivesBookings: c.receivesBookings })) }), 'Kim choosing that her calendar blocks nothing');
    expect((await notice(CAL, before.handle, true)).status).toBe(200);
    await connect(KIM);
    const listed = await mine(KIM);
    expect(listed.map((c) => [c.id, c.status, c.calendars.map((k) => k.blocks)])).toEqual([[before.id, 'connected', chose.calendars.map(() => false)]]);
  }, 300_000);

  it('regression: signing in again through the relay left the earlier handle live at the relay: it is given up there, and the connection keeps the new one', async () => {
    const { first } = await signedInAgain();
    const now = handleOf((await row(first.id)).account);
    expect({ earlier: await ended(first.handle), kept: now !== null && now !== first.handle, live: now === null ? false : !(await ended(now)) }).toEqual({ earlier: true, kept: true, live: true });
  }, 300_000);

  it("regression: signing in to another account that shares a team calendar with a broken connection makes a connection of its own, and the first stays broken with its sign-in kept", async () => {
    await none(KIM);
    const kim = userId(h, KIM);
    const tag = randomUUID().slice(0, 8);
    await h.fakes.calendar.revoke(kim);
    h.fakes.calendar.signIn(kim, [{ id: `kim-work-${tag}`, name: 'Work' }, { id: `team-${tag}`, name: 'Team' }]);
    const first = await connect(KIM);
    expect((await notice(CAL, first.handle, true)).status).toBe(200);
    await h.fakes.calendar.revoke(kim);
    h.fakes.calendar.signIn(kim, [{ id: `kim-home-${tag}`, name: 'Home' }, { id: `team-${tag}`, name: 'Team' }]);
    const second = await connect(KIM);
    const listed = (await mine(KIM)).map((c) => [c.id === first.id ? 'first' : c.id === second.id ? 'second' : c.id, c.status]);
    expect({ separate: second.id !== first.id, listed: listed.sort(), firstGivenUp: await ended(first.handle) }).toEqual({ separate: true, listed: [['first', 'broken'], ['second', 'connected']], firstGivenUp: false });
  }, 300_000);

  it('regression: signing in again to the same account with one calendar added and another removed reconnects the broken connection', async () => {
    await none(KIM);
    const kim = userId(h, KIM);
    const tag = randomUUID().slice(0, 8);
    await h.fakes.calendar.revoke(kim);
    h.fakes.calendar.signIn(kim, [{ id: `kim-${tag}`, name: 'Kim' }, { id: `gym-${tag}`, name: 'Gym' }]);
    const first = await connect(KIM);
    expect((await notice(CAL, first.handle, true)).status).toBe(200);
    await h.fakes.calendar.revoke(kim);
    h.fakes.calendar.signIn(kim, [{ id: `kim-${tag}`, name: 'Kim' }, { id: `book-club-${tag}`, name: 'Book club' }]);
    const second = await connect(KIM);
    const listed = (await mine(KIM)).map((c) => [c.id === first.id ? 'first' : c.id, c.status]);
    expect({ same: second.id === first.id, listed }).toEqual({ same: true, listed: [['first', 'connected']] });
  }, 300_000);
  it('regression: signing in again to the same account after another of its calendars became the primary reconnects the broken connection', async () => {
    await none(KIM);
    const kim = userId(h, KIM);
    const tag = randomUUID().slice(0, 8);
    await h.fakes.calendar.revoke(kim);
    h.fakes.calendar.signIn(kim, [{ id: `kim-${tag}`, name: 'Kim' }, { id: `gym-${tag}`, name: 'Gym' }]);
    const first = await connect(KIM);
    expect((await notice(CAL, first.handle, true)).status).toBe(200);
    await h.fakes.calendar.revoke(kim);
    h.fakes.calendar.signIn(kim, [{ id: `gym-${tag}`, name: 'Gym' }, { id: `kim-${tag}`, name: 'Kim' }]);
    const second = await connect(KIM);
    const listed = (await mine(KIM)).map((c) => [c.id === first.id ? 'first' : c.id, c.status]);
    expect({ same: second.id === first.id, listed }).toEqual({ same: true, listed: [['first', 'connected']] });
  }, 300_000);

});

describe('disconnecting a calendar signed in through the relay', () => {
  const asks = (at: number) => relayed(at).filter((c) => c.startsWith('relay.sign-in.disconnect:'));
  const kept = async (known: Set<string>) => (await attention()).filter((item) => !known.has(item.id) && item.kind === 'relay-sign-in-kept');

  it('the relay is told as the last connection using a handle is disconnected: its connection ends there, and nothing more is pushed or read through it', async () => {
    const kim = await fresh(KIM);
    const at = mark();
    const gone = ok<Connection>(await rest(h, KIM).call('calendars.connections.disconnect', { id: kim.id }), 'Kim disconnecting her calendar');
    expect(gone.status).toBe('disconnected');
    expect(relayed(at)).toEqual(['relay.sign-in.disconnect:200']);
    expect(await ended(kim.handle)).toBe(true);
    const booking = await booked(KIM);
    await synced(booking.id, 'the booking after the disconnect');
    await notice(CAL, kim.handle);
    expect(relayed(at).filter((c) => c.startsWith('calendars.outside.'))).toEqual([]);
    expect(await mine(KIM)).toEqual([]);
    expect(codeOf(await rest(h, KIM).call('calendars.connections.disconnect', { id: kim.id }))).toBe('ok');
    expect(asks(at)).toHaveLength(1);
  }, 300_000);

  it("a relay that refuses for no balance, or does not answer, never holds the disconnect up: the connection is disconnected at once, the relay is asked again after a minute, five and fifteen, one Needs attention item shows from the third ask that fails, and it goes once the relay has ended the connection", async () => {
    const first = await fresh(KIM);
    const known = new Set((await attention()).map((item) => item.id));
    let at = mark();
    h.fakes.relay.refuseNext(402, BALANCE, 1, 'balance');
    expect(ok<Connection>(await rest(h, KIM).call('calendars.connections.disconnect', { id: first.id }), 'disconnecting while the relay refuses').status).toBe('disconnected');
    expect([asks(at), await ended(first.handle), (await mine(KIM)).length]).toEqual([['relay.sign-in.disconnect:402'], false, 0]);
    await h.clock.advance(61_000);
    expect(asks(at)).toEqual(['relay.sign-in.disconnect:402', 'relay.sign-in.disconnect:200']);
    expect([await ended(first.handle), (await kept(known)).length]).toEqual([true, 0]);
    await h.clock.advance(31 * 60_000);
    expect(asks(at)).toHaveLength(2);

    const second = await connect(KIM);
    at = mark();
    h.fakes.relay.down();
    try {
      expect(ok<Connection>(await rest(h, KIM).call('calendars.connections.disconnect', { id: second.id }), 'disconnecting while the relay does not answer').status).toBe('disconnected');
      expect([asks(at), (await mine(KIM)).length]).toEqual([['relay.sign-in.disconnect:none'], 0]);
      await h.clock.advance(61_000);
      expect([asks(at).length, (await kept(known)).length]).toEqual([2, 0]);
      await h.clock.advance(5 * 60_000 + 1_000);
      expect(asks(at).length).toBe(3);
      const raised = await kept(known);
      expect(raised.map((item) => item.title)).toEqual(['The relay still holds a sign-in you disconnected']);
      await h.clock.advance(15 * 60_000 + 1_000);
      expect([asks(at).length, (await kept(known)).map((item) => item.id)]).toEqual([4, raised.map((item) => item.id)]);
    } finally {
      well();
    }
    expect(await ended(second.handle)).toBe(false);
    await h.clock.advance(30 * 60_000 + 1_000);
    expect(asks(at).at(-1)).toBe('relay.sign-in.disconnect:200');
    expect([asks(at).length, await ended(second.handle), (await kept(known)).length]).toEqual([5, true, 0]);
    await h.clock.advance(31 * 60_000);
    expect(asks(at)).toHaveLength(5);
  }, 600_000);

  it('a refusal that stands (a 403 with no code: the relay holds no such connection) is nothing left to tell: the connection is disconnected and the relay is not asked again', async () => {
    const kim = await fresh(KIM);
    const known = new Set((await attention()).map((item) => item.id));
    const at = mark();
    h.fakes.relay.refuseNext(403, 'This install holds no such connection here.', 1);
    expect(ok<Connection>(await rest(h, KIM).call('calendars.connections.disconnect', { id: kim.id }), 'disconnecting while the relay refuses for good').status).toBe('disconnected');
    await h.clock.advance(61_000);
    await h.clock.advance(6 * 60_000);
    expect(asks(at)).toEqual(['relay.sign-in.disconnect:403']);
    expect((await kept(known)).length).toBe(0);
  }, 300_000);

  it('regression: a disconnected calendar connection went on keeping its handle: it keeps none', async () => {
    const kim = await fresh(KIM);
    ok(await rest(h, KIM).call('calendars.connections.disconnect', { id: kim.id }), 'Kim disconnecting her calendar');
    expect((await row(kim.id)).account).not.toContain(kim.handle);
  }, 300_000);
});

describe("a calendar's calls through the relay", () => {
  it("regression: a calendar's calls through the relay named no Sub-account: the sync's busy read and a booking's push each name the connection's Sub-account", async () => {
    const kim = await fresh(KIM);
    const at = mark();
    const seam = `calendars.outside.${CAL}`;
    const ours = () => h.fakes.relay.calls.slice(at).filter((c) => c.seam === seam);
    expect((await notice(CAL, kim.handle)).status).toBe(200);
    await booked(KIM);
    await until(async () => {
      await h.engine?.settle();
      const methods = new Set(ours().map((c) => c.method));
      return methods.has('busy') && methods.has('push') ? true : null;
    }, "Kim's busy times read and her booking pushed through the relay");
    const acme = h.world.subAccount('Acme').id;
    expect([...new Set(ours().map((c) => `${c.method ?? ''}:${c.subAccountId === acme ? 'Acme' : String(c.subAccountId)}`))].sort()).toEqual(['busy:Acme', 'push:Acme']);
  }, 300_000);
});
