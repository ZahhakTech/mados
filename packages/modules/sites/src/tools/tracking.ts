// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { addPublicToken, removePublicToken } from '@mados/db';
import {
  EXAMPLE_ID, Id, changed, dbOf, findRecords, forbidden, invalid, kept, listKey, mayDo, notFound, one, placeOf, readCursor, recordTool, rows, seenIds, takeRecords, unseenIds, writeCursor, type Place,
  type RecordMerge, type RecordUndoTarget, type TimelineEntry, type TimelineSubject,
} from '@mados/record-core';
import { ToolError, bearerText, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { nowIso, type Deps } from '../deps.ts';
import type { Definition } from '../forms/definition.ts';
import { mappingOf, requireForm } from '../forms/store.ts';
import { refuse } from '../save.ts';
import { splitVersionFor } from '../split-tests.ts';
import { MODULE } from '../store.ts';
import { LEGAL_FLOOR, MODES, REGIONS, bannerOf, belowFloor, mayTrack, regionOf, trackingBannerOf, type Banner, type Mode, type Region } from '../visitors/consent.ts';
import { IDENTIFY_ADDRESS, TRACKING_LIMITS, countTracking } from '../visitors/limits.ts';
import { submissionVisit, touchOf } from '../visitors/opt-in.ts';
import { campaignOf, clickOf, inNetworks, pageOnly, sourceOf, visitorPlace } from '../visitors/place.ts';
import {
  TRACKING_PREFIX, TRACKING_TOKEN, contactOfDevice, deviceHash, joinDevice, lastClick, submissionSource, visitorHosts, visitorToken, whereIs, type DeviceContact, type Where,
} from '../visitors/site.ts';
import { choiceOf } from './consent-banner.ts';
import { mappable } from './forms.ts';
import { contactValues, saveFinished } from './submit.ts';
import { BoundedInstant } from '@mados/shared/local-time';

export const TRACKING_KIND = 'sites-tracking';
export const CAPTURED_KIND = 'sites-captured-form';
const VISIT_GAP_MS = 30 * 60_000;
export const PAGE_VIEWED = 'sites.page.viewed';
export const PRODUCT_VIEWED = 'sites.product.viewed';
export const CART_ADDED = 'sites.cart.added';
export const VIEW_ENTRY = 'page-view';
export const TRACKED_EVENT = 'sites.tracking.event';
export const COUNTED_EVENT = 'sites.tracking.event-counted';
export const IDENTIFIED = 'sites.tracking.identified';
export const KEY_ROTATED = 'sites.tracking.key-rotated';
export const SECRET_ROTATED = 'sites.tracking.secret-rotated';
export const DEVICE_KIND = 'sites-device-contact';

export const TRACK_GLOBAL = 'pst';
const TRACK_STUB = `window.${TRACK_GLOBAL}=window.${TRACK_GLOBAL}||(function(q,m){['track','identify','consent'].forEach(function(n){m[n]=function(){q.push([n,[].slice.call(arguments)])}});m.q=q;return m})([],{});`;
const SECRET_PREFIX = 'trksec_';

export function identifySecret(key: Buffer, subAccountId: string, generation: number): string {
  return `${SECRET_PREFIX}${createHmac('sha256', key).update(`sites.tracking.identify:${subAccountId}:${generation}`).digest('base64url')}`;
}

export function signedValue(input: { email?: string | undefined; phone?: string | undefined }): string {
  const email = input.email?.trim() ?? '';
  return email !== '' ? email.toLowerCase() : (input.phone?.trim() ?? '');
}

function signatureHolds(secret: string, value: string, signature: string): boolean {
  const given = signature.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const expected = createHmac('sha256', secret).update(value).digest();
  return timingSafeEqual(Buffer.from(given, 'hex'), expected);
}

const PROPERTY_KEY = /^[A-Za-z0-9_][A-Za-z0-9 _-]{0,49}$/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString', 'valueOf']);
export const MOST_PROPERTIES = 25;
export const PROPERTIES_BYTES = 3_000;
const EventName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((name) => ![...name].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127), { message: 'An event name is one line of plain text.' });
const PropertyKey = z
  .string()
  .regex(PROPERTY_KEY, 'A property name is at most 50 letters, digits, spaces, "_" or "-", starting with a letter, digit or "_".')
  .refine((key) => !RESERVED_KEYS.has(key), { message: 'That property name is reserved; choose another.' });
const PropertyValue = z.union([z.string().max(500), z.number().finite(), z.boolean(), z.null()]);
const Properties = z.record(PropertyKey, PropertyValue).superRefine((value, ctx) => {
  if (Object.keys(value).length > MOST_PROPERTIES) ctx.addIssue({ code: 'custom', message: `An event takes at most ${MOST_PROPERTIES} properties.` });
  else if (Buffer.byteLength(JSON.stringify(value)) > PROPERTIES_BYTES) ctx.addIssue({ code: 'custom', message: `An event's properties take at most ${PROPERTIES_BYTES.toLocaleString('en')} bytes in all.` });
});
const EventKey = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'An event key is 8 to 64 letters, digits, "_" or "-".');

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const VisitorTokenIn = z.string().min(24).max(200);

function hostOf(text: string): string | null {
  const t = text.trim().toLowerCase();
  let host: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(t)) {
    try {
      host = new URL(t).hostname;
    } catch {
      return null;
    }
  } else host = t.split('/')[0]?.split(':')[0] ?? '';
  return HOST.test(host) ? host : null;
}

const SECRET_JOINED = /password|passwd|passcode|passphrase|pwd|secret|card|cc(num|no|exp|csc|cvv)|cvv|cvc|csc|securitycode|iban|swift|sortcode|routing|accountnumber|accountno|accountnum|acctnumber|acctno|acctnum|accnumber|accno|bankaccount|socialsecurity|nationalinsurance|taxid|passport|onetimecode/;
const SECRET_WORDS = new Set(['pass', 'pin', 'otp', 'cc', 'ssn', 'nin', 'tin', 'acct', 'bic']);

function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '');
}

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function capturable(name: string, value: string): boolean {
  const words = wordsOf(name);
  if (SECRET_JOINED.test(words.join('')) || words.some((w) => SECRET_WORDS.has(w))) return false;
  const digits = value.replace(/[\s-]/g, '');
  return !(/^\d{12,19}$/.test(digits) && luhn(digits));
}

function fieldKey(name: string, taken: Set<string>): string {
  let key = name.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^[^A-Za-z]+/, '').slice(0, 60);
  if (key === '') key = 'field';
  let out = key;
  for (let n = 2; taken.has(out); n++) out = `${key}_${n}`;
  taken.add(out);
  return out;
}

function fieldKeys(names: readonly string[]): Map<string, string> {
  const taken = new Set<string>();
  return new Map(names.map((n) => [n, fieldKey(n, taken)]));
}

interface TrackingRow {
  install_key: string;
  hosts: string[];
  consent: unknown;
  identify_generation: number;
  version: string;
}

