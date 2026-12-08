// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, timingSafeEqual } from 'node:crypto';
import { callerFor, cut, obj, str, Trouble } from '@mados/networks';
import type { Network } from '@mados/code-runtime';
import { api, bearer, clientRefused, json, linkOn, list, orGone, tokensOf, troubleOf } from './http.ts';
import type { Access, Driver, Granted } from './types.ts';

export interface ZoomApp {
  clientId: string;
  clientSecret: string;
  webhookSecret?: string | undefined;
}

export const ZOOM_HOSTS = ['zoom.us', 'api.zoom.us'] as const;
const AUTHORIZE = 'https://zoom.us/oauth/authorize';
const TOKEN = 'https://zoom.us/oauth/token';
const API = 'https://api.zoom.us/v2';
export const ZOOM_SCOPES = ['user:read:user', 'meeting:write:meeting', 'meeting:read:list_meetings', 'meeting:update:meeting', 'meeting:delete:meeting'] as const;
const MAX_PAGES = 10;

const idOf = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : typeof value === 'number' ? String(value) : undefined);

const zoomTime = (iso: string): string => new Date(Date.parse(iso)).toISOString().replace(/\.\d{3}Z$/, 'Z');
const minutesOf = (start: string, end: string): number => Math.max(1, Math.round((Date.parse(end) - Date.parse(start)) / 60_000));
const meetingIn = (url: string): string | undefined => /^\/j\/(\d+)$/.exec(linkOn(url, 'zoom.us')?.pathname ?? '')?.[1];

export const zoomReference = (bookingId: string) => `Booking reference: ${bookingId}`;

export interface ZoomOptions {
  app: ZoomApp;
  network: Network;
  now: () => number;
}

export function zoomMeetings(options: ZoomOptions): Driver {
  const { app, now } = options;
  const caller = callerFor(options.network, ZOOM_HOSTS);
  const basic = `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`, 'utf8').toString('base64')}`;

  async function grant(code: string, redirectUri: string, verifier: string): Promise<Granted> {
    const body = await json(caller, { method: 'POST', url: TOKEN, headers: { authorization: basic }, form: { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier } }, 'Zoom sign-in');
    const tokens = tokensOf(body, now(), 'Zoom sign-in');
    if (tokens.refresh === undefined) throw new Trouble('refused', 'Zoom sign-in: no refresh token');
    const me = await json(caller, { method: 'GET', url: `${API}/users/me`, headers: { authorization: bearer(tokens.access) } }, 'Zoom account');
    const id = str(me['id']);
    if (id === undefined) throw new Trouble('refused', 'Zoom sign-in: no user id');
    return { sealed: tokens.refresh, providerUserId: id, access: { header: bearer(tokens.access), until: tokens.until } };
  }

  async function access(sealed: string): Promise<Access> {
    const answer = await caller({ method: 'POST', url: TOKEN, headers: { authorization: basic }, form: { grant_type: 'refresh_token', refresh_token: sealed } });
    const ours = clientRefused(answer, 'Zoom token refresh');
    if (ours) throw ours;
    if (answer.status === 400) throw new Trouble('revoked', `Zoom token refresh: 400 ${answer.text().slice(0, 200)}`);
    if (answer.status < 200 || answer.status >= 300) throw troubleOf(answer, 'Zoom token refresh');
    const body = obj(answer.json());
    const tokens = tokensOf(body, now(), 'Zoom token refresh');
    return { header: bearer(tokens.access), until: tokens.until, ...(tokens.refresh !== undefined && tokens.refresh !== sealed ? { rotated: tokens.refresh } : {}) };
  }

  async function made(auth: string, bookingId: string): Promise<{ id: string; url: string } | null> {
    const reference = zoomReference(bookingId);
    let page = '';
    for (let n = 0; n < MAX_PAGES; n++) {
      const found = await json(caller, { method: 'GET', url: `${API}/users/me/meetings?type=upcoming&page_size=300${page ? `&next_page_token=${encodeURIComponent(page)}` : ''}`, headers: { authorization: auth } }, 'Zoom meeting list');
      for (const m of list(found['meetings']).map(obj)) {
        const url = str(m['join_url']);
        const id = idOf(m['id']);
        if (url !== undefined && id !== undefined && (str(m['agenda']) ?? '').includes(reference)) return { id, url };
      }
      page = str(found['next_page_token']) ?? '';
      if (page === '') break;
    }
    return null;
  }

  return {
    name: 'zoom',
    kind: 'video',
    approvalUrl: (state, redirectUri, challenge) =>
      `${AUTHORIZE}?${new URLSearchParams({ response_type: 'code', client_id: app.clientId, redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256' }).toString()}`,
    grant,
    access,
    async meeting(auth, booking, again) {
      if (again) {
        const earlier = await made(auth, booking.bookingId);
        if (earlier !== null) return earlier;
      }
      const body = await json(
        caller,
        {
          method: 'POST',
          url: `${API}/users/me/meetings`,
          headers: { authorization: auth },
          json: {
            topic: cut(booking.title, 200),
            type: 2,
            start_time: zoomTime(booking.start),
            duration: minutesOf(booking.start, booking.end),
            timezone: 'UTC',
            agenda: zoomReference(booking.bookingId),
            settings: { join_before_host: false, waiting_room: true },
          },
        },
        'Zoom meeting',
      );
      const url = str(body['join_url']);
      const id = idOf(body['id']);
      if (url === undefined || id === undefined) throw new Trouble('refused', 'Zoom answered no meeting link');
      return { id, url };
    },
    async moveMeeting(auth, meeting) {
      const id = meetingIn(meeting.url);
      if (id === undefined) return;
      const json = { topic: cut(meeting.title, 200), start_time: zoomTime(meeting.start), duration: minutesOf(meeting.start, meeting.end), timezone: 'UTC' };
      await api(caller, { method: 'PATCH', url: `${API}/meetings/${id}`, headers: { authorization: auth }, json }, 'Zoom meeting move', orGone);
    },
    async endMeeting(auth, meeting) {
      const id = meetingIn(meeting.url);
      if (id === undefined) return;
      await api(caller, { method: 'DELETE', url: `${API}/meetings/${id}`, headers: { authorization: auth } }, 'Zoom meeting cancel', orGone);
    },
  };
}

export function zoomSigned(secret: string, headers: Headers, body: string, now: number): boolean {
  const timestamp = headers.get('x-zm-request-timestamp') ?? '';
  const signature = headers.get('x-zm-signature') ?? '';
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(now / 1000 - seconds) > 300) return false;
  const wanted = Buffer.from(`v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`, 'utf8').digest('hex')}`);
  const given = Buffer.from(signature);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

export const zoomValidation = (secret: string, plainToken: string) => ({ plainToken, encryptedToken: createHmac('sha256', secret).update(plainToken, 'utf8').digest('hex') });
