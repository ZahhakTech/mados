// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { apart, secrets, type TenantDatabase } from '@mados/db';
import type { Granted } from './types.ts';
import type { Network } from '@mados/code-runtime';
import { obj, pause, str, Trouble, Unreached } from '@mados/networks';
import type { TenantContext } from '@mados/shared';
import type pg from 'pg';
import { googleCalendar, googleMeet, type GoogleApp } from './google.ts';
import { ICLOUD_SIGN_IN_PATH, icloudCalendar, icloudPage, type ICloudLogin } from './icloud.ts';
import { list } from './http.ts';
import { outlookCalendar, teamsMeetings, type MicrosoftApp } from './microsoft.ts';
import { isUnauthorized, type Access, type ConnectSign, type Driver, type Notice, type OutsideEvent, type OutsideProvider, type Watch } from './types.ts';
import { zoomMeetings, zoomSigned, zoomValidation, type ZoomApp } from './zoom.ts';

const PURPOSE = 'calendar-providers.token';
const SYSTEM: TenantContext['principal'] = { kind: 'system', id: 'calendar-providers' };
export const GOOGLE_NOTIFY_PATH = '/calendars/google/notify';
export const GRAPH_NOTIFY_PATH = '/calendars/outlook/notify';
export const GRAPH_LIFECYCLE_PATH = '/calendars/outlook/lifecycle';
export const ZOOM_EVENTS_PATH = '/calendars/zoom/events';
export { ICLOUD_SIGN_IN_PATH };
const CODE_MS = 10 * 60_000;
const RENEW_AHEAD_MS = 12 * 3_600_000;
const RENEW_JITTER_MS = 2 * 3_600_000;
const WATCH_LEASE_MS = 5 * 60_000;
const MAX_WATCHED_CALENDARS = 25;
const KEEP_ALIVE_MS = 7 * 86_400_000;
const BATCH = 50;

export interface CalendarApps {
  google?: GoogleApp | undefined;
  microsoft?: MicrosoftApp | undefined;
  zoom?: ZoomApp | undefined;
  icloud?: boolean | undefined;
}

export interface CalendarSignInPart {
  redirectUri(network: string): string;
  read(state: string): { subAccountId: string; network: string; object: string | null } | null;
  verifier(state: string): string;
  challenge(state: string): string;
}

export interface CalendarProvidersOptions {
  system: pg.Pool;
  db: TenantDatabase;
  network: Network;
  hookBase: string;
  signIn: CalendarSignInPart;
  key: Buffer;
  apps: CalendarApps;
  googleWorkspaceAccess?: (mailboxId: string, place: { accountId: string; subAccountId: string; userId: string }, provider: string, force: boolean) => Promise<{ userId: string; token: string } | null>;
  now?: () => number;
  noticeDelayMs?: number;
  reconcileEveryMs?: number;
  pollEveryMs?: number;
  tickMs?: number;
  retryDelaysMs?: readonly number[];
  onError?: (error: unknown) => void;
}

export interface Route {
  path: string;
  method: 'GET' | 'POST';
  fetch(request: Request): Promise<Response>;
}

export interface CalendarProviders {
  providers: Readonly<Record<string, OutsideProvider>>;
  routes: readonly Route[];
  receive(request: Request): Promise<Response>;
  tick(): Promise<void>;
  reconcile(): Promise<void>;
  start(): { stop(): void };
  stop(): void;
}

interface Row {
  ref: string;
  sub_account_id: string;
  account_id: string;
  user_id: string;
  provider: string;
  provider_user_id: string;
  token_id: string | null;
  google_mailbox_id: string | null;
  status: 'pending' | 'live' | 'revoked';
  tags: Record<string, string>;
  checked_at: Date | null;
  watch_due: Date | null;
}

interface WatchRow {
  sign_in: string;
  calendar_id: string;
  watch_id: string;
  resource_id: string | null;
  expires_at: Date;
}

type Listener = (notice: Notice) => void | Promise<void>;

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const newRef = () => `cal_${randomBytes(16).toString('hex')}`;
const ownState = (error: unknown) => error instanceof Trouble && (error.kind === 'revoked' || error.kind === 'gone');