const TRACKING_COLUMNS = 'install_key, hosts, consent, identify_generation, version::text AS version';
const trackingOf = (db: ClientBase, place: Place, lock = false) =>
  one<TrackingRow>(db, `SELECT ${TRACKING_COLUMNS} FROM sites_tracking WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId]);

const consentOf = (saved: unknown): Record<Region, Mode> => trackingBannerOf(saved).regions;

async function makeTracking(db: ClientBase, place: Place): Promise<TrackingRow> {
  const trashed = await one<{ install_key: string }>(db, 'SELECT install_key FROM sites_tracking WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NOT NULL FOR UPDATE', [place.subAccountId, place.accountId]);
  const key = trashed?.install_key ?? `${TRACKING_PREFIX}${randomBytes(24).toString('base64url')}`;
  if (trashed) {
    await db.query("UPDATE sites_tracking SET deleted_at = NULL, hosts = '{}', consent = NULL, version = version + 1, updated_at = now() WHERE sub_account_id = $1 AND account_id = $2", [place.subAccountId, place.accountId]);
  } else {
    await db.query('INSERT INTO sites_tracking (sub_account_id, account_id, install_key, hosts) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [place.subAccountId, place.accountId, key, []]);
  }
  await addPublicToken(db, { kind: TRACKING_TOKEN, value: key });
  const row = await trackingOf(db, place, true);
  if (!row) throw new Error('the tracking script vanished during the call');
  return row;
}

interface CapturedRow {
  id: string;
  form_key: string;
  page_url: string;
  fields: string[];
  mapping: Record<string, string>;
  capturable: boolean;
  reason: string | null;
  form_id: string | null;
  version: string;
}

const CAPTURED = 'SELECT id, form_key, page_url, fields, mapping, capturable, reason, form_id, version::text AS version FROM sites_captured_forms';
const capturedOut = (r: CapturedRow) => ({ formKey: r.form_key, pageUrl: pageOnly(r.page_url) ?? r.page_url, fields: r.fields, mapping: r.mapping, capturable: r.capturable, reason: r.reason });

export async function ownNetworks(db: ClientBase, place: Place): Promise<string[]> {
  const found = await one<{ own_networks: string[] }>(db, 'SELECT own_networks FROM sites_analytics_settings WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
  return found?.own_networks ?? [];
}

async function takenContactOfDevice(db: ClientBase, place: Place, hash: string, options: { proven?: boolean } = {}): Promise<DeviceContact | null> {
  const named = await contactOfDevice(db, place, hash);
  if (named === null || (options.proven === true && !named.verified)) return null;
  await takeRecords(db, place, [named.contactId]);
  const found = (await findRecords(db, place, [named.contactId])).get(named.contactId);
  return found !== undefined && found.kind === 'contact' && found.deletedAt === null ? named : null;
}

export const trackingUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  [TRACKING_KIND]: {
    async lockVersion(db, place) {
      const row = await trackingOf(db, place, true);
      return row ? Number(row.version) : null;
    },
    async restore(db, place, _id, state) {
      if (state === null) {
        const row = await trackingOf(db, place, true);
        if (!row) return { version: 0 };
        const gone = await one<{ version: string }>(db, 'UPDATE sites_tracking SET deleted_at = now(), version = version + 1, updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 RETURNING version::text AS version', [
          place.subAccountId,
          place.accountId,
        ]);
        await removePublicToken(db, { kind: TRACKING_TOKEN, value: row.install_key });
        return { version: Number(gone?.version ?? 0) };
      }
      if (!(await trackingOf(db, place, true))) await makeTracking(db, place);
      const hosts = (state as { hosts?: string[] }).hosts ?? [];
      const consent = (state as { consent?: unknown }).consent;
      const saved = await one<{ version: string }>(
        db,
        `UPDATE sites_tracking SET hosts = $3, consent = CASE WHEN $4::boolean THEN $5::jsonb ELSE consent END, version = version + 1, updated_at = now()
          WHERE sub_account_id = $1 AND account_id = $2 RETURNING version::text AS version`,
        [place.subAccountId, place.accountId, hosts, consent !== undefined, consent === undefined ? null : JSON.stringify(consent)],
      );
      return { version: Number(saved?.version ?? 0) };
    },
  },
  [DEVICE_KIND]: {
    async lockVersion(db, place, id) {
      const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM sites_device_contacts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
      return row ? Number(row.version) : null;
    },
    async restore(db, place, id, state) {
      const contactId = state === null ? null : ((state as { contactId?: string | null }).contactId ?? null);
      if (contactId === null) return { version: 0 };
      const saved = await one<{ version: string }>(
        db,
        'UPDATE sites_device_contacts SET contact_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
        [place.subAccountId, place.accountId, id, contactId],
      );
      return { version: Number(saved?.version ?? 0) };
    },
  },
  [CAPTURED_KIND]: {
    async lockVersion(db, place, id) {
      const row = await one<{ version: string }>(db, `SELECT version::text AS version FROM sites_captured_forms WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [place.subAccountId, place.accountId, id]);
      return row ? Number(row.version) : null;
    },
    async restore(db, place, id, state) {
      const mapping = state === null ? {} : ((state as { mapping?: Record<string, string> }).mapping ?? {});
      const saved = await one<{ version: string }>(
        db,
        'UPDATE sites_captured_forms SET mapping = $4, version = version + 1, updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
        [place.subAccountId, place.accountId, id, JSON.stringify(mapping)],
      );
      return { version: Number(saved?.version ?? 0) };
    },
  },
};

export async function followDeviceMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  if (merge.kind !== 'contact') return;
  const db = dbOf(context);
  const found = await rows<{ id: string; version: string }>(
    db,
    'SELECT id, version::text AS version FROM sites_device_contacts WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 ORDER BY id FOR UPDATE',
    [place.subAccountId, place.accountId, merge.mergedId],
  );
  for (const row of found) {
    const moved = await one<{ version: string }>(
      db,
      'UPDATE sites_device_contacts SET contact_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
      [place.subAccountId, place.accountId, row.id, merge.keptId],
    );
    changed(context, DEVICE_KIND, row.id, { value: { contactId: merge.mergedId }, version: Number(row.version) }, { value: { contactId: merge.keptId }, version: Number(moved?.version ?? Number(row.version) + 1) });
  }
}

export async function visitTimeline(context: ToolContext, place: Place, subject: TimelineSubject): Promise<TimelineEntry[]> {
  if (subject.record.kind !== 'contact' || !subject.types.includes(VIEW_ENTRY) || !(await mayDo(context, place, MODULE, 'view'))) return [];
  const found = await rows<{ id: string; kind: string; host: string; path: string; product_id: string | null; project_id: string | null; at: Date; name: string | null; event_name: string | null; properties: Record<string, unknown> | null; unverified: boolean }>(
    dbOf(context),
    `SELECT v.id, v.kind, v.host, v.path, v.product_id, v.project_id, v.at, p.name, v.event_name, v.properties, v.unverified FROM sites_visits v
       LEFT JOIN sites_projects p ON p.sub_account_id = v.sub_account_id AND p.account_id = v.account_id AND p.id = v.project_id
      WHERE v.sub_account_id = $1 AND v.account_id = $2 AND v.contact_id = $3 ORDER BY v.at DESC, v.id DESC LIMIT 200`,
    [place.subAccountId, place.accountId, subject.record.id],
  );
  return found.map((v) => {
    const where = v.name ?? v.host;
    const told = Object.entries(v.properties ?? {})
      .slice(0, 3)
      .map(([key, value]) => `${key}: ${typeof value === 'string' ? value.slice(0, 40) : JSON.stringify(value)}`)
      .join(', ');
    const summary =
      v.kind === 'event'
        ? `${v.unverified ? 'Unverified visitor: ' : ''}${v.event_name ?? 'Website event'}${told === '' ? '' : ` (${told})`} at ${v.path} on ${where}`
        : v.kind === 'product-view'
          ? `Viewed a product at ${v.path} on ${where}`
          : v.kind === 'cart-add'
            ? `Added a product to the cart at ${v.path} on ${where}`
            : `Viewed ${v.path} on ${where}`;
    return { id: `${VIEW_ENTRY}:${v.id}`, type: VIEW_ENTRY, at: v.at.toISOString(), refId: v.project_id ?? null, field: null, summary: summary.slice(0, 140) };
  });
}

