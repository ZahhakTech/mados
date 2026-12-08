// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';

export const sha256 = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');

const MEDIA_HOURS = 24;
const SEND_DAYS = 7;

export interface NumberRow {
  number: string;
  ref: string;
  numberSid: string | null;
  accountSid: string;
  bought?: boolean;
}

export interface UnheldRow {
  number: string;
  ref: string;
  numberSid: string;
  accountSid: string;
  stale: boolean;
}

export interface SendRow {
  ref: string;
  accountSid: string;
  from: string;
  to: string;
  bodySha256: string;
  providerId: string | null;
  createdAt: Date;
}

export interface CallRow {
  callSid: string;
  accountSid: string;
  kind: 'inbound' | 'call' | 'user' | 'drop';
  number: string;
  conference: boolean;
  joins: string | null;
  records: boolean;
  unrecorded: boolean;
}

export interface ReviewRow {
  ref: string;
  accountSid: string;
  kind: 'a2p-brand' | 'a2p-campaign' | 'toll-free' | 'regulatory-bundle' | 'port' | 'caller-id';
  askedAs: string;
  resources: Record<string, string>;
  status: 'pending' | 'approved' | 'rejected' | 'suspended' | 'expired' | 'withdrawn';
  reason: string | null;
  detail: ReviewDetail;
  decisions: number;
  reported: boolean;
  ageSeconds: number;
}

export interface ReviewProblem {
  errorCode: string | null;
  description: string;
  fields: string[];
}

export interface ReviewLimit {
  carrier: string;
  perSecond: number | null;
  perMinute: number | null;
  perDay: number | null;
  tier: string | null;
  shared: boolean;
}

export interface ReviewDetail {
  problems?: ReviewProblem[];
  limits?: ReviewLimit[];
  notFiled?: boolean;
  vetted?: boolean;
  decidedAt?: string;
}

export interface RegistrationRow {
  numberSid: string;
  accountSid: string;
  service: string;
  leaving: string | null;
  eventAt: number | null;
  askedHours: number;
}

export interface SenderNameRow {
  ref: string;
  accountSid: string;
  serviceSid: string;
  name: string;
  sid: string;
}

export interface Store {
  keepAccount(accountSid: string, parentSid: string): Promise<void>;
  parentOf(accountSid: string): Promise<string | null>;
  keepOwnCountries(accountSid: string, parentSid: string, own: boolean): Promise<void>;
  ownCountries(): Promise<ReadonlySet<string>>;
  keepReview(row: Omit<ReviewRow, 'status' | 'reason' | 'detail' | 'decisions' | 'reported' | 'ageSeconds'>): Promise<ReviewRow>;
  review(ref: string): Promise<ReviewRow | null>;
  reviewAsked(accountSid: string, kind: ReviewRow['kind'], askedAs: string): Promise<ReviewRow | null>;
  pendingReviews(options: { accountSid?: string; limit: number }): Promise<ReviewRow[]>;
  decideReview(ref: string, status: ReviewRow['status'], reason: string | null, detail?: ReviewDetail): Promise<void>;
  redecideReview(ref: string, status: ReviewRow['status'], reason: string | null, detail: ReviewDetail): Promise<void>;
  watchedReviews(options: { accountSid?: string; hours: number; limit: number }): Promise<ReviewRow[]>;
  reviewsOf(accountSid: string, kind: ReviewRow['kind']): Promise<ReviewRow[]>;
  withdrawReview(ref: string): Promise<void>;
  refileReview(ref: string, askedAs: string, resources: Record<string, string>): Promise<ReviewRow>;
  touchReview(ref: string, kind: ReviewRow['kind']): Promise<ReviewRow | null>;
  reopenReview(ref: string, resources: Record<string, string>): Promise<ReviewRow | null>;
  claimAsk(ref: string, key: string, note: string): Promise<boolean>;
  dropAsk(ref: string, key: string): Promise<void>;
  notKeptFor(ref: string): Promise<number>;
  decidedReviews(options: { accountSid?: string; kind: ReviewRow['kind']; limit: number }): Promise<ReviewRow[]>;
  reportedReview(ref: string): Promise<void>;
  dropReview(ref: string): Promise<void>;
  now(): Promise<Date>;
  registration(numberSid: string): Promise<RegistrationRow | null>;
  joining(row: { numberSid: string; accountSid: string; service: string; leaving?: string | null }): Promise<void>;
  moved(numberSid: string): Promise<void>;
  registrationEvent(numberSid: string, service: string, at: number): Promise<boolean>;
  moves(options: { minutes: number; limit: number }): Promise<RegistrationRow[]>;
  keepCall(row: Omit<CallRow, 'conference' | 'joins' | 'records' | 'unrecorded'>): Promise<void>;
  call(callSid: string): Promise<CallRow | null>;
  inConference(callSid: string, records?: boolean): Promise<void>;
  stopsRecording(callSid: string): Promise<void>;
  joins(callSid: string, conference: string): Promise<void>;
  keepNumber(row: NumberRow): Promise<void>;
  number(number: string): Promise<NumberRow | null>;
  unheldNumbers(options: { minutes: number; staleHours: number; limit: number }): Promise<UnheldRow[]>;
  heldNumber(number: string): Promise<void>;
  forgetNumber(number: string): Promise<void>;
  numberByRef(ref: string): Promise<NumberRow | null>;
  numberBySid(numberSid: string): Promise<NumberRow | null>;
  keepSenderName(row: SenderNameRow): Promise<void>;
  senderName(ref: string): Promise<SenderNameRow | null>;
  forgetSenderName(ref: string): Promise<void>;
  recordSend(send: Omit<SendRow, 'providerId' | 'createdAt'>): Promise<void>;
  sent(ref: string, providerId: string): Promise<void>;
  send(ref: string): Promise<SendRow | null>;
  sidsOfOthers(sids: readonly string[], ref: string): Promise<Set<string>>;
  putMedia(contentType: string, content: Buffer): Promise<string>;
  media(token: string): Promise<{ contentType: string; content: Buffer } | null>;
}

