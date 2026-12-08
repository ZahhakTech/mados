// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import type { OutsideProvider } from '@mados/calendars';

export const FAKE_CALENDAR = 'fake-calendar';
export const FAKE_VIDEO = 'fake-video';

export interface OutsideEvent {
  id: string;
  calendarId: string;
  title: string;
  start: string;
  end: string;
  busy: boolean;
  ourId: string | null;
}

export interface OutsideProviderPort {
  kind: 'calendar' | 'video';
  connect(code: string, userId: string): Promise<{ account: string; calendars: { id: string; name: string }[] }>;
  approvalUrl(state: string, redirectUri: string, userId: string): string;
}

export interface CalendarProviderPort extends OutsideProviderPort {
  kind: 'calendar';
  busy(account: string, calendarIds: readonly string[], from: string, to: string): Promise<{ id: string; calendarId: string; start: string; end: string; title: string; copy?: 'moved' }[]>;
  push: NonNullable<OutsideProvider['push']>;
  move(account: string, eventId: string, start: string, end: string): Promise<void>;
  remove: NonNullable<OutsideProvider['remove']>;
  onNotice(listener: (notice: { account: string; userId: string; eventId: string | null; revoked: boolean }) => void | Promise<void>): () => void;
}

export interface VideoProviderPort extends OutsideProviderPort {
  kind: 'video';
  meeting(account: string, booking: { bookingId: string; title: string; start: string; end: string }): Promise<{ id: string; url: string }>;
  moveMeeting(account: string, meeting: { bookingId: string; url: string; title: string; start: string; end: string }): Promise<void>;
  endMeeting(account: string, meeting: { bookingId: string; url: string }): Promise<void>;
}

export interface FakeCalendar {
  signIn(userId: string, calendars?: { id: string; name: string }[]): { code: string };
  readonly events: OutsideEvent[];
  readonly writes: { eventId: string; ourId: string | null; at: string }[];
  addEvent(userId: string, event: Omit<OutsideEvent, 'id' | 'ourId' | 'calendarId'> & { calendarId?: string }, options?: { lose?: boolean }): Promise<OutsideEvent>;
  moveEvent(eventId: string, start: string, end: string, options?: { lose?: boolean }): Promise<void>;
  reconcile(): Promise<void>;
  revoke(userId: string): Promise<void>;
  readonly provider: CalendarProviderPort;
}

export interface FakeVideo {
  signIn(userId: string): { code: string };
  readonly meetings: { id: string; userId: string; url: string; bookingId: string | null; start?: string; end?: string; ended?: boolean }[];
  revoke(userId: string): Promise<void>;
  readonly provider: VideoProviderPort;
}

class ProviderRefused extends Error {
  readonly kind: 'refused' | 'revoked';
  constructor(message: string, kind: 'refused' | 'revoked' = 'refused') {
    super(message);
    this.name = 'ProviderRefused';
    this.kind = kind;
  }
}

interface Account {
  id: string;
  userId: string;
  calendars: { id: string; name: string }[];
  revoked: boolean;
}

const token = () => randomBytes(12).toString('hex');

function accounts(prefix: string) {
  const byUser = new Map<string, Account>();
  const codes = new Map<string, string>();
  return {
    byUser,
    signIn(userId: string, calendars: { id: string; name: string }[]): { code: string } {
      let account = byUser.get(userId);
      if (!account || account.revoked) {
        account = { id: `${prefix}_${token()}`, userId, calendars, revoked: false };
        byUser.set(userId, account);
      }
      const code = `${prefix}code_${token()}`;
      codes.set(code, userId);
      return { code };
    },
    connect(code: string, userId: string): Account {
      const owner = codes.get(code);
      if (owner === undefined) throw new ProviderRefused('The sign-in code is not valid or has expired.');
      if (owner !== userId) throw new ProviderRefused('The sign-in code was given to another person.');
      codes.delete(code);
      const account = byUser.get(userId);
      if (!account || account.revoked) throw new ProviderRefused('The account is no longer connected.');
      return account;
    },
    live(id: string): Account {
      const account = [...byUser.values()].find((a) => a.id === id);
      if (!account) throw new ProviderRefused(`No account ${id}.`);
      if (account.revoked) throw new ProviderRefused('Access to this account was revoked. Sign in again to reconnect it.', 'revoked');
      return account;
    },
  };
}

const approved = (code: string, state: string, redirectUri: string) => `${redirectUri}?${new URLSearchParams({ code, state }).toString()}`;

const overlaps = (a: { start: string; end: string }, from: string, to: string) => Date.parse(a.start) < Date.parse(to) && Date.parse(a.end) > Date.parse(from);

