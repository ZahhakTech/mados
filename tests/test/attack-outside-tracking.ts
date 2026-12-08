// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, randomUUID } from 'node:crypto';
import { restDriver, type ClientFetch, type Driver, type Harness, type Outcome } from '../src/index.ts';

export type { Driver, Harness, Outcome };

export const OWNER = 'Owner of Harbor';

export const said = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);

export function ok<T = Record<string, unknown>>(o: Outcome, what: string): T {
  if (!o.ok) throw new Error(`${what}: ${said(o)}`);
  return o.data as T;
}

export const tag = (): string => randomUUID().slice(0, 8);

export function staff(h: Harness, sub = 'Acme'): Driver {
  const who = sub === 'Juniper' ? 'Owner of Juniper' : sub === 'Kestrel' ? 'Owner of Kestrel' : OWNER;
  return h.as(who, { subAccount: sub }).driver('rest');
}

let hosts = 0;
export const freshHost = (word = 'shop'): string => `${word}-${tag()}${++hosts}.baysidedental.example`;
export const freshEmail = (local: string): string => `${local}.${tag()}@baysidedental.example`;
export const freshToken = (): string => `dev-${randomUUID()}-${tag()}`;
export const eventKey = (): string => `ev${randomUUID().replaceAll('-', '')}`;

let addresses = 0;
export function freshAddress(): string {
  const n = ++addresses;
  return `2001:db8:${(0x100 + Math.floor(n / 0xffff)).toString(16)}:${(n % 0xffff).toString(16)}::1`;
}

export interface Site {
  sub: string;
  subId: string;
  host: string;
  siteKey: string;
  code: string;
}

export async function outsideSite(h: Harness, sub = 'Acme', host = freshHost()): Promise<Site> {
  const got = ok<{ siteKey: string; code: string; hosts: string[] }>(await staff(h, sub).call('sites.tracking.install', { hosts: [host] }), `listing ${host} in ${sub}`);
  return { sub, subId: h.world.subAccount(sub).id, host, siteKey: got.siteKey, code: got.code };
}

export async function secretOf(h: Harness, sub = 'Acme'): Promise<string> {
  const got = ok<{ secret: string | null }>(await staff(h, sub).call('sites.tracking.secret.get', {}), `reading ${sub}'s identify secret`);
  if (got.secret === null) throw new Error(`${sub} has no identify secret`);
  return got.secret;
}

export const signOf = (secret: string, value: string): string => createHmac('sha256', secret).update(value).digest('hex');