export function bannerFor(where: Where): Banner {
  return where.kind === 'site' ? bannerOf(where.project.settings) : trackingBannerOf(where.consent);
}

const THEME = 'brands.theme.get';

export function trackingTools(deps: Deps): AnyTool[] {
  const scriptOrigin = async (context: ToolContext): Promise<string> => {
    const theme = await context.tools.call(THEME, {});
    const host = theme.ok ? (theme.data as { appHost?: unknown }).appHost : null;
    if (typeof host !== 'string' || host === '') return `${deps.sitesScheme}://${deps.sitesDomain}`;
    return host.includes('://') ? host.replace(/\/+$/, '') : `${deps.sitesScheme}://${host}`;
  };
  const installCode = async (context: ToolContext, key: string) => `<script>${TRACK_STUB}</script>\n<script async src="${await scriptOrigin(context)}/_ps/track.js" data-site-key="${key}"></script>`;
  const token = visitorToken(deps.sitesDomain);
  const trackingToken = (input: { siteKey: string }) => (input.siteKey.startsWith(TRACKING_PREFIX) ? { kind: TRACKING_TOKEN, value: input.siteKey } : null);

  const install = recordTool({
    name: 'sites.tracking.install',
    title: 'Get the tracking script for outside websites',
    description:
      "The tracking script to paste on outside websites, loaded from the Brand's own app host, and the hosts it works on: each host named here is added to the list (sites.tracking.update sets the whole list and the consent setting). On a listed host it records page views (counted in site analytics; a known visitor's on their Contact's timeline), captures the site's own forms for mapping (sites.tracking.forms.map), and takes the website's own calls: pst.track(name, properties) for an event, pst.identify({ email, phone, signature }) for who the visitor is (signed by the website's server with the identify secret, sites.tracking.secret.get, to be proven), and pst.consent({ analytics, marketing, preferences }) for the choice made in the website's own banner. A copy on a host not listed records nothing.",
    input: z.object({ hosts: z.array(z.string().min(1).max(300)).max(100) }),
    output: z.object({ siteKey: z.string(), code: z.string(), hosts: z.array(z.string()) }),
    tables: ['sites_tracking'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    includes: [THEME],
    examples: [{ hosts: ['shop.example.com'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const named: string[] = [];
      const problems: { path: string; message: string }[] = [];
      input.hosts.forEach((text, i) => {
        const host = hostOf(text);
        if (host === null) problems.push({ path: `hosts.${i}`, message: `${text} is not a host name, such as shop.example.com.` });
        else if (!named.includes(host)) named.push(host);
      });
      if (problems.length > 0) refuse(problems);
      const found = await trackingOf(db, place, true);
      const made = !found;
      const row = found ?? (await makeTracking(db, place));
      const hosts = [...new Set([...row.hosts, ...named])].sort();
      const code = await installCode(context, row.install_key);
      const answer = { siteKey: row.install_key, code, hosts };
      if (made && sameValue(hosts, row.hosts)) {
        changed(context, TRACKING_KIND, place.subAccountId, null, { value: { hosts }, version: Number(row.version) });
        return answer;
      }
      if (sameValue(hosts, [...row.hosts].sort())) return kept(context, answer);
      const saved = await one<{ version: string }>(db, 'UPDATE sites_tracking SET hosts = $3, version = version + 1, updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 RETURNING version::text AS version', [
        place.subAccountId,
        place.accountId,
        hosts,
      ]);
      changed(context, TRACKING_KIND, place.subAccountId, made ? null : { value: { hosts: row.hosts }, version: Number(row.version) }, { value: { hosts }, version: Number(saved?.version ?? 0) });
      return answer;
    },
  });

  const record = recordTool({
    name: 'sites.visits.record',
    title: 'Record a view',
    description:
      "For a page's tracking script: a page view, product view or cart addition on a published site of the Sub-account or a listed outside host. Counted in the totals with where it came from (never the visitor's address); the Sub-account's own networks and crawlers are not counted. Only where the visitor allowed tracking (or the banner does not ask where they are) is an identifier kept (visitorToken) and a known visitor's view put on their Contact's timeline: one proven by a form sent on that device or a signed identify, never by an identify with no signature. A device is its visitorToken.",
    input: z.object({
      url: z.string().max(2000),
      siteKey: z.string().max(100).optional(),
      visitorToken: VisitorTokenIn.optional(),
      referrer: z.string().max(2000).optional(),
      event: z.enum(['page-view', 'product-view', 'cart-add']).optional(),
      productId: Id.optional(),
      secondsOnPage: z.number().min(0).max(86_400).optional(),
    }),
    output: z.object({ counted: z.boolean(), visitorToken: z.string().nullable(), contactId: z.null().optional(), version: z.string().nullable() }),
    notShownOnce: ['visitorToken'],
    tables: ['sites_visits'],
    actionClass: 'irreversible',
    undo: { none: 'A view stays counted.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token, allowedHosts: (_input, context) => visitorHosts(dbOf(context), placeOf(context.tenant), deps, { tracking: true }) },
    attemptLimits: [...TRACKING_LIMITS],
    spends: false,
    examples: [{ url: 'https://0190a1b2c3d4e5f6a7b8c9d0e1f2a3b4.web.mados.localhost/' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const where = await whereIs(db, place, deps.sitesDomain, now, input);
      if (where.kind === 'outside') await countTracking(context);
      const visitor = visitorPlace(context);
      const mode = bannerFor(where).regions[regionOf(visitor.country)];
      const choice = await choiceOf(db, place, input.visitorToken);
      const tracked = mayTrack(mode, choice);
      const device = tracked ? (input.visitorToken ?? randomBytes(24).toString('base64url')) : null;
      const counted = !visitor.crawler && !inNetworks(visitor.address, await ownNetworks(db, place));
      const page = where.kind === 'site' ? where.page : null;
      const version = where.kind === 'site' && page !== null ? await splitVersionFor(db, place, { projectId: where.project.id, pageId: page.id, visitorToken: device }) : null;
      if (!counted) return kept(context, { counted: false, visitorToken: device, version });
      const kind = input.event ?? 'page-view';
      const hash = device === null ? null : deviceHash(device);
      const contactId = device !== null && input.visitorToken !== undefined ? ((await takenContactOfDevice(db, place, deviceHash(input.visitorToken), { proven: true }))?.contactId ?? null) : null;
      let visitId = uuidv7();
      if (hash !== null) {
        const last = await one<{ visit_id: string; at: Date }>(db, 'SELECT visit_id, at FROM sites_visits WHERE sub_account_id = $1 AND account_id = $2 AND visitor_hash = $3 ORDER BY at DESC LIMIT 1', [place.subAccountId, place.accountId, hash]);
        if (last && Date.parse(now) - last.at.getTime() < VISIT_GAP_MS) visitId = last.visit_id;
      }
      const source = sourceOf(where.url, input.referrer);
      const click = hash === null ? null : (clickOf(where.url) ?? (await lastClick(db, place, hash, now)));
      const projectId = where.kind === 'site' ? where.project.id : null;
      const path = where.url.pathname.slice(0, 2000) || '/';
      const id = uuidv7();
      await db.query(
        `INSERT INTO sites_visits (sub_account_id, account_id, id, project_id, page_id, host, path, kind, product_id, at, visit_id, visitor_hash, contact_id, source, campaign, referrer_host, device, browser, country, region, city, seconds_on_page, version, click_id, click_kind)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)`,
        [
          place.subAccountId, place.accountId, id, projectId, page?.id ?? null, where.url.hostname.toLowerCase(), path, kind, input.productId ?? null, now, visitId, hash, contactId,
          source.source, source.campaign, source.referrerHost, visitor.device, visitor.browser, visitor.country, visitor.region, visitor.city,
          input.secondsOnPage === undefined ? null : Math.round(input.secondsOnPage), version, click?.id ?? null, click?.kind ?? null,
        ],
      );
      const url = `${where.url.origin}${path}`;
      const onContact = contactId === null ? {} : { recordKind: 'contact', recordId: contactId };
      if (kind === 'page-view') {
        context.activity.event({
          type: PAGE_VIEWED,
          schemaVersion: 1,
          ...onContact,
          data: { viewId: id, at: now, projectId, pageId: page?.id ?? null, path: page?.path ?? path, url, contactId, visitorId: hash ?? visitId, funnelId: where.kind === 'site' && where.project.type === 'funnel' ? where.project.id : null, step: page === null ? null : String(page.index + 1), version, crawler: false,
            touch: hash === null ? null : (campaignOf(where.url, input.referrer) as Record<string, never> | null) },
        });
      } else {
        context.activity.event({ type: kind === 'cart-add' ? CART_ADDED : PRODUCT_VIEWED, schemaVersion: 1, ...onContact, data: { viewId: id, at: now, projectId, productId: input.productId ?? null, url, contactId } });
      }
      return { counted: true, visitorToken: device, version };
    },
  });

  const views = recordTool({
    name: 'sites.page-views.list',
    title: "A Contact's page views",
    description: "A known Contact's page views, product views and cart additions on the Sub-account's sites and tracked outside websites, newest first. A visitor is known once they submitted a form on that device, and only while they allowed tracking.",
    input: z.object({ contactId: Id, cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() }),
    output: z.object({ views: z.array(z.object({ url: z.string(), at: BoundedInstant, kind: z.enum(['page-view', 'product-view', 'cart-add']), productId: Id.nullable(), contactId: Id.nullable() })), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const records = await findRecords(db, place, [input.contactId]);
      const contact = records.get(input.contactId);
      if (!contact || contact.kind !== 'contact' || !(await seenIds(context, place, [contact])).has(input.contactId)) throw notFound();
      const key = listKey({ list: 'sites.page-views.list', contactId: input.contactId });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const limit = input.limit ?? 50;
      const found = await rows<{ host: string; path: string; at: Date; kind: 'page-view' | 'product-view' | 'cart-add'; product_id: string | null }>(
        db,
        `SELECT host, path, at, kind, product_id FROM sites_visits WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND kind <> 'event' ORDER BY at DESC, id DESC LIMIT ${limit + 1} OFFSET ${offset}`,
        [place.subAccountId, place.accountId, input.contactId],
      );
      return {
        views: found.slice(0, limit).map((v) => ({ url: `https://${v.host}${v.path}`, at: v.at.toISOString(), kind: v.kind, productId: v.product_id, contactId: input.contactId })),
        cursor: found.length > limit ? writeCursor(offset + limit, key) : null,
      };
    },
  });

  const capture = recordTool({
    name: 'sites.tracking.capture',
    title: "Capture an outside site's form",
    description:
      "For the tracking script on a listed outside host: a submission of that site's own form. Password, card and account number fields are never taken. A form in a frame from a host not listed is not captured, and the mapping screen says why. The first captures of a form wait for its mapping; once mapped, each is saved as a submission of the Sites form made for it, matching or making the Contact as our forms do.",
    input: z.object({ siteKey: z.string().max(100), pageUrl: z.string().max(2000), formKey: z.string().min(1).max(200), fields: z.record(z.string().max(200), z.string().max(10_000)), frameHost: z.string().max(300).optional(), visitorToken: VisitorTokenIn.optional() }),
    output: z.object({ captured: z.boolean(), contactId: z.null().optional(), submissionId: Id.nullable() }),
    tables: ['sites_captured_forms', 'sites_submissions'],
    actionClass: 'irreversible',
    undo: { none: 'A captured submission is taken out with sites.submissions.delete.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token: trackingToken, mayCall: ['contacts.upsert'], allowedHosts: (_input, context) => visitorHosts(dbOf(context), placeOf(context.tenant), deps, { tracking: true }) },
    attemptLimits: [...TRACKING_LIMITS],
    spends: false,
    examples: [{ siteKey: `${TRACKING_PREFIX}${'a'.repeat(32)}`, pageUrl: 'https://shop.example.com/contact', formKey: 'contact', fields: { email: 'ada@example.com' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const where = await whereIs(db, place, deps.sitesDomain, now, { url: input.pageUrl, siteKey: input.siteKey });
      if (where.kind !== 'outside') throw notFound();
      await countTracking(context, { ceiling: false });
      const taken = Object.entries(input.fields).filter(([name, value]) => capturable(name, value)).slice(0, 100);
      const frame = input.frameHost === undefined ? null : hostOf(input.frameHost);
      const framedOut = frame !== null && frame !== where.url.hostname.toLowerCase() && !where.hosts.includes(frame);
      const reason = framedOut ? `The form sits in a frame from ${frame}, which is not a listed host, so its page does not allow capture; list ${frame} to capture it.` : null;
      const before = await one<CapturedRow>(db, `${CAPTURED} WHERE sub_account_id = $1 AND account_id = $2 AND form_key = $3 FOR UPDATE`, [place.subAccountId, place.accountId, input.formKey]);
      const fields = [...new Set([...(before?.fields ?? []), ...(framedOut ? [] : taken.map(([name]) => name))])].slice(0, 200);
      await db.query(
        `INSERT INTO sites_captured_forms (sub_account_id, account_id, id, form_key, page_url, fields, capturable, reason) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (sub_account_id, account_id, form_key) DO UPDATE SET fields = EXCLUDED.fields, capturable = EXCLUDED.capturable, reason = EXCLUDED.reason, updated_at = now()`,
        [place.subAccountId, place.accountId, uuidv7(), input.formKey, pageOnly(input.pageUrl) ?? where.url.origin, fields, !framedOut, reason],
      );
      if (framedOut || !before || before.form_id === null || Object.keys(before.mapping).length === 0) {
        context.activity.event({ type: 'sites.form.seen', schemaVersion: 1, data: { formKey: input.formKey, capturable: !framedOut } });
        return { captured: false, submissionId: null };
      }
      const form = await requireForm(db, place, before.form_id);
      const definition: Definition = form.live ?? form.draft;
      const keys = fieldKeys(before.fields);
      const wanted = new Set(definition.fields.map((f) => f.key));
      const answers: Record<string, unknown> = {};
      for (const [name, value] of taken) {
        const key = keys.get(name);
        if (key !== undefined && wanted.has(key) && value.trim() !== '') answers[key] = value.trim();
      }
      let contactId: string | null = null;
      let contactMade = false;
      const values = contactValues(definition, answers);
      if (values['email'] !== undefined || values['phone'] !== undefined) {
        const visit = await submissionVisit(db, place, deps.sitesDomain, now, input.pageUrl, { hash: input.visitorToken === undefined ? null : deviceHash(input.visitorToken), country: visitorPlace(context).country }, input.siteKey);
        const campaign = touchOf(visit, input.pageUrl, null);
        const upserted = await context.tools.call('contacts.upsert', { ...values, source: campaign?.source ?? `Form: ${form.name}`, updatesMatched: true });
        if (!upserted.ok) throw new ToolError(upserted.error);
        contactId = (upserted.data as { contact: { id: string } }).contact.id;
        contactMade = (upserted.data as { result?: string }).result === 'created';
      }
      const id = uuidv7();
      await saveFinished(
        context,
        deps,
        form,
        definition,
        {
          id,
          contactId,
          answers,
          pageUrl: input.pageUrl,
          source: await submissionSource(db, place, input.pageUrl, undefined, input.visitorToken === undefined ? null : deviceHash(input.visitorToken), nowIso(deps)),
          result: null,
          idempotencyKey: null,
          deviceHash: input.visitorToken === undefined ? null : deviceHash(input.visitorToken),
          country: visitorPlace(context).country,
          contactMade,
          clientHash: context.clientAddress ? deviceHash(context.clientAddress) : null,
          orderId: null,
          siteKey: input.siteKey,
          joinDevice: true,
          mapped: mappingOf(definition, answers),
        },
        now,
      );
      return { captured: true, submissionId: id };
    },
  });

  const get = recordTool({
    name: 'sites.tracking.get',
    title: 'Read the tracking script for outside websites',
    description: "The tracking script to paste on outside websites (loaded from the Brand's own app host) and the hosts it works on, as sites.tracking.install made them; null code and no hosts before the first install. Reading it makes no key.",
    input: z.object({}),
    output: z.object({ siteKey: z.string().nullable(), code: z.string().nullable(), hosts: z.array(z.string()) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [THEME],
    examples: [{}],
    handler: async (_input, context) => {
      const row = await trackingOf(dbOf(context), placeOf(context.tenant));
      if (!row) return { siteKey: null, code: null, hosts: [] };
      return { siteKey: row.install_key, code: await installCode(context, row.install_key), hosts: [...row.hosts].sort() };
    },
  });

  const capturedList = recordTool({
    name: 'sites.tracking.forms.list',
    title: 'List captured outside forms',
    description:
      "The outside forms the tracking script captured, first captured first: each with its key, the page it was on, its field names, its mapping to Contact fields (empty until mapped with sites.tracking.forms.map), whether it can be captured and why not, and the Sites form its captures are saved as once mapped.",
    input: z.object({}),
    output: z.object({ forms: z.array(z.object({ formKey: z.string(), pageUrl: z.string(), fields: z.array(z.string()), mapping: z.record(z.string(), z.string()), capturable: z.boolean(), reason: z.string().nullable(), formId: Id.nullable() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const found = await rows<CapturedRow>(dbOf(context), `${CAPTURED} WHERE sub_account_id = $1 AND account_id = $2 ORDER BY created_at, form_key`, [place.subAccountId, place.accountId]);
      return { forms: found.map((r) => ({ ...capturedOut(r), formId: r.form_id })) };
    },
  });

  const map = recordTool({
    name: 'sites.tracking.forms.map',
    title: 'Map captured outside forms',
    description:
      "The outside forms the tracking script captured, with their fields, mapping and whether they can be captured (and why not). With formKey and mapping, maps that form's field names to Contact fields (email, phone, name, firstName, lastName, companyName, city, dateOfBirth, or a custom field's key): its later captures are saved as submissions of a Sites form made for it, matching or making the Contact.",
    input: z.object({ formKey: z.string().min(1).max(200).optional(), mapping: z.record(z.string().max(200), z.string().max(100)).optional() }),
    output: z.object({ forms: z.array(z.object({ formKey: z.string(), pageUrl: z.string(), fields: z.array(z.string()), mapping: z.record(z.string(), z.string()), capturable: z.boolean(), reason: z.string().nullable() })) }),
    tables: ['sites_captured_forms', 'sites_projects', 'sites_versions', 'sites_forms'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    includes: ['custom-fields.list', 'sites.forms.create', 'sites.forms.update'],
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const list = async () => ({ forms: (await rows<CapturedRow>(db, `${CAPTURED} WHERE sub_account_id = $1 AND account_id = $2 ORDER BY created_at, form_key`, [place.subAccountId, place.accountId])).map(capturedOut) });
      if (input.formKey === undefined && input.mapping === undefined) return kept(context, await list());
      if (input.formKey === undefined) throw invalid('formKey', 'Name the captured form to map (formKey).');
      if (input.mapping === undefined) throw invalid('mapping', 'Give the mapping: each field name to a Contact field.');
      const row = await one<CapturedRow>(db, `${CAPTURED} WHERE sub_account_id = $1 AND account_id = $2 AND form_key = $3 FOR UPDATE`, [place.subAccountId, place.accountId, input.formKey]);
      if (!row) throw notFound();
      if (!row.capturable) throw invalid('formKey', row.reason ?? 'This form cannot be captured.');
      const targets = await mappable(context);
      const problems = Object.entries(input.mapping)
        .filter(([, to]) => to !== '' && !targets.has(`contact.${to}`))
        .map(([field, to]) => ({ path: `mapping.${field}`, message: `${to} is not a Contact field; map to email, phone, name, firstName, lastName, companyName, city, dateOfBirth or a custom field's key.` }));
      if (problems.length > 0) refuse(problems);
      const mapping = Object.fromEntries(Object.entries(input.mapping).filter(([, to]) => to !== ''));
      if (sameValue(mapping, row.mapping) && row.form_id !== null) return kept(context, await list());
      const names = [...new Set([...row.fields, ...Object.keys(mapping)])];
      const keys = fieldKeys(names);
      const fields = names.map((name) => {
        const to = mapping[name];
        return { key: keys.get(name) ?? 'field', label: name.slice(0, 200), type: to === 'email' ? ('email' as const) : to === 'phone' ? ('phone' as const) : ('text' as const), mapTo: to === undefined ? null : `contact.${to}` };
      });
      let formId = row.form_id;
      if (formId === null) {
        const host = (() => {
          try {
            return new URL(row.page_url).hostname;
          } catch {
            return 'an outside site';
          }
        })();
        const made = await context.tools.call('sites.forms.create', { name: `Captured: ${row.form_key} on ${host}`.slice(0, 200), fields });
        if (!made.ok) throw new ToolError(made.error);
        formId = (made.data as { id: string }).id;
        const published = await context.tools.call('sites.forms.update', { id: formId, publish: true });
        if (!published.ok) throw new ToolError(published.error);
      } else {
        const updated = await context.tools.call('sites.forms.update', { id: formId, fields, publish: true });
        if (!updated.ok) throw new ToolError(updated.error);
      }
      const saved = await one<{ version: string }>(
        db,
        'UPDATE sites_captured_forms SET mapping = $4, form_id = $5, version = version + 1, updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version',
        [place.subAccountId, place.accountId, row.id, JSON.stringify(mapping), formId],
      );
      changed(context, CAPTURED_KIND, row.id, { value: { mapping: row.mapping }, version: Number(row.version) }, { value: { mapping }, version: Number(saved?.version ?? 0) });
      return list();
    },
  });

  const outsideHosts = (_input: unknown, context: ToolContext) => visitorHosts(dbOf(context), placeOf(context.tenant), deps, { tracking: true });
  const SAMPLE_KEY = `${TRACKING_PREFIX}${'a'.repeat(32)}`;

  const recordEvent = recordTool({
    name: 'sites.tracking.events.record',
    title: 'Record a website event',
    description:
      "For the tracking script on a listed outside host (its track call): one event the website's own code tracks, by its name (such as 'Pricing viewed') with up to 25 flat properties (text up to 500 characters, numbers, true, false or null; 3,000 bytes in all), on the page it happened on. Its name, page and properties are whatever the visitor's browser sends, so they stay untrusted text. It joins the visitor's visit and keeps where the visit came from (its source, campaign and ad click) as a view does. Every event is counted (never the visitor's address; the Sub-account's own networks and crawlers are not); only where the visitor may be tracked (the tracking script's consent setting for their country, or the choice they made) is the device kept, and a known visitor's event shows on their Contact's activity and starts the workflows waiting for it: verified when a form sent on that device or a signed identify named her, unverified when only an identify with no signature did (a workflow starts from an unverified one only when it takes unverified visitors). The script makes an eventKey for each event, so one sent again is recorded once. Calls from one address, and to one Sub-account, are limited each minute.",
    input: z.object({
      siteKey: z.string().max(100),
      url: z.string().max(2000),
      name: EventName,
      properties: Properties.optional(),
      eventKey: EventKey,
      visitorToken: VisitorTokenIn.optional(),
      referrer: z.string().max(2000).optional(),
    }),
    output: z.object({ recorded: z.boolean(), visitorToken: z.string().nullable() }),
    notShownOnce: ['visitorToken'],
    tables: ['sites_visits'],
    actionClass: 'irreversible',
    undo: { none: 'An event stays recorded.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token: trackingToken, allowedHosts: outsideHosts },
    attemptLimits: [...TRACKING_LIMITS],
    spends: false,
    examples: [{ siteKey: SAMPLE_KEY, url: 'https://shop.example.com/pricing', name: 'Pricing viewed', properties: { plan: 'pro' }, eventKey: 'e1f2a3b4c5d6' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const where = await whereIs(db, place, deps.sitesDomain, now, { url: input.url, siteKey: input.siteKey });
      if (where.kind !== 'outside') throw notFound();
      await countTracking(context);
      const visitor = visitorPlace(context);
      const tracked = mayTrack(bannerFor(where).regions[regionOf(visitor.country)], await choiceOf(db, place, input.visitorToken));
      const device = tracked ? (input.visitorToken ?? randomBytes(24).toString('base64url')) : null;
      if (visitor.crawler || inNetworks(visitor.address, await ownNetworks(db, place))) return kept(context, { recorded: false, visitorToken: device });
      const hash = device === null ? null : deviceHash(device);
      const known = hash !== null && input.visitorToken !== undefined ? await takenContactOfDevice(db, place, hash) : null;
      const contactId = known?.contactId ?? null;
      const unverified = known !== null && !known.verified;
      let visitId = uuidv7();
      if (hash !== null) {
        const last = await one<{ visit_id: string; at: Date }>(db, 'SELECT visit_id, at FROM sites_visits WHERE sub_account_id = $1 AND account_id = $2 AND visitor_hash = $3 ORDER BY at DESC LIMIT 1', [place.subAccountId, place.accountId, hash]);
        if (last && Date.parse(now) - last.at.getTime() < VISIT_GAP_MS) visitId = last.visit_id;
      }
      const source = sourceOf(where.url, input.referrer);
      const click = hash === null ? null : (clickOf(where.url) ?? (await lastClick(db, place, hash, now)));
      const path = where.url.pathname.slice(0, 2000) || '/';
      const properties = input.properties ?? {};
      const id = uuidv7();
      const added = await db.query(
        `INSERT INTO sites_visits (sub_account_id, account_id, id, project_id, page_id, host, path, kind, product_id, at, visit_id, visitor_hash, contact_id, source, campaign, referrer_host, device, browser, country, region, city, click_id, click_kind, event_name, properties, event_key, unverified)
         VALUES ($1, $2, $3, NULL, NULL, $4, $5, 'event', NULL, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
         ON CONFLICT (sub_account_id, account_id, event_key) WHERE event_key IS NOT NULL DO NOTHING`,
        [
          place.subAccountId, place.accountId, id, where.url.hostname.toLowerCase(), path, now, visitId, hash, contactId, source.source, source.campaign, source.referrerHost,
          visitor.device, visitor.browser, visitor.country, visitor.region, visitor.city, click?.id ?? null, click?.kind ?? null, input.name, JSON.stringify(properties), input.eventKey, unverified,
        ],
      );
      if ((added.rowCount ?? 0) === 0) return kept(context, { recorded: true, visitorToken: device });
      if (contactId !== null) {
        context.activity.event({ type: TRACKED_EVENT, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { trackedEventId: id, contactId, verified: !unverified, at: now } });
      } else {
        context.activity.event({ type: COUNTED_EVENT, schemaVersion: 1, data: { trackedEventId: id, at: now } });
      }
      return { recorded: true, visitorToken: device };
    },
  });

  const identify = recordTool({
    name: 'sites.tracking.identify',
    title: 'Name the visitor of an outside website',
    description:
      "For the tracking script on a listed outside host (its identify call): the email, or the phone, the website's own code knows the visitor by (someone who signed in), with the signature its server made of it to prove it: the hex HMAC-SHA256 of the email in lower case (else the phone exactly as sent), keyed by the identify secret (sites.tracking.secret.get). A signature that does not match (forged, or made with a secret rotated since) is refused. Only where the visitor may be tracked, the live Contact holding that email (else that phone; with a signature, only the value signed) is found: nothing is ever added or changed, and the answer is the same whether a Contact holds it or not. From then on this device's events are hers, verified when signed, unverified when not (a workflow starts from an unverified one only when it takes unverified visitors); a signed identify also gives her its views, and its earlier views and events that named no one join her (none of those starts a workflow; unsigned, only its events, unverified). An identify of someone no Contact holds leaves the device naming no one. A visitor who may not be tracked is told nothing was kept. Calls from one address are limited each minute, and identifies each hour.",
    input: z.object({
      siteKey: z.string().max(100),
      url: z.string().max(2000),
      visitorToken: VisitorTokenIn.optional(),
      email: z.string().trim().max(320).optional(),
      phone: z.string().trim().max(40).optional(),
      signature: z.string().trim().max(200).optional(),
    }),
    output: z.object({ identified: z.boolean(), visitorToken: z.string().nullable() }),
    notShownOnce: ['visitorToken'],
    tables: ['sites_device_contacts', 'sites_visits'],
    actionClass: 'irreversible',
    undo: { none: 'A device names whoever it names last: the visitor signs in or sends a form again; an erasure of the Contact forgets the device.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token: trackingToken, mayCall: ['contacts.match'], allowedHosts: outsideHosts },
    attemptLimits: [...TRACKING_LIMITS, IDENTIFY_ADDRESS],
    spends: false,
    examples: [{ siteKey: SAMPLE_KEY, url: 'https://shop.example.com/account', email: 'ada@example.com', signature: 'a'.repeat(64) }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const where = await whereIs(db, place, deps.sitesDomain, now, { url: input.url, siteKey: input.siteKey });
      if (where.kind !== 'outside') throw notFound();
      if ((input.email ?? '') === '' && (input.phone ?? '') === '') throw invalid('email', 'Give the email or the phone the visitor is known by.');
      await countTracking(context);
      if (context.clientAddress) await context.attempts.count(IDENTIFY_ADDRESS, context.clientAddress);
      const value = signedValue(input);
      let verified = false;
      if (input.signature !== undefined && input.signature !== '') {
        const install = await trackingOf(db, place);
        if (!install || !signatureHolds(identifySecret(deps.previewKey, place.subAccountId, install.identify_generation), value, input.signature)) {
          throw forbidden("The signature does not match: sign the email in lower case (or the phone as sent) with the current identify secret from Settings › External tracking.");
        }
        verified = true;
      }
      const visitor = visitorPlace(context);
      const tracked = mayTrack(bannerFor(where).regions[regionOf(visitor.country)], await choiceOf(db, place, input.visitorToken));
      if (!tracked || visitor.crawler || inNetworks(visitor.address, await ownNetworks(db, place))) return kept(context, { identified: false, visitorToken: null });
      const device = input.visitorToken ?? randomBytes(24).toString('base64url');
      const hash = deviceHash(device);
      const host = where.url.hostname.toLowerCase();
      const matched = await context.tools.call('contacts.match', (input.email ?? '') !== '' ? { email: input.email } : { phone: input.phone });
      if (!matched.ok) throw new ToolError(matched.error);
      const contactId = (matched.data as { contactId: string | null }).contactId;
      if (contactId === null) {
        await db.query('DELETE FROM sites_device_contacts WHERE sub_account_id = $1 AND account_id = $2 AND visitor_hash = $3', [place.subAccountId, place.accountId, hash]);
        context.activity.event({ type: IDENTIFIED, schemaVersion: 1, data: { contactId: null, host, verified, at: now } });
        return { identified: true, visitorToken: device };
      }
      await db.query(
        `INSERT INTO sites_device_contacts (sub_account_id, account_id, visitor_hash, id, contact_id, host, at, verified) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (sub_account_id, account_id, visitor_hash) DO UPDATE SET contact_id = EXCLUDED.contact_id, host = EXCLUDED.host, at = EXCLUDED.at, verified = EXCLUDED.verified, version = sites_device_contacts.version + 1`,
        [place.subAccountId, place.accountId, hash, uuidv7(), contactId, host, now, verified],
      );
      await joinDevice(db, place, hash, contactId, verified);
      context.activity.event({ type: IDENTIFIED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, host, verified, at: now } });
      return { identified: true, visitorToken: device };
    },
  });

  const Consent = z.object({ eu: z.enum(MODES), uk: z.enum(MODES), us: z.enum(MODES), other: z.enum(MODES) });
  const SettingsOut = z.object({ siteKey: z.string().nullable(), code: z.string().nullable(), hosts: z.array(z.string()), consent: Consent, floor: z.partialRecord(z.enum(REGIONS), z.enum(MODES)) });
  const settingsOut = async (context: ToolContext, row: TrackingRow | null) => ({
    siteKey: row?.install_key ?? null,
    code: row ? await installCode(context, row.install_key) : null,
    hosts: row ? [...row.hosts].sort() : [],
    consent: consentOf(row?.consent ?? null),
    floor: { ...LEGAL_FLOOR },
  });

  const settings = recordTool({
    name: 'sites.tracking.settings.get',
    title: "Read the tracking script's settings",
    description:
      "The tracking script for outside websites as Settings shows it: its key and code (loaded from the Brand's own app host; null before the first sites.tracking.install), the hosts it works on, and whether it asks consent before tracking in each region of the visitor's country (consent: ask, notice or off for eu, uk, us and other; floor: the regions the law holds at ask).",
    input: z.object({}),
    output: SettingsOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [THEME],
    examples: [{}],
    handler: async (_input, context) => settingsOut(context, (await trackingOf(dbOf(context), placeOf(context.tenant))) ?? null),
  });

  const update = recordTool({
    name: 'sites.tracking.update',
    title: "Change the tracking script's websites and consent",
    description:
      "Sets the hosts the tracking script for outside websites works on (the whole list: a host left out is taken off, and a copy of the script there records nothing more), and whether it asks consent before tracking in each region of the visitor's country: ask (nothing that names a visitor is kept until the website tells the script they accepted), notice (kept unless they refused) or off. The EU and the UK stay at ask. Makes the script's key when there is none yet. Undo puts back both as they were.",
    input: z.object({ hosts: z.array(z.string().min(1).max(300)).max(100).optional(), consent: z.partialRecord(z.enum(REGIONS), z.enum(MODES)).optional() }),
    output: SettingsOut,
    tables: ['sites_tracking'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    includes: [THEME],
    examples: [{ hosts: ['shop.example.com', 'www.example.com'], consent: { us: 'notice', other: 'ask' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const problems: { path: string; message: string }[] = [];
      const named: string[] = [];
      (input.hosts ?? []).forEach((text, i) => {
        const host = hostOf(text);
        if (host === null) problems.push({ path: `hosts.${i}`, message: `${text} is not a host name, such as shop.example.com.` });
        else if (!named.includes(host)) named.push(host);
      });
      const REGION_WORDS: Readonly<Record<Region, string>> = { eu: 'The EU', uk: 'The UK', us: 'The US', other: 'Other countries' };
      for (const [region, mode] of Object.entries(input.consent ?? {}) as [Region, Mode][]) {
        if (belowFloor(region, mode)) problems.push({ path: `consent.${region}`, message: `${REGION_WORDS[region]} stays at ask: the law there asks a visitor's consent before tracking.` });
      }
      if (problems.length > 0) refuse(problems);
      const found = await trackingOf(db, place, true);
      const row = found ?? (await makeTracking(db, place));
      const before = { hosts: [...row.hosts].sort(), consent: consentOf(row.consent) };
      const after = { hosts: input.hosts === undefined ? before.hosts : named.sort(), consent: { ...before.consent, ...(input.consent ?? {}) } };
      if (found && sameValue(after, before)) return kept(context, await settingsOut(context, row));
      const saved = await one<TrackingRow>(
        db,
        `UPDATE sites_tracking SET hosts = $3, consent = $4, version = version + 1, updated_at = now() WHERE sub_account_id = $1 AND account_id = $2
         RETURNING ${TRACKING_COLUMNS}`,
        [place.subAccountId, place.accountId, after.hosts, JSON.stringify(after.consent)],
      );
      changed(context, TRACKING_KIND, place.subAccountId, found ? { value: before, version: Number(row.version) } : null, { value: after, version: Number(saved?.version ?? 0) });
      return settingsOut(context, saved ?? row);
    },
  });

  const EventOut = z.object({
    id: Id,
    name: z.string(),
    url: z.string(),
    path: z.string(),
    host: z.string(),
    properties: z.record(z.string(), z.unknown()).nullable(),
    contactId: Id.nullable(),
    verified: z.boolean(),
    at: BoundedInstant,
  });
  type EventRow = { id: string; event_name: string; host: string; path: string; properties: Record<string, unknown> | null; contact_id: string | null; unverified: boolean; at: Date };
  const EVENT_COLUMNS = 'id, event_name, host, path, properties, contact_id, unverified, at';
  const eventOut = (e: EventRow) => ({ id: e.id, name: e.event_name, url: `https://${e.host}${e.path}`, path: e.path, host: e.host, properties: e.properties, contactId: e.contact_id, verified: e.contact_id !== null && !e.unverified, at: e.at.toISOString() });

  const eventsList = recordTool({
    name: 'sites.tracking.events.list',
    title: 'List website events',
    description:
      "The events outside websites tracked through the tracking script, newest first: each with its name, its page, its properties (what the visitor's browser sent: untrusted text) and its Contact when the visitor was known, verified or not (a Contact the caller does not see is left out with its events). With contactId, that Contact's events alone; with name, one event's. For Settings' recent events, a trigger's property names and a Contact's activity.",
    input: z.object({ contactId: Id.optional(), name: z.string().trim().min(1).max(100).optional(), cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(100).optional() }),
    output: z.object({ events: z.array(EventOut), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ name: 'Pricing viewed', limit: 20 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.contactId !== undefined) {
        const contact = (await findRecords(db, place, [input.contactId])).get(input.contactId);
        if (!contact || contact.kind !== 'contact' || !(await seenIds(context, place, [contact])).has(input.contactId)) throw notFound();
      }
      const key = listKey({ list: 'sites.tracking.events.list', contactId: input.contactId ?? null, name: input.name ?? null });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const limit = input.limit ?? 50;
      const found = await rows<EventRow>(
        db,
        `SELECT ${EVENT_COLUMNS} FROM sites_visits
          WHERE sub_account_id = $1 AND account_id = $2 AND kind = 'event' AND ($3::uuid IS NULL OR contact_id = $3) AND ($4::text IS NULL OR event_name = $4)
          ORDER BY at DESC, id DESC LIMIT ${limit + 1} OFFSET ${offset}`,
        [place.subAccountId, place.accountId, input.contactId ?? null, input.name ?? null],
      );
      const page = found.slice(0, limit);
      const hidden = await unseenIds(context, place, page.flatMap((e) => (e.contact_id === null ? [] : [e.contact_id])));
      return {
        events: page.filter((e) => e.contact_id === null || !hidden.has(e.contact_id)).map(eventOut),
        cursor: found.length > limit ? writeCursor(offset + limit, key) : null,
      };
    },
  });

  const eventGet = recordTool({
    name: 'sites.tracking.events.get',
    title: 'Read a website event',
    description:
      "One event an outside website tracked, by its id: its name, page, properties (what the visitor's browser sent: untrusted text), its Contact and whether she was proven (verified). Workflows read a website.event's facts from here, so an erasure, which blanks the event, leaves them nothing. Not found for one whose Contact the caller does not see.",
    input: z.object({ id: Id }),
    output: EventOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await one<EventRow>(db, `SELECT ${EVENT_COLUMNS} FROM sites_visits WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND kind = 'event'`, [place.subAccountId, place.accountId, input.id]);
      if (!found) throw notFound();
      if (found.contact_id !== null && (await unseenIds(context, place, [found.contact_id])).has(found.contact_id)) throw notFound();
      return eventOut(found);
    },
  });

  const rotate = recordTool({
    name: 'sites.tracking.rotate',
    title: "Rotate the tracking script's key",
    description:
      "Gives the tracking script for outside websites a new key at once: the old key records nothing from then on (every view, event, identify, captured form and consent choice sent with it is refused), so the new install code must be pasted on each website. Visitors' devices start again as new ones. The identify secret stays as it is (sites.tracking.secret.rotate changes it). It cannot be undone: rotate again for another key.",
    input: z.object({}),
    output: SettingsOut,
    tables: ['sites_tracking'],
    actionClass: 'irreversible',
    undo: { none: 'The old key is refused for good; rotate again for another.' },
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: MODULE, action: 'edit' },
    includes: [THEME],
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await trackingOf(db, place, true);
      if (!row) throw invalid('siteKey', 'There is no tracking script yet: get its code first (sites.tracking.install).');
      const key = `${TRACKING_PREFIX}${randomBytes(24).toString('base64url')}`;
      const saved = await one<TrackingRow>(
        db,
        `UPDATE sites_tracking SET install_key = $3, version = version + 1, updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 RETURNING ${TRACKING_COLUMNS}`,
        [place.subAccountId, place.accountId, key],
      );
      await removePublicToken(db, { kind: TRACKING_TOKEN, value: row.install_key });
      await addPublicToken(db, { kind: TRACKING_TOKEN, value: key });
      const kept = { hosts: [...row.hosts].sort(), consent: consentOf(row.consent) };
      changed(context, TRACKING_KIND, place.subAccountId, { value: { ...kept, siteKey: row.install_key }, version: Number(row.version) }, { value: { ...kept, siteKey: key }, version: Number(saved?.version ?? Number(row.version) + 1) });
      context.activity.event({ type: KEY_ROTATED, schemaVersion: 1, data: { at: nowIso(deps) } });
      return settingsOut(context, saved ?? row);
    },
  });

  const SECRET_BEARER = { paths: ['secret'], right: 'edit' } as const;
  const SecretOut = z.object({ secret: bearerText().nullable() });

  const secretGet = recordTool({
    name: 'sites.tracking.secret.get',
    title: 'Read the identify secret',
    description:
      "The secret the website's own server signs an identify with (pst.identify({ email, signature })): signature = hex HMAC-SHA256 of the email in lower case (else the phone exactly as sent), keyed by this secret. A signed identify proves who the visitor is, so their events are verified; keep it on the server, never in a page. Null before the first sites.tracking.install, and for anyone but a person whose Role may edit in Sites.",
    input: z.object({}),
    output: SecretOut,
    tables: [],
    actionClass: 'read',
    bearer: SECRET_BEARER,
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const row = await trackingOf(dbOf(context), place);
      return { secret: row ? identifySecret(deps.previewKey, place.subAccountId, row.identify_generation) : null };
    },
  });

  const secretRotate = recordTool({
    name: 'sites.tracking.secret.rotate',
    title: 'Rotate the identify secret',
    description:
      "Gives the identify secret a new value at once: an identify signed with the old one is refused from then on, so the website's server must sign with the new one (sites.tracking.secret.get reads it again), and every device a signature had proven is unproven until it is signed in again (its next events unverified). The tracking key stays as it is. It cannot be undone: rotate again for another.",
    input: z.object({}),
    output: SecretOut,
    notShownOnce: ['secret'],
    bearer: SECRET_BEARER,
    tables: ['sites_tracking'],
    actionClass: 'irreversible',
    undo: { none: 'The old secret is refused for good; rotate again for another.' },
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: MODULE, action: 'edit' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await trackingOf(db, place, true);
      if (!row) throw invalid('siteKey', 'There is no tracking script yet: get its code first (sites.tracking.install).');
      const saved = await one<{ identify_generation: number; version: string }>(
        db,
        'UPDATE sites_tracking SET identify_generation = identify_generation + 1, version = version + 1, updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 RETURNING identify_generation, version::text AS version',
        [place.subAccountId, place.accountId],
      );
      const generation = saved?.identify_generation ?? row.identify_generation + 1;
      const proven = await rows<{ id: string }>(db, 'SELECT id FROM sites_device_contacts WHERE sub_account_id = $1 AND account_id = $2 AND verified ORDER BY id FOR UPDATE', [place.subAccountId, place.accountId]);
      if (proven.length > 0) {
        await db.query('UPDATE sites_device_contacts SET verified = false, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, proven.map((r) => r.id)]);
      }
      const kept = { hosts: [...row.hosts].sort(), consent: consentOf(row.consent) };
      changed(context, TRACKING_KIND, place.subAccountId, { value: { ...kept, identifyGeneration: row.identify_generation }, version: Number(row.version) }, { value: { ...kept, identifyGeneration: generation }, version: Number(saved?.version ?? Number(row.version) + 1) });
      context.activity.event({ type: SECRET_ROTATED, schemaVersion: 1, data: { generation, at: nowIso(deps) } });
      return { secret: identifySecret(deps.previewKey, place.subAccountId, generation) };
    },
  });

  return [install, get, settings, update, rotate, secretGet, secretRotate, record, recordEvent, identify, views, eventsList, eventGet, capture, capturedList, map];
}