export function createCalendarProviders(options: CalendarProvidersOptions): CalendarProviders {
  const { system, db, signIn } = options;
  const now = options.now ?? Date.now;
  const onError = options.onError ?? (() => undefined);
  const report = (error: unknown) => {
    if (!ownState(error)) onError(error);
  };
  const noticeDelayMs = options.noticeDelayMs ?? 300;
  const retryDelaysMs = options.retryDelaysMs ?? [1_000, 2_000, 4_000];
  const reconcileEveryMs = options.reconcileEveryMs ?? 30 * 60_000;
  const pollEveryMs = options.pollEveryMs ?? 5 * 60_000;
  const hookBase = options.hookBase.replace(/\/+$/, '');
  const mac = (purpose: string, text: string) => createHmac('sha256', options.key).update(`${purpose}:${text}`, 'utf8').digest('base64url');
  const channelToken = (channelId: string) => mac('google-channel', channelId);
  const clientState = (ref: string) => mac('graph-subscription', ref);

  const drivers: Record<string, Driver> = {};
  const icloud = options.apps.icloud === false ? null : icloudCalendar({ network: options.network, now, signInUrl: `${hookBase}${ICLOUD_SIGN_IN_PATH}` });
  if (options.apps.google) {
    const google = { app: options.apps.google, network: options.network, now, notifyUrl: `${hookBase}${GOOGLE_NOTIFY_PATH}`, channelToken };
    drivers['google'] = googleCalendar(google);
    drivers['google-meet'] = googleMeet(google);
  }
  if (options.apps.microsoft) {
    const microsoft = { app: options.apps.microsoft, network: options.network, now, notifyUrl: `${hookBase}${GRAPH_NOTIFY_PATH}`, lifecycleUrl: `${hookBase}${GRAPH_LIFECYCLE_PATH}`, clientState };
    drivers['outlook'] = outlookCalendar(microsoft);
    drivers['teams'] = teamsMeetings(microsoft);
  }
  if (icloud) drivers['icloud'] = icloud;
  if (options.apps.zoom) drivers['zoom'] = zoomMeetings({ app: options.apps.zoom, network: options.network, now });

  const accesses = new Map<string, Access>();
  const refreshing = new Map<string, Promise<Access>>();
  const listeners = new Map<string, Set<Listener>>();
  const waiting = new Map<string, { row: Row; events: Set<string | null>; revoked: boolean }>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;

  const contextOf = (row: Pick<Row, 'account_id' | 'sub_account_id'>): TenantContext => ({ accountId: row.account_id, subAccountId: row.sub_account_id, principal: SYSTEM, permissionVersion: 1 });
  const inPlace = <T>(row: Pick<Row, 'account_id' | 'sub_account_id'>, work: (client: pg.PoolClient) => Promise<T>) => db.withTenantClient(contextOf(row), work);

  async function load(ref: string): Promise<Row | null> {
    const { rows } = await system.query<Row>('SELECT * FROM calendar_providers.sign_ins WHERE ref = $1', [ref]);
    return rows[0] ?? null;
  }

  async function live(driver: Driver, account: string): Promise<Row> {
    const row = await load(account);
    if (!row || row.provider !== driver.name || row.status === 'pending') throw new Trouble('gone', `${driver.name}: no such sign-in`);
    if (row.status === 'revoked') throw new Trouble('revoked', `${driver.name}: access was taken back; sign in again`);
    return row;
  }

  async function dropSecret(row: Pick<Row, 'account_id' | 'sub_account_id'>, id: string | null): Promise<void> {
    if (id !== null) await inPlace(row, (client) => secrets.delete(client, id));
  }

  function notify(row: Row, eventId: string | null, revoked = false): void {
    if (stopped) return;
    const entry = waiting.get(row.ref);
    if (entry) {
      entry.events.add(eventId);
      entry.revoked ||= revoked;
      return;
    }
    waiting.set(row.ref, { row, events: new Set([eventId]), revoked });
    apart(() => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        void flush(row.ref);
      }, noticeDelayMs);
      timer.unref?.();
      timers.add(timer);
    });
  }

  async function flush(ref: string): Promise<void> {
    const entry = waiting.get(ref);
    waiting.delete(ref);
    if (!entry) return;
    const named = [...entry.events].filter((e): e is string => e !== null);
    for (const eventId of named.length > 0 ? named : [null]) await emit(entry.row, eventId, entry.revoked);
  }

  async function emit(row: Row, eventId: string | null, revoked: boolean): Promise<void> {
    for (const listener of listeners.get(row.provider) ?? []) {
      try {
        await listener({ account: row.ref, userId: row.user_id, eventId, revoked });
      } catch (error) {
        onError(error);
      }
    }
  }

  async function markRevoked(row: Row): Promise<void> {
    await system.query("UPDATE calendar_providers.sign_ins SET status = 'revoked', watch_due = NULL WHERE ref = $1 AND status = 'live'", [row.ref]);
    await system.query('DELETE FROM calendar_providers.watches WHERE sign_in = $1', [row.ref]);
    accesses.delete(row.ref);
    notify(row, null, true);
  }

  async function refresh(driver: Driver, ref: string): Promise<Access> {
    for (let attempt = 0; attempt < 40; attempt++) {
      const { rows } = await system.query<Row>(
        "UPDATE calendar_providers.sign_ins SET refresh_until = now() + interval '30 seconds' WHERE ref = $1 AND status = 'live' AND (refresh_until IS NULL OR refresh_until < now()) RETURNING *",
        [ref],
      );
      const row = rows[0];
      if (!row) {
        const current = await load(ref);
        if (!current || current.status !== 'live') throw new Trouble('revoked', `${driver.name}: access was taken back; sign in again`);
        await pause(500);
        continue;
      }
      try {
        const tokenId = row.token_id;
        const sealed = tokenId === null ? null : await inPlace(row, (c) => secrets.get(c, tokenId, PURPOSE));
        if (sealed === null) {
          await markRevoked(row);
          throw new Trouble('revoked', `${driver.name}: the sign-in keeps no credential`);
        }
        let access: Access;
        try {
          access = await driver.access(sealed);
        } catch (error) {
          if (isUnauthorized(error)) await markRevoked(row);
          throw error;
        }
        if (access.rotated !== undefined) {
          const rotated = access.rotated;
          const fresh = await inPlace(row, (c) => secrets.put(c, { purpose: PURPOSE, value: rotated }));
          await system.query('UPDATE calendar_providers.sign_ins SET token_id = $2 WHERE ref = $1', [ref, fresh]);
          await dropSecret(row, tokenId);
        }
        accesses.set(ref, access);
        return access;
      } finally {
        await system.query('UPDATE calendar_providers.sign_ins SET refresh_until = NULL WHERE ref = $1', [ref]).catch(() => undefined);
      }
    }
    throw new Trouble('unavailable', `${driver.name}: another refresh of this sign-in is taking long`);
  }

  function accessOf(driver: Driver, ref: string, force: boolean): Promise<Access> {
    const held = accesses.get(ref);
    if (!force && held && held.until - 60_000 > now()) return Promise.resolve(held);
    const running = refreshing.get(ref);
    if (running) return running;
    const started = refresh(driver, ref).finally(() => refreshing.delete(ref));
    refreshing.set(ref, started);
    return started;
  }

  async function backingOff<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        const wait = retryDelaysMs[attempt];
        const passing = error instanceof Trouble ? error.kind === 'throttled' || error.kind === 'unavailable' : error instanceof Unreached && !error.before;
        if (wait === undefined || !passing || stopped) throw error;
        const asked = error instanceof Trouble ? (error.retryAfterSeconds ?? 0) * 1000 : 0;
        if (asked > 10_000) throw error;
        await pause(Math.max(wait, asked));
      }
    }
  }

  async function withAccess<T>(driver: Driver, row: Row, work: (auth: string) => Promise<T>): Promise<T> {
    const header = async (force: boolean): Promise<string> => {
      if (row.google_mailbox_id == null) return (await accessOf(driver, row.ref, force)).header;
      const grant = await options.googleWorkspaceAccess?.(row.google_mailbox_id, { accountId: row.account_id, subAccountId: row.sub_account_id, userId: row.user_id }, driver.name, force);
      if (!grant || grant.userId !== row.provider_user_id) {
        await markRevoked(row);
        throw new Trouble('revoked', 'The Google mailbox was disconnected or its permission changed.');
      }
      return 'Bearer ' + grant.token;
    };
    try {
      return await work(await header(false));
    } catch (error) {
      if (!isUnauthorized(error)) throw error;
      accesses.delete(row.ref);
      try {
        return await work(await header(true));
      } catch (again) {
        if (isUnauthorized(again)) await markRevoked(row);
        throw again;
      }
    }
  }

  async function keep(driver: Driver, place: { accountId: string; subAccountId: string }, userId: string, providerUserId: string, tokenId: string | null, mailboxId: string | null = null): Promise<Row> {
    for (let attempt = 0; ; attempt++) {
      const client = await system.connect();
      let old: string | null = null;
      let kept: Row | undefined;
      try {
        await client.query('BEGIN');
        const found = await client.query<Row>(
          "SELECT * FROM calendar_providers.sign_ins WHERE provider = $1 AND sub_account_id = $2 AND user_id = $3 AND provider_user_id = $4 AND status <> 'pending' FOR UPDATE",
          [driver.name, place.subAccountId, userId, providerUserId],
        );
        const existing = found.rows[0];
        if (existing) {
          old = existing.token_id;
          kept = (
            await client.query<Row>(
              "UPDATE calendar_providers.sign_ins SET token_id = $2, google_mailbox_id = $4, status = 'live', tags = '{}'::jsonb, checked_at = NULL, watch_due = $3 WHERE ref = $1 RETURNING *",
              [existing.ref, tokenId, driver.watch ? new Date(now()) : null, mailboxId],
            )
          ).rows[0];
        } else {
          kept = (
            await client.query<Row>(
              `INSERT INTO calendar_providers.sign_ins (ref, sub_account_id, account_id, user_id, provider, provider_user_id, token_id, status, watch_due, google_mailbox_id)
               VALUES ($1, $2, $3, $4, $5, $6, $7, 'live', $8, $9) RETURNING *`,
              [newRef(), place.subAccountId, place.accountId, userId, driver.name, providerUserId, tokenId, driver.watch ? new Date(now()) : null, mailboxId],
            )
          ).rows[0];
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (attempt === 0 && (error as { code?: string }).code === '23505') continue;
        throw error;
      } finally {
        client.release();
      }
      if (!kept) throw new Error('the sign-in was not kept');
      if (old !== null && old !== tokenId) await dropSecret(kept, old);
      accesses.delete(kept.ref);
      return kept;
    }
  }

  async function keepGrant(driver: Driver, place: ConnectSign['place'], userId: string, granted: Granted): Promise<Row> {
    const owner = { account_id: place.accountId, sub_account_id: place.subAccountId };
    const tokenId = await inPlace(owner, c => secrets.put(c, { purpose: PURPOSE, value: granted.sealed }));
    try {
      const row = await keep(driver, place, userId, granted.providerUserId, tokenId);
      accesses.set(row.ref, granted.access);
      return row;
    } catch (error) {
      await dropSecret(owner, tokenId);
      throw error;
    }
  }

  async function connect(driver: Driver, code: string, userId: string, sign: ConnectSign | undefined): ReturnType<OutsideProvider['connect']> {
    if (!sign) throw new Trouble('refused', `${driver.name}: connecting needs the sign-in's state`);
    if (!driver.grant) return finishConnection(driver, await takeCode(driver, code, userId, sign.place));
    const granted = await driver.grant(code, sign.redirectUri, signIn.verifier(sign.state));
    const row = await keepGrant(driver, sign.place, userId, granted);
    const main = await finishConnection(driver, row);
    const meet = drivers['google-meet'];
    if (driver.name !== 'google' || !granted.includesGoogleMeet || !meet) return main;
    const video = await keepGrant(meet, sign.place, userId, granted);
    return { ...main, meetAccount: video.ref };
  }

  async function finishConnection(driver: Driver, row: Row): Promise<{ account: string; calendars: { id: string; name: string }[] }> {
    const calendars = driver.calendars ? await withAccess(driver, row, (auth) => driver.calendars?.(auth) ?? Promise.resolve([])) : [];
    const kept = row;
    apart(() => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        void (async () => {
          if (driver.watch) {
            const { rows: claimed } = await system.query<Row>(
              "UPDATE calendar_providers.sign_ins SET watch_due = $3 WHERE ref = $1 AND status = 'live' AND watch_due <= $2 RETURNING *",
              [kept.ref, new Date(now()), new Date(now() + WATCH_LEASE_MS)],
            );
            const mine = claimed[0];
            if (mine) await watchOne(driver, mine);
          }
          if (driver.read) notify(kept, null);
        })().catch(report);
      }, noticeDelayMs * 3);
      timer.unref?.();
      timers.add(timer);
    });
    return { account: row.ref, calendars };
  }

  async function takeCode(driver: Driver, code: string, userId: string, place: { accountId: string; subAccountId: string }): Promise<Row> {
    const { rows } = await system.query<Row>(
      `UPDATE calendar_providers.sign_ins SET code_sha256 = NULL, code_until = NULL
       WHERE code_sha256 = $1 AND status = 'pending' AND provider = $2 AND user_id = $3 AND sub_account_id = $4 AND account_id = $5 AND code_until > $6
       RETURNING *`,
      [sha256(code), driver.name, userId, place.subAccountId, place.accountId, new Date(now())],
    );
    const pending = rows[0];
    if (!pending || pending.token_id === null) throw new Trouble('refused', `${driver.name}: the code is not valid or has expired`);
    const tokenId = pending.token_id;
    await system.query('UPDATE calendar_providers.sign_ins SET token_id = NULL WHERE ref = $1', [pending.ref]);
    await system.query('DELETE FROM calendar_providers.sign_ins WHERE ref = $1', [pending.ref]);
    try {
      return await keep(driver, place, userId, pending.provider_user_id, tokenId);
    } catch (error) {
      await dropSecret(pending, tokenId);
      throw error;
    }
  }

  function port(driver: Driver): OutsideProvider {
    const provider: OutsideProvider = {
      kind: driver.kind,
      ...(driver.name === 'google' ? { includesGoogleMeet: true } : {}),
      approvalUrl: (state, redirectUri) => driver.approvalUrl(state, redirectUri, signIn.challenge(state)),
      connect: (code, userId, sign) => connect(driver, code, userId, sign),
      ...(options.googleWorkspaceAccess && (driver.name === 'google' || driver.name === 'google-meet') ? {
        async connectMailbox(mailboxId: string, userId: string, place: { accountId: string; subAccountId: string }) {
          const grant = await options.googleWorkspaceAccess?.(mailboxId, { ...place, userId }, driver.name, false);
          if (!grant) throw new Trouble('refused', 'This mailbox has not granted access to this Google service.');
          return finishConnection(driver, await keep(driver, place, userId, grant.userId, null, mailboxId));
        },
      } : {}),
      onNotice(listener) {
        const set = listeners.get(driver.name) ?? new Set<Listener>();
        set.add(listener);
        listeners.set(driver.name, set);
        return () => set.delete(listener);
      },
      async release(account) {
        const row = await load(account);
        if (!row || row.provider !== driver.name) return;
        if (row.status === 'live' && driver.unwatch) {
          const { rows } = await system.query<WatchRow>('SELECT * FROM calendar_providers.watches WHERE sign_in = $1', [row.ref]);
          for (const w of rows) {
            await withAccess(driver, row, (auth) => driver.unwatch?.(auth, watchOf(w)) ?? Promise.resolve()).catch(report);
          }
        }
        await system.query('DELETE FROM calendar_providers.sign_ins WHERE ref = $1', [row.ref]);
        accesses.delete(row.ref);
      },
    };
    if (driver.read) {
      const read = driver.read.bind(driver);
      provider.busy = async (account, calendarIds, from, to): Promise<OutsideEvent[]> => {
        const row = await live(driver, account);
        const found = await backingOff(() => withAccess(driver, row, (auth) => read(auth, calendarIds, from, to)));
        return [...found.busy, ...found.copies];
      };
    }
    if (driver.push) {
      const push = driver.push.bind(driver);
      provider.push = async (account, calendarId, event, options) => backingOff(async () => withAccess(driver, await live(driver, account), (auth) => push(auth, calendarId, event, options?.again ?? false)));
    }
    if (driver.remove) {
      const remove = driver.remove.bind(driver);
      provider.remove = async (account, calendarId, ourId) => backingOff(async () => withAccess(driver, await live(driver, account), (auth) => remove(auth, calendarId, ourId)));
    }
    if (driver.meeting) {
      const meeting = driver.meeting.bind(driver);
      provider.meeting = async (account, booking, options) => withAccess(driver, await live(driver, account), (auth) => meeting(auth, booking, options?.again ?? false));
    }
    if (driver.moveMeeting) {
      const move = driver.moveMeeting.bind(driver);
      provider.moveMeeting = async (account, meeting) => backingOff(async () => withAccess(driver, await live(driver, account), (auth) => move(auth, meeting)));
    }
    if (driver.endMeeting) {
      const end = driver.endMeeting.bind(driver);
      provider.endMeeting = async (account, meeting) => backingOff(async () => withAccess(driver, await live(driver, account), (auth) => end(auth, meeting)));
    }
    return provider;
  }

  const watchOf = (w: WatchRow): Watch => ({ id: w.watch_id, resourceId: w.resource_id, expiresAt: w.expires_at.getTime() });

  async function watchOne(driver: Driver, row: Row): Promise<void> {
    if (!driver.watch) return;
    const watch = driver.watch.bind(driver);
    try {
      const { rows: held } = await system.query<WatchRow>('SELECT * FROM calendar_providers.watches WHERE sign_in = $1', [row.ref]);
      const wanted = driver.watchEach === 'sign-in' ? ['*'] : (await withAccess(driver, row, (auth) => driver.calendars?.(auth) ?? Promise.resolve([]))).slice(0, MAX_WATCHED_CALENDARS).map((c) => c.id);
      let next = Number.POSITIVE_INFINITY;
      for (const calendarId of wanted) {
        const old = held.find((w) => w.calendar_id === calendarId) ?? null;
        if (old && old.expires_at.getTime() - RENEW_AHEAD_MS > now()) {
          next = Math.min(next, old.expires_at.getTime());
          continue;
        }
        const made = await withAccess(driver, row, (auth) => watch(auth, calendarId, row.ref, old ? watchOf(old) : null));
        if (!made) continue;
        await system.query(
          `INSERT INTO calendar_providers.watches (sign_in, calendar_id, watch_id, resource_id, expires_at) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (sign_in, calendar_id) DO UPDATE SET watch_id = EXCLUDED.watch_id, resource_id = EXCLUDED.resource_id, expires_at = EXCLUDED.expires_at`,
          [row.ref, calendarId, made.id, made.resourceId, new Date(made.expiresAt)],
        );
        if (old && old.watch_id !== made.id && driver.unwatch) await withAccess(driver, row, (auth) => driver.unwatch?.(auth, watchOf(old)) ?? Promise.resolve()).catch(report);
        next = Math.min(next, made.expiresAt);
      }
      for (const gone of held.filter((w) => !wanted.includes(w.calendar_id))) {
        await system.query('DELETE FROM calendar_providers.watches WHERE sign_in = $1 AND calendar_id = $2', [row.ref, gone.calendar_id]);
        if (driver.unwatch) await withAccess(driver, row, (auth) => driver.unwatch?.(auth, watchOf(gone)) ?? Promise.resolve()).catch(report);
      }
      const due = Number.isFinite(next) ? next - RENEW_AHEAD_MS - Math.floor(Math.random() * RENEW_JITTER_MS) : now() + RENEW_AHEAD_MS;
      await system.query("UPDATE calendar_providers.sign_ins SET watch_due = $2 WHERE ref = $1 AND status = 'live'", [row.ref, new Date(Math.max(due, now() + 60_000))]);
    } catch (error) {
      if (!ownState(error)) onError(error);
    }
  }

  async function tick(): Promise<void> {
    if (stopped) return;
    const t = now();
    await system.query("DELETE FROM calendar_providers.sign_ins WHERE status = 'pending' AND code_until < $1", [new Date(t - CODE_MS)]);

    const watching = Object.values(drivers).filter((d) => d.watch !== undefined).map((d) => d.name);
    if (watching.length > 0) {
      const { rows } = await system.query<Row>(
        `UPDATE calendar_providers.sign_ins SET watch_due = $2
         WHERE ref IN (SELECT ref FROM calendar_providers.sign_ins WHERE status = 'live' AND provider = ANY ($3) AND watch_due <= $1
                         AND tenancy.sub_account_live(account_id, sub_account_id) ORDER BY watch_due LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
         RETURNING *`,
        [new Date(t), new Date(t + WATCH_LEASE_MS), watching],
      );
      for (const row of rows) {
        const driver = drivers[row.provider];
        if (driver) await watchOne(driver, row);
      }
    }

    const reading = Object.values(drivers).filter((d) => d.read !== undefined).map((d) => d.name);
    if (reading.length > 0) {
      const { rows } = await system.query<Row>(
        `UPDATE calendar_providers.sign_ins SET checked_at = $1
         WHERE ref IN (SELECT ref FROM calendar_providers.sign_ins WHERE status = 'live' AND provider = ANY ($4)
                       AND (checked_at IS NULL OR checked_at <= CASE WHEN provider = 'icloud' THEN $2 ELSE $3 END::timestamptz)
                       AND tenancy.sub_account_live(account_id, sub_account_id)
                       ORDER BY checked_at NULLS FIRST LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
         RETURNING *`,
        [new Date(t), new Date(t - pollEveryMs), new Date(t - reconcileEveryMs), reading],
      );
      for (const row of rows) {
        const driver = drivers[row.provider];
        if (!driver) continue;
        try {
          if (driver.changed) {
            const changed = driver.changed.bind(driver);
            const looked = await withAccess(driver, row, (auth) => changed(auth, row.tags));
            if (!looked.changed) continue;
            await system.query('UPDATE calendar_providers.sign_ins SET tags = $2::jsonb WHERE ref = $1', [row.ref, JSON.stringify(looked.tags)]);
          }
          notify(row, null);
        } catch (error) {
          if (!ownState(error)) onError(error);
        }
      }
    }

    const idle = Object.values(drivers).filter((d) => d.watch === undefined && d.read === undefined).map((d) => d.name);
    if (idle.length > 0) {
      const { rows } = await system.query<Row>(
        `UPDATE calendar_providers.sign_ins SET checked_at = $1
         WHERE ref IN (SELECT ref FROM calendar_providers.sign_ins WHERE status = 'live' AND provider = ANY ($3) AND google_mailbox_id IS NULL
                       AND (checked_at IS NULL OR checked_at <= $2) AND tenancy.sub_account_live(account_id, sub_account_id)
                       ORDER BY checked_at NULLS FIRST LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
         RETURNING *`,
        [new Date(t), new Date(t - KEEP_ALIVE_MS), idle],
      );
      for (const row of rows) {
        const driver = drivers[row.provider];
        if (driver) await accessOf(driver, row.ref, true).catch(report);
      }
    }
  }

  async function watchedBy(watchId: string): Promise<(WatchRow & Row) | null> {
    const { rows } = await system.query<WatchRow & Row>('SELECT w.*, s.* FROM calendar_providers.watches w JOIN calendar_providers.sign_ins s ON s.ref = w.sign_in WHERE w.watch_id = $1', [watchId]);
    return rows[0] ?? null;
  }

  async function googleNotify(request: Request): Promise<Response> {
    const channel = request.headers.get('x-goog-channel-id') ?? '';
    const token = request.headers.get('x-goog-channel-token') ?? '';
    if (channel === '' || !same(token, channelToken(channel))) return new Response(null, { status: 401 });
    const found = await watchedBy(channel);
    const resource = request.headers.get('x-goog-resource-id');
    if (found && found.status === 'live' && (found.resource_id === null || resource === null || found.resource_id === resource)) notify(found, null);
    return new Response(null, { status: 200 });
  }

  const validation = (request: Request): Response | null => {
    const token = new URL(request.url).searchParams.get('validationToken');
    return token === null ? null : new Response(token, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  };

  async function graphNotices(request: Request, lifecycle: boolean): Promise<Response> {
    const echo = validation(request);
    if (echo) return echo;
    let body: Record<string, unknown>;
    try {
      body = obj(await request.json());
    } catch {
      return new Response(null, { status: 400 });
    }
    for (const n of list(body['value']).map(obj)) {
      const found = await watchedBy(str(n['subscriptionId']) ?? '');
      if (!found || !same(str(n['clientState']) ?? '', clientState(found.ref))) continue;
      if (found.status !== 'live') continue;
      if (!lifecycle) {
        notify(found, str(obj(n['resourceData'])['id']) ?? null);
        continue;
      }
      const event = str(n['lifecycleEvent']);
      if (event === 'subscriptionRemoved') await system.query('DELETE FROM calendar_providers.watches WHERE watch_id = $1', [found.watch_id]);
      if (event === 'reauthorizationRequired') await system.query('UPDATE calendar_providers.watches SET expires_at = $2 WHERE watch_id = $1', [found.watch_id, new Date(now())]);
      if (event === 'subscriptionRemoved' || event === 'reauthorizationRequired') await system.query('UPDATE calendar_providers.sign_ins SET watch_due = $2 WHERE ref = $1', [found.ref, new Date(now())]);
      notify(found, null);
    }
    return new Response(null, { status: 202 });
  }

  async function zoomEvents(request: Request): Promise<Response> {
    const secret = options.apps.zoom?.webhookSecret;
    if (!secret) return new Response(null, { status: 404 });
    const text = await request.text();
    if (!zoomSigned(secret, request.headers, text, now())) return new Response(null, { status: 401 });
    let body: Record<string, unknown>;
    try {
      body = obj(JSON.parse(text));
    } catch {
      return new Response(null, { status: 400 });
    }
    const payload = obj(body['payload']);
    if (body['event'] === 'endpoint.url_validation') return Response.json(zoomValidation(secret, str(payload['plainToken']) ?? ''));
    if (body['event'] === 'app_deauthorized') {
      const { rows } = await system.query<Row>("SELECT * FROM calendar_providers.sign_ins WHERE provider = 'zoom' AND provider_user_id = $1", [str(payload['user_id']) ?? '']);
      for (const row of rows) {
        await system.query("UPDATE calendar_providers.sign_ins SET status = 'revoked', token_id = NULL WHERE ref = $1", [row.ref]);
        await dropSecret(row, row.token_id);
        accesses.delete(row.ref);
        notify(row, null, true);
      }
    }
    return new Response(null, { status: 200 });
  }

  async function icloudSignIn(request: Request): Promise<Response> {
    if (!icloud) return new Response(null, { status: 404 });
    const invalid = () => icloudPage({ state: '', message: 'This sign-in link is not valid or has expired. Start connecting again from the app.', status: 400 });
    if (request.method === 'GET') {
      const state = new URL(request.url).searchParams.get('state') ?? '';
      const read = signIn.read(state);
      return read && read.network === 'icloud' && read.object !== null ? icloudPage({ state, message: null }) : invalid();
    }
    const form = new URLSearchParams(await request.text());
    const state = form.get('state') ?? '';
    const appleId = (form.get('appleId') ?? '').trim().slice(0, 320);
    const password = (form.get('password') ?? '').trim().slice(0, 200);
    const read = signIn.read(state);
    if (!read || read.network !== 'icloud' || read.object === null) return invalid();
    if (!/^[^\s@]+@[^\s@]+$/.test(appleId) || password === '') return icloudPage({ state, appleId, message: 'Give your Apple ID and an app-specific password.' });
    let found: { providerUserId: string; home: string };
    try {
      found = await icloud.login(appleId, password);
    } catch (error) {
      const kind = error instanceof Trouble ? error.kind : 'unavailable';
      return icloudPage({ state, appleId, message: kind === 'revoked' ? 'Apple did not accept this Apple ID and app-specific password.' : 'iCloud could not be reached. Try again in a moment.' });
    }
    const { rows } = await system.query<{ account_id: string }>('SELECT account_id FROM public.sub_accounts WHERE id = $1', [read.subAccountId]);
    const accountId = rows[0]?.account_id;
    if (accountId === undefined) return invalid();
    const place = { account_id: accountId, sub_account_id: read.subAccountId };
    const login: ICloudLogin = { appleId, password, home: found.home };
    const tokenId = await inPlace(place, (c) => secrets.put(c, { purpose: PURPOSE, value: JSON.stringify(login) }));
    const code = randomBytes(24).toString('base64url');
    try {
      await system.query(
        `INSERT INTO calendar_providers.sign_ins (ref, sub_account_id, account_id, user_id, provider, provider_user_id, token_id, status, code_sha256, code_until)
         VALUES ($1, $2, $3, $4, 'icloud', $5, $6, 'pending', $7, $8)`,
        [newRef(), read.subAccountId, accountId, read.object, found.providerUserId, tokenId, sha256(code), new Date(now() + CODE_MS)],
      );
    } catch {
      await dropSecret(place, tokenId);
      return invalid();
    }
    const back = `${signIn.redirectUri('icloud')}?${new URLSearchParams({ code, state }).toString()}`;
    return new Response(null, { status: 303, headers: { location: back, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  }

  const routes: Route[] = [
    ...(drivers['google'] ? [{ path: GOOGLE_NOTIFY_PATH, method: 'POST' as const, fetch: googleNotify }] : []),
    ...(drivers['outlook']
      ? [
          { path: GRAPH_NOTIFY_PATH, method: 'POST' as const, fetch: (r: Request) => graphNotices(r, false) },
          { path: GRAPH_LIFECYCLE_PATH, method: 'POST' as const, fetch: (r: Request) => graphNotices(r, true) },
        ]
      : []),
    ...(drivers['zoom'] ? [{ path: ZOOM_EVENTS_PATH, method: 'POST' as const, fetch: zoomEvents }] : []),
    ...(icloud
      ? [
          { path: ICLOUD_SIGN_IN_PATH, method: 'GET' as const, fetch: icloudSignIn },
          { path: ICLOUD_SIGN_IN_PATH, method: 'POST' as const, fetch: icloudSignIn },
        ]
      : []),
  ];

  const providers = Object.fromEntries(Object.values(drivers).map((d) => [d.name, port(d)]));

  return {
    providers,
    routes,
    async receive(request) {
      const path = new URL(request.url).pathname;
      const route = routes.find((r) => r.path === path && r.method === request.method);
      return route ? route.fetch(request) : new Response(null, { status: 404 });
    },
    tick,
    async reconcile() {
      const reading = Object.values(drivers).filter((d) => d.read !== undefined).map((d) => d.name);
      const { rows } = await system.query<Row>("SELECT * FROM calendar_providers.sign_ins WHERE status = 'live' AND provider = ANY ($1) AND tenancy.sub_account_live(account_id, sub_account_id)", [reading]);
      for (const row of rows) await emit(row, null, false);
    },
    start() {
      let running = false;
      const timer = setInterval(() => {
        if (running) return;
        running = true;
        void tick()
          .catch(onError)
          .finally(() => {
            running = false;
          });
      }, options.tickMs ?? 30_000);
      timer.unref?.();
      return { stop: () => clearInterval(timer) };
    },
    stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      waiting.clear();
    },
  };
}