export interface Raw {
  url: string;
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface BrowserOptions {
  sub: string;
  page: string | null;
  address?: string;
  country?: string;
  userAgent?: string;
  header?: string;
  brand?: string;
  raw?: Raw[];
}

export function browser(h: Harness, o: BrowserOptions): Driver {
  const sub = h.world.subAccount(o.sub);
  const brand = o.brand !== undefined ? h.world.brand(o.brand) : h.world.brands.find((b) => b.id === sub.brandId);
  if (!brand) throw new Error(`no Brand host for ${o.sub}`);
  const edge: Record<string, string> = {
    'x-forwarded-for': o.address ?? freshAddress(),
    'cf-ipcountry': o.country ?? 'US',
    'user-agent': o.userAgent ?? 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    ...(o.page === null ? {} : { origin: `https://${o.page}` }),
  };
  const fetch: ClientFetch = async (url, init) => {
    const response = await h.fetch(url, { ...init, headers: { ...init.headers, ...edge } });
    if (o.raw !== undefined) o.raw.push({ url, status: response.status, headers: Object.fromEntries(response.headers.entries()), body: await response.clone().text() });
    return response;
  };
  const named = o.header === undefined ? sub : h.world.subAccount(o.header);
  return restDriver({ registry: h.registry, client: h.client, fetch, host: brand.host, subAccountId: named.id, token: () => Promise.resolve(null) });
}

export const visitorOf = (h: Harness, site: Site, extra: Partial<BrowserOptions> = {}): Driver => browser(h, { sub: site.sub, page: site.host, ...extra });

export interface Track {
  name: string;
  properties?: Record<string, string | number | boolean | null>;
  visitorToken?: string;
  path?: string;
  key?: string;
}

export const track = (v: Driver, site: Site, t: Track): Promise<Outcome> =>
  v.call('sites.tracking.events.record', {
    siteKey: site.siteKey,
    url: `https://${site.host}${t.path ?? '/pricing'}`,
    name: t.name,
    ...(t.properties === undefined ? {} : { properties: t.properties }),
    eventKey: t.key ?? eventKey(),
    ...(t.visitorToken === undefined ? {} : { visitorToken: t.visitorToken }),
  });

export interface Identify {
  email?: string;
  phone?: string;
  signature?: string;
  visitorToken?: string;
}

export const identify = (v: Driver, site: Site, i: Identify): Promise<Outcome> =>
  v.call('sites.tracking.identify', { siteKey: site.siteKey, url: `https://${site.host}/account`, ...i });

export const view = (v: Driver, site: Site, visitorToken: string, path = '/'): Promise<Outcome> =>
  v.call('sites.visits.record', { siteKey: site.siteKey, url: `https://${site.host}${path}`, visitorToken });

export async function contact(h: Harness, sub = 'Acme', name = 'Ada', extra: Record<string, unknown> = {}): Promise<{ id: string; email: string }> {
  const email = freshEmail(name.toLowerCase());
  const made = ok<{ id: string }>(await staff(h, sub).call('contacts.create', { firstName: name, lastName: 'Okafor', email, ...extra }), `adding ${name} in ${sub}`);
  return { id: made.id, email };
}

export interface EventRow {
  id: string;
  subId: string;
  contactId: string | null;
  unverified: boolean;
  properties: Record<string, unknown> | null;
  device: string | null;
}

export async function eventRows(h: Harness, name: string): Promise<EventRow[]> {
  const { rows } = await h.pools.admin.query<{ id: string; sub: string; contact: string | null; unverified: boolean; properties: Record<string, unknown> | null; device: string | null }>(
    `SELECT id::text, sub_account_id::text AS sub, contact_id::text AS contact, unverified, properties, visitor_hash AS device FROM sites_visits WHERE kind = 'event' AND event_name = $1 ORDER BY at, id`,
    [name],
  );
  return rows.map((r) => ({ id: r.id, subId: r.sub, contactId: r.contact, unverified: r.unverified, properties: r.properties, device: r.device }));
}

export async function viewRows(h: Harness, host: string, token: string): Promise<{ contactId: string | null }[]> {
  const { rows } = await h.pools.admin.query<{ contact: string | null }>(
    `SELECT contact_id::text AS contact FROM sites_visits WHERE kind = 'page-view' AND host = $1 AND visitor_hash = $2 ORDER BY at, id`,
    [host, deviceHash(token)],
  );
  return rows.map((r) => ({ contactId: r.contact }));
}

export const deviceHash = (token: string): string => createHash('sha256').update(token).digest('hex');

export async function deviceOf(h: Harness, subId: string, token: string): Promise<{ contactId: string; verified: boolean } | null> {
  const { rows } = await h.pools.admin.query<{ contact: string; verified: boolean }>('SELECT contact_id::text AS contact, verified FROM sites_device_contacts WHERE sub_account_id = $1 AND visitor_hash = $2', [subId, deviceHash(token)]);
  const row = rows[0];
  return row === undefined ? null : { contactId: row.contact, verified: row.verified };
}

export async function outboxOf(h: Harness, type: string, trackedEventId: string): Promise<Record<string, unknown>[]> {
  const { rows } = await h.pools.admin.query<{ data: Record<string, unknown> }>("SELECT data FROM outbox_events WHERE event_type = $1 AND data->>'trackedEventId' = $2 ORDER BY seq", [type, trackedEventId]);
  return rows.map((r) => r.data);
}

export async function outboxCount(h: Harness, type: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM outbox_events WHERE event_type = $1', [type]);
  return Number(rows[0]?.n ?? 0);
}

export async function contactCount(h: Harness, subId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM records WHERE sub_account_id = $1 AND kind = 'contact'", [subId]);
  return Number(rows[0]?.n ?? 0);
}

export async function until<T>(check: () => Promise<T | null>, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function minuteStart(h: Harness): Promise<number> {
  const into = h.clock.now() % 60_000;
  await h.clock.advance(60_000 - into + 200);
  return Math.floor(h.clock.now() / 60_000);
}

export const minuteOf = (h: Harness): number => Math.floor(h.clock.now() / 60_000);

export async function inTurn(n: number, at: number, call: (i: number) => Promise<Outcome>): Promise<Outcome[]> {
  const out: Outcome[] = new Array<Outcome>(n);
  let next = 0;
  await Promise.all(
    Array.from({ length: at }, async () => {
      for (let i = next++; i < n; i = next++) out[i] = await call(i);
    }),
  );
  return out;
}

export const codeOf = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);

export const tally = (outcomes: readonly Outcome[]): Record<string, number> => outcomes.reduce<Record<string, number>>((acc, o) => ({ ...acc, [codeOf(o)]: (acc[codeOf(o)] ?? 0) + 1 }), {});