export function createStore(system: Pool): Store {
  let writes = 0;
  const sweep = async () => {
    if (++writes % 50 !== 0) return;
    await system.query(`DELETE FROM twilio.sends WHERE created_at < now() - make_interval(days => $1)`, [SEND_DAYS]);
    await system.query('DELETE FROM twilio.media WHERE expires_at < now()');
    await system.query(`DELETE FROM twilio.calls WHERE created_at < now() - interval '2 days'`);
  };
  type CallDb = { call_sid: string; account_sid: string; kind: CallRow['kind']; number: string; conference: boolean; joins: string | null; records: boolean; unrecorded: boolean };
  type Row = { number: string; ref: string; number_sid: string | null; account_sid: string };
  const numberOf = (r: Row | undefined): NumberRow | null => (r === undefined ? null : { number: r.number, ref: r.ref, numberSid: r.number_sid, accountSid: r.account_sid });
  type ReviewDb = { ref: string; account_sid: string; kind: ReviewRow['kind']; asked_as: string; resources: Record<string, string>; status: ReviewRow['status']; reason: string | null; detail: ReviewDetail | null; decisions: number; reported: boolean; age_seconds: number };
  const reviewOf = (r: ReviewDb): ReviewRow => ({
    ref: r.ref,
    accountSid: r.account_sid,
    kind: r.kind,
    askedAs: r.asked_as,
    resources: r.resources,
    status: r.status,
    reason: r.reason,
    detail: r.detail ?? {},
    decisions: Number(r.decisions),
    reported: r.reported,
    ageSeconds: Number(r.age_seconds),
  });
  type RegistrationDb = { number_sid: string; account_sid: string; service: string; leaving: string | null; event_at: string | null; asked_hours: number };
  const registrationOf = (r: RegistrationDb): RegistrationRow => ({
    numberSid: r.number_sid,
    accountSid: r.account_sid,
    service: r.service,
    leaving: r.leaving,
    eventAt: r.event_at === null ? null : Number(r.event_at),
    askedHours: Number(r.asked_hours),
  });
  const REGISTRATION = 'number_sid, account_sid, service, leaving, event_at, extract(epoch FROM now() - asked_at)::float8 / 3600 AS asked_hours';
  const REVIEW = 'ref, account_sid, kind, asked_as, resources, status, reason, detail, decisions, reported, extract(epoch FROM now() - created_at)::float8 AS age_seconds';
  return {
    async keepAccount(accountSid, parentSid) {
      await system.query('INSERT INTO twilio.accounts (account_sid, parent_sid) VALUES ($1, $2) ON CONFLICT (account_sid) DO NOTHING', [accountSid, parentSid]);
    },
    async keepOwnCountries(accountSid, parentSid, own) {
      await system.query(
        'INSERT INTO twilio.accounts (account_sid, parent_sid, own_countries) VALUES ($1, $2, $3) ON CONFLICT (account_sid) DO UPDATE SET own_countries = EXCLUDED.own_countries',
        [accountSid, parentSid, own],
      );
    },
    async ownCountries() {
      const { rows } = await system.query<{ account_sid: string }>('SELECT account_sid FROM twilio.accounts WHERE own_countries');
      return new Set(rows.map((r) => r.account_sid));
    },
    async parentOf(accountSid) {
      const { rows } = await system.query<{ parent_sid: string }>('SELECT parent_sid FROM twilio.accounts WHERE account_sid = $1', [accountSid]);
      return rows[0]?.parent_sid ?? null;
    },
    async keepReview(row) {
      const { rows } = await system.query<ReviewDb>(
        `INSERT INTO twilio.reviews (ref, account_sid, kind, asked_as, resources) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (account_sid, kind, asked_as) DO UPDATE SET resources = twilio.reviews.resources || EXCLUDED.resources
         RETURNING ${REVIEW}`,
        [row.ref, row.accountSid, row.kind, row.askedAs, JSON.stringify(row.resources)],
      );
      const kept = rows[0];
      if (!kept) throw new Error('the review was not kept');
      return reviewOf(kept);
    },
    async review(ref) {
      const { rows } = await system.query<ReviewDb>(`SELECT ${REVIEW} FROM twilio.reviews WHERE ref = $1`, [ref]);
      return rows[0] ? reviewOf(rows[0]) : null;
    },
    async reviewAsked(accountSid, kind, askedAs) {
      const { rows } = await system.query<ReviewDb>(`SELECT ${REVIEW} FROM twilio.reviews WHERE account_sid = $1 AND kind = $2 AND asked_as = $3`, [accountSid, kind, askedAs]);
      return rows[0] ? reviewOf(rows[0]) : null;
    },
    async pendingReviews(options) {
      const { rows } = await system.query<ReviewDb>(
        `UPDATE twilio.reviews SET checked_at = now() WHERE ref IN (
           SELECT ref FROM twilio.reviews WHERE (status = 'pending' OR NOT reported) AND ($1::text IS NULL OR account_sid = $1)
           ORDER BY checked_at LIMIT $2 FOR UPDATE SKIP LOCKED)
         RETURNING ${REVIEW}`,
        [options.accountSid ?? null, options.limit],
      );
      return rows.map(reviewOf);
    },
    async decideReview(ref, status, reason, detail = {}) {
      await system.query("UPDATE twilio.reviews SET status = $2, reason = $3, detail = $4 WHERE ref = $1 AND status = 'pending'", [ref, status, reason, JSON.stringify(detail)]);
    },
    async redecideReview(ref, status, reason, detail) {
      await system.query("UPDATE twilio.reviews SET status = $2, reason = $3, detail = $4, decisions = decisions + 1, reported = false WHERE ref = $1 AND status NOT IN ('pending', 'withdrawn')", [ref, status, reason, JSON.stringify(detail)]);
    },
    async watchedReviews(options) {
      const { rows } = await system.query<ReviewDb>(
        `UPDATE twilio.reviews SET checked_at = now() WHERE ref IN (
           SELECT ref FROM twilio.reviews WHERE kind = 'a2p-campaign' AND status IN ('approved', 'suspended', 'rejected') AND reported
             AND ($1::text IS NULL OR account_sid = $1) AND ($1::text IS NOT NULL OR checked_at < now() - make_interval(hours => $2))
           ORDER BY checked_at LIMIT $3 FOR UPDATE SKIP LOCKED)
         RETURNING ${REVIEW}`,
        [options.accountSid ?? null, options.hours, options.limit],
      );
      return rows.map(reviewOf);
    },
    async reviewsOf(accountSid, kind) {
      const { rows } = await system.query<ReviewDb>(`SELECT ${REVIEW} FROM twilio.reviews WHERE account_sid = $1 AND kind = $2 ORDER BY created_at, ref`, [accountSid, kind]);
      return rows.map(reviewOf);
    },
    async withdrawReview(ref) {
      await system.query("UPDATE twilio.reviews SET status = 'withdrawn', reported = true WHERE ref = $1", [ref]);
    },
    async refileReview(ref, askedAs, resources) {
      const { rows } = await system.query<ReviewDb>(
        `UPDATE twilio.reviews SET asked_as = $2, resources = resources || $3, status = 'pending', reason = NULL, detail = '{}', reported = false, checked_at = now() WHERE ref = $1 RETURNING ${REVIEW}`,
        [ref, askedAs, JSON.stringify(resources)],
      );
      const kept = rows[0];
      if (!kept) throw new Error('the review was not kept');
      return reviewOf(kept);
    },
    async touchReview(ref, kind) {
      const { rows } = await system.query<ReviewDb>(
        `UPDATE twilio.reviews SET checked_at = now() WHERE ref = $1 AND kind = $2 AND status = 'pending' AND checked_at < now() - interval '1 minute' RETURNING ${REVIEW}`,
        [ref, kind],
      );
      return rows[0] ? reviewOf(rows[0]) : null;
    },
    async reopenReview(ref, resources) {
      const { rows } = await system.query<ReviewDb>(
        `UPDATE twilio.reviews SET resources = resources || $2, status = 'pending', reason = NULL, reported = false, checked_at = now() WHERE ref = $1 RETURNING ${REVIEW}`,
        [ref, JSON.stringify(resources)],
      );
      return rows[0] ? reviewOf(rows[0]) : null;
    },
    async claimAsk(ref, key, note) {
      const { rowCount } = await system.query("UPDATE twilio.reviews SET resources = resources || jsonb_build_object($2::text, ($3::jsonb || jsonb_build_object('at', now()))::text) WHERE ref = $1 AND NOT resources ? $2", [ref, key, note]);
      return (rowCount ?? 0) > 0;
    },
    async notKeptFor(ref) {
      const { rows } = await system.query<{ seconds: string }>(
        `UPDATE twilio.reviews SET resources = CASE WHEN resources ? 'notKeptAt' THEN resources ELSE resources || jsonb_build_object('notKeptAt', extract(epoch FROM now())::text) END
          WHERE ref = $1 RETURNING (extract(epoch FROM now()) - (resources ->> 'notKeptAt')::numeric)::text AS seconds`,
        [ref],
      );
      return Number(rows[0]?.seconds ?? 0);
    },
    async dropAsk(ref, key) {
      await system.query('UPDATE twilio.reviews SET resources = resources - $2::text WHERE ref = $1', [ref, key]);
    },
    async decidedReviews(options) {
      const { rows } = await system.query<ReviewDb>(
        `UPDATE twilio.reviews SET checked_at = now() WHERE ref IN (
           SELECT ref FROM twilio.reviews WHERE ($1::text IS NULL OR account_sid = $1) AND kind = $2 AND status <> 'pending' AND reported
           ORDER BY checked_at LIMIT $3 FOR UPDATE SKIP LOCKED)
         RETURNING ${REVIEW}`,
        [options.accountSid ?? null, options.kind, options.limit],
      );
      return rows.map(reviewOf);
    },
    async reportedReview(ref) {
      await system.query('UPDATE twilio.reviews SET reported = true WHERE ref = $1', [ref]);
    },
    async dropReview(ref) {
      await system.query('DELETE FROM twilio.reviews WHERE ref = $1', [ref]);
    },
    async now() {
      const { rows } = await system.query<{ now: Date }>('SELECT now() AS now');
      const now = rows[0]?.now;
      if (now === undefined) throw new Error('the database answered no time');
      return now;
    },
    async registration(numberSid) {
      const { rows } = await system.query<RegistrationDb>(`SELECT ${REGISTRATION} FROM twilio.registrations WHERE number_sid = $1`, [numberSid]);
      return rows[0] ? registrationOf(rows[0]) : null;
    },
    async joining(row) {
      await system.query(
        `INSERT INTO twilio.registrations (number_sid, account_sid, service, leaving) VALUES ($1, $2, $3, $4)
         ON CONFLICT (number_sid) DO UPDATE SET account_sid = EXCLUDED.account_sid, service = EXCLUDED.service, asked_at = now(),
           leaving = CASE WHEN $5 THEN EXCLUDED.leaving ELSE twilio.registrations.leaving END`,
        [row.numberSid, row.accountSid, row.service, row.leaving ?? null, row.leaving !== undefined],
      );
    },
    async moved(numberSid) {
      await system.query('UPDATE twilio.registrations SET leaving = NULL WHERE number_sid = $1', [numberSid]);
    },
    async registrationEvent(numberSid, service, at) {
      const { rowCount } = await system.query(
        'UPDATE twilio.registrations SET event_at = $3 WHERE number_sid = $1 AND service = $2 AND (event_at IS NULL OR event_at <= $3)',
        [numberSid, service, at],
      );
      return (rowCount ?? 0) > 0;
    },
    async moves(options) {
      const { rows } = await system.query<RegistrationDb>(
        `SELECT ${REGISTRATION} FROM twilio.registrations WHERE leaving IS NOT NULL AND asked_at < now() - make_interval(mins => $1) ORDER BY asked_at LIMIT $2`,
        [options.minutes, options.limit],
      );
      return rows.map(registrationOf);
    },
    async keepCall(row) {
      await system.query(
        'INSERT INTO twilio.calls (call_sid, account_sid, kind, number) VALUES ($1, $2, $3, $4) ON CONFLICT (call_sid) DO NOTHING',
        [row.callSid, row.accountSid, row.kind, row.number],
      );
      await sweep();
    },
    async call(callSid) {
      const { rows } = await system.query<CallDb>('SELECT call_sid, account_sid, kind, number, conference, joins, records, unrecorded FROM twilio.calls WHERE call_sid = $1', [callSid]);
      const r = rows[0];
      return r === undefined ? null : { callSid: r.call_sid, accountSid: r.account_sid, kind: r.kind, number: r.number, conference: r.conference, joins: r.joins, records: r.records, unrecorded: r.unrecorded };
    },
    async inConference(callSid, records) {
      await system.query('UPDATE twilio.calls SET conference = true, records = coalesce($2, records) WHERE call_sid = $1', [callSid, records ?? null]);
    },
    async stopsRecording(callSid) {
      await system.query('UPDATE twilio.calls SET records = false, unrecorded = true WHERE call_sid = $1', [callSid]);
    },
    async joins(callSid, conference) {
      await system.query('UPDATE twilio.calls SET joins = $2 WHERE call_sid = $1', [callSid, conference]);
    },
    async keepNumber(row) {
      await system.query(
        `INSERT INTO twilio.numbers (number, ref, number_sid, account_sid, bought_at) VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN now() END)
         ON CONFLICT (number) DO UPDATE SET ref = EXCLUDED.ref, number_sid = EXCLUDED.number_sid, account_sid = EXCLUDED.account_sid, updated_at = now(),
           bought_at = COALESCE(twilio.numbers.bought_at, EXCLUDED.bought_at)`,
        [row.number, row.ref, row.numberSid, row.accountSid, row.bought === true],
      );
    },
    async number(number) {
      const { rows } = await system.query<Row>('SELECT number, ref, number_sid, account_sid FROM twilio.numbers WHERE number = $1', [number]);
      return numberOf(rows[0]);
    },
    async unheldNumbers(options) {
      const { rows } = await system.query<{ number: string; ref: string; number_sid: string; account_sid: string; stale: boolean }>(
        `SELECT number, ref, number_sid, account_sid, bought_at < now() - make_interval(hours => $2) AS stale FROM twilio.numbers
         WHERE bought_at IS NOT NULL AND held_at IS NULL AND number_sid IS NOT NULL AND bought_at < now() - make_interval(mins => $1)
         ORDER BY bought_at LIMIT $3`,
        [options.minutes, options.staleHours, options.limit],
      );
      return rows.map((r) => ({ number: r.number, ref: r.ref, numberSid: r.number_sid, accountSid: r.account_sid, stale: r.stale }));
    },
    async heldNumber(number) {
      await system.query('UPDATE twilio.numbers SET held_at = now() WHERE number = $1 AND held_at IS NULL', [number]);
    },
    async forgetNumber(number) {
      await system.query('DELETE FROM twilio.numbers WHERE number = $1 AND held_at IS NULL', [number]);
    },
    async numberByRef(ref) {
      const { rows } = await system.query<Row>('SELECT number, ref, number_sid, account_sid FROM twilio.numbers WHERE ref = $1', [ref]);
      return numberOf(rows[0]);
    },
    async numberBySid(numberSid) {
      const { rows } = await system.query<Row>('SELECT number, ref, number_sid, account_sid FROM twilio.numbers WHERE number_sid = $1', [numberSid]);
      return numberOf(rows[0]);
    },
    async keepSenderName(row) {
      await system.query(
        `INSERT INTO twilio.sender_names (ref, account_sid, service_sid, name, sid) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (ref) DO UPDATE SET account_sid = EXCLUDED.account_sid, service_sid = EXCLUDED.service_sid, name = EXCLUDED.name, sid = EXCLUDED.sid, updated_at = now()`,
        [row.ref, row.accountSid, row.serviceSid, row.name, row.sid],
      );
    },
    async senderName(ref) {
      const { rows } = await system.query<{ ref: string; account_sid: string; service_sid: string; name: string; sid: string }>('SELECT ref, account_sid, service_sid, name, sid FROM twilio.sender_names WHERE ref = $1', [ref]);
      const r = rows[0];
      return r === undefined ? null : { ref: r.ref, accountSid: r.account_sid, serviceSid: r.service_sid, name: r.name, sid: r.sid };
    },
    async forgetSenderName(ref) {
      await system.query('DELETE FROM twilio.sender_names WHERE ref = $1', [ref]);
    },
    async recordSend(send) {
      await system.query(
        `INSERT INTO twilio.sends (ref, account_sid, from_number, to_number, body_sha256) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (ref) DO UPDATE SET account_sid = EXCLUDED.account_sid, from_number = EXCLUDED.from_number, to_number = EXCLUDED.to_number,
           body_sha256 = EXCLUDED.body_sha256, provider_id = NULL, created_at = now()`,
        [send.ref, send.accountSid, send.from, send.to, send.bodySha256],
      );
      await sweep();
    },
    async sent(ref, providerId) {
      await system.query('UPDATE twilio.sends SET provider_id = $2 WHERE ref = $1', [ref, providerId]);
    },
    async send(ref) {
      const { rows } = await system.query<{ ref: string; account_sid: string; from_number: string; to_number: string; body_sha256: string; provider_id: string | null; created_at: Date }>(
        'SELECT * FROM twilio.sends WHERE ref = $1',
        [ref],
      );
      const r = rows[0];
      return r === undefined ? null : { ref: r.ref, accountSid: r.account_sid, from: r.from_number, to: r.to_number, bodySha256: r.body_sha256, providerId: r.provider_id, createdAt: r.created_at };
    },
    async sidsOfOthers(sids, ref) {
      if (sids.length === 0) return new Set();
      const { rows } = await system.query<{ provider_id: string }>('SELECT provider_id FROM twilio.sends WHERE provider_id = ANY ($1::text[]) AND ref <> $2', [[...sids], ref]);
      return new Set(rows.map((r) => r.provider_id));
    },
    async putMedia(contentType, content) {
      const token = randomBytes(24).toString('base64url');
      await system.query(`INSERT INTO twilio.media (token_sha256, content_type, content, expires_at) VALUES ($1, $2, $3, now() + make_interval(hours => $4))`, [sha256(token), contentType, content, MEDIA_HOURS]);
      await sweep();
      return token;
    },
    async media(token) {
      if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
      const { rows } = await system.query<{ content_type: string; content: Buffer }>('SELECT content_type, content FROM twilio.media WHERE token_sha256 = $1 AND expires_at > now()', [sha256(token)]);
      const r = rows[0];
      return r === undefined ? null : { contentType: r.content_type, content: r.content };
    },
  };
}