export function createFakeCalendar(): FakeCalendar {
  const known = accounts('cal');
  const events: OutsideEvent[] = [];
  const writes: FakeCalendar['writes'] = [];
  const listeners = new Set<(notice: { account: string; userId: string; eventId: string | null; revoked: boolean }) => void | Promise<void>>();
  const owner = new Map<string, string>();
  const wrote = new Map<string, { start: string; end: string }>();
  const bookingCopy = (account: string, calendarId: string, ourId: string) => {
    const live = known.live(account);
    return events.find((event) => owner.get(event.id) === live.id && event.calendarId === calendarId && event.ourId === ourId);
  };
  const notify = async (account: Account, eventId: string | null) => {
    for (const listener of listeners) await listener({ account: account.id, userId: account.userId, eventId, revoked: account.revoked });
  };

  const provider: CalendarProviderPort = {
    kind: 'calendar',
    approvalUrl: (state, redirectUri, userId) => approved(known.signIn(userId, [{ id: `primary_${token()}`, name: 'Calendar' }]).code, state, redirectUri),
    connect(code, userId) {
      try {
        const account = known.connect(code, userId);
        return Promise.resolve({ account: account.id, calendars: account.calendars });
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    async busy(account, calendarIds, from, to) {
      const live = known.live(account);
      const ids = calendarIds.length > 0 ? calendarIds : live.calendars.map((c) => c.id);
      await Promise.resolve();
      const theirs = events
        .filter((e) => owner.get(e.id) === live.id && ids.includes(e.calendarId) && e.busy && e.ourId === null && overlaps(e, from, to))
        .map((e) => ({ id: e.id, calendarId: e.calendarId, start: e.start, end: e.end, title: e.title }));
      const moved = events
        .filter((e) => owner.get(e.id) === live.id && ids.includes(e.calendarId) && e.ourId !== null && overlaps(e, from, to))
        .filter((e) => {
          const was = wrote.get(e.id);
          return was !== undefined && (Date.parse(was.start) !== Date.parse(e.start) || Date.parse(was.end) !== Date.parse(e.end));
        })
        .map((e) => ({ id: e.id, calendarId: e.calendarId, start: e.start, end: e.end, title: e.title, copy: 'moved' as const }));
      return [...theirs, ...moved];
    },
    async push(account, calendarId, event) {
      let copy = bookingCopy(account, calendarId, event.ourId);
      if (copy) {
        Object.assign(copy, event);
      } else {
        copy = { id: `evt_${token()}`, calendarId, busy: true, ...event };
        events.push(copy);
        owner.set(copy.id, account);
      }
      writes.push({ eventId: copy.id, ourId: event.ourId, at: new Date().toISOString() });
      wrote.set(copy.id, { start: event.start, end: event.end });
      await Promise.resolve();
      return { eventId: copy.id };
    },
    async move(account, eventId, start, end) {
      known.live(account);
      const found = events.find((e) => e.id === eventId);
      if (!found) throw new ProviderRefused(`No event ${eventId}.`);
      found.start = start;
      found.end = end;
      if (found.ourId !== null) wrote.set(eventId, { start, end });
      writes.push({ eventId, ourId: found.ourId, at: new Date().toISOString() });
      await Promise.resolve();
    },
    async remove(account, calendarId, ourId) {
      const copy = bookingCopy(account, calendarId, ourId);
      if (copy) {
        writes.push({ eventId: copy.id, ourId, at: new Date().toISOString() });
        events.splice(events.indexOf(copy), 1);
        owner.delete(copy.id);
      }
      await Promise.resolve();
    },
    onNotice(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  return {
    events,
    writes,
    provider,
    signIn: (userId, calendars) => known.signIn(userId, calendars ?? [{ id: `primary_${token()}`, name: 'Calendar' }]),
    async addEvent(userId, input, options = {}) {
      const account = known.byUser.get(userId);
      if (!account) throw new Error(`the fake calendar has no account for ${userId}: sign in first`);
      const calendarId = input.calendarId ?? account.calendars[0]?.id ?? 'primary';
      const made: OutsideEvent = { id: `evt_${token()}`, calendarId, title: input.title, start: input.start, end: input.end, busy: input.busy, ourId: null };
      events.push(made);
      owner.set(made.id, account.id);
      if (!options.lose) await notify(account, made.id);
      return made;
    },
    async moveEvent(eventId, start, end, options = {}) {
      const found = events.find((e) => e.id === eventId);
      if (!found) throw new Error(`the fake calendar has no event ${eventId}`);
      found.start = start;
      found.end = end;
      const account = [...known.byUser.values()].find((a) => a.id === owner.get(eventId));
      if (account && !options.lose) await notify(account, eventId);
    },
    async reconcile() {
      for (const account of known.byUser.values()) await notify(account, null);
    },
    async revoke(userId) {
      const account = known.byUser.get(userId);
      if (!account) return;
      account.revoked = true;
      await notify(account, null);
    },
  };
}

export function createFakeVideo(): FakeVideo {
  const known = accounts('vid');
  const meetings: FakeVideo['meetings'] = [];
  const provider: VideoProviderPort = {
    kind: 'video',
    approvalUrl: (state, redirectUri, userId) => approved(known.signIn(userId, []).code, state, redirectUri),
    connect(code, userId) {
      try {
        const account = known.connect(code, userId);
        return Promise.resolve({ account: account.id, calendars: [] });
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    meeting(account, booking) {
      try {
        const live = known.live(account);
        const id = `mtg_${token()}`;
        const url = `https://video.example.net/j/${id}`;
        meetings.push({ id, userId: live.userId, url, bookingId: booking.bookingId, start: booking.start, end: booking.end, ended: false });
        return Promise.resolve({ id, url });
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    moveMeeting(account, moved) {
      try {
        const live = known.live(account);
        const meeting = meetings.find((m) => m.url === moved.url && m.userId === live.userId && m.ended !== true);
        if (meeting) Object.assign(meeting, { start: moved.start, end: moved.end });
        return Promise.resolve();
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    endMeeting(account, ended) {
      try {
        const live = known.live(account);
        const meeting = meetings.find((m) => m.url === ended.url && m.userId === live.userId);
        if (meeting) meeting.ended = true;
        return Promise.resolve();
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
  return {
    meetings,
    provider,
    signIn: (userId) => known.signIn(userId, []),
    revoke(userId) {
      const account = known.byUser.get(userId);
      if (account) account.revoked = true;
      return Promise.resolve();
    },
  };
}
