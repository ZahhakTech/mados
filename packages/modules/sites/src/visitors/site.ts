// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { forbidden, notFound, one, type Place } from '@mados/record-core';
import type { PublicToken } from '@mados/tools';
import type { ClientBase } from 'pg';
import { siteOf, type Files } from '../format.ts';
import { loadProject, type ProjectRow } from '../store.ts';
import { CLICK_KEPT_MS, clickOf, type Click } from './place.ts';

export const SITE_TOKEN = 'sites.site';
export const TRACKING_TOKEN = 'sites.tracking';
export const TRACKING_PREFIX = 'trk_';

export const deviceHash = (token: string) => createHash('sha256').update(token).digest('hex');

export function siteKeyOf(host: string, sitesDomain: string): string | null {
  const suffix = `.${sitesDomain.toLowerCase()}`;
  const h = host.toLowerCase();
  if (!h.endsWith(suffix)) return null;
  const key = h.slice(0, -suffix.length);
  return /^[a-z0-9]{8,40}$/.test(key) ? key : null;
}

export function visitorToken(sitesDomain: string): (input: { url: string; siteKey?: string | undefined }) => PublicToken | null {
  return (input) => {
    if (input.siteKey !== undefined) return { kind: input.siteKey.startsWith(TRACKING_PREFIX) ? TRACKING_TOKEN : SITE_TOKEN, value: input.siteKey };
    let host: string;
    try {
      host = new URL(input.url).hostname;
    } catch {
      return null;
    }
    const key = siteKeyOf(host, sitesDomain);
    return key === null ? null : { kind: SITE_TOKEN, value: key };
  };
}

export interface LivePage {
  id: string;
  path: string;
  index: number;
}

export type Where =
  | { kind: 'site'; url: URL; project: ProjectRow; files: Files; page: LivePage | null }
  | { kind: 'outside'; url: URL; hosts: readonly string[]; consent: unknown };

const trimmed = (path: string) => (path.length > 1 ? path.replace(/\/+$/, '') : path);

export function pageAt(files: Files, path: string): LivePage | null {
  const site = siteOf(files);
  const wanted = trimmed(path.toLowerCase());
  const languages = site.languages.others;
  for (const [index, page] of site.pages.entries()) {
    const own = trimmed(page.path.toLowerCase());
    if (own === wanted) return { id: page.id, path: page.path, index };
    for (const language of languages) {
      const prefixed = own === '/' ? `/${language}` : `/${language}${own}`;
      if (prefixed === wanted) return { id: page.id, path: page.path, index };
    }
  }
  return null;
}

export function parseUrl(text: string): URL {
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw notFound();
    return url;
  } catch {
    throw notFound();
  }
}

export async function whereIs(db: ClientBase, place: Place, sitesDomain: string, now: string, input: { url: string; siteKey?: string | undefined }): Promise<Where> {
  const url = parseUrl(input.url);
  const host = url.hostname.toLowerCase();
  if (input.siteKey?.startsWith(TRACKING_PREFIX)) {
    const install = await one<{ hosts: string[]; consent: unknown }>(db, 'SELECT hosts, consent FROM sites_tracking WHERE sub_account_id = $1 AND account_id = $2 AND install_key = $3 AND deleted_at IS NULL', [
      place.subAccountId,
      place.accountId,
      input.siteKey,
    ]);
    if (!install) throw notFound();
    if (!install.hosts.includes(host)) throw forbidden(`The tracking script is not set up for ${host}; list the host first.`);
    return { kind: 'outside', url, hosts: install.hosts, consent: install.consent };
  }
  const key = input.siteKey ?? siteKeyOf(host, sitesDomain);
  let id: string | null;
  if (key !== null && siteKeyOf(host, sitesDomain) !== null) {
    id = (await one<{ id: string }>(db, 'SELECT id FROM sites_projects WHERE sub_account_id = $1 AND account_id = $2 AND site_key = $3', [place.subAccountId, place.accountId, key]))?.id ?? null;
  } else {
    id =
      (
        await one<{ id: string }>(
          db,
          `SELECT p.id FROM sites_domains d JOIN sites_projects p ON p.sub_account_id = d.sub_account_id AND p.account_id = d.account_id AND p.id = d.project_id
            WHERE d.sub_account_id = $1 AND d.account_id = $2 AND d.status = 'verified' AND (d.host = $3 OR (d.root_mode = 'redirect-to-www' AND 'www.' || d.host = $3))
              AND ($4::text IS NULL OR p.site_key = $4) LIMIT 1`,
          [place.subAccountId, place.accountId, host, input.siteKey ?? null],
        )
      )?.id ?? null;
  }
  if (id === null) throw notFound();
  const project = await loadProject(db, place, id, now);
  if (!project || project.live === null) throw notFound();
  const live = await one<{ files: Files }>(db, 'SELECT files FROM sites_versions WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND version = $4', [
    place.subAccountId,
    place.accountId,
    project.id,
    project.live.version,
  ]);
  const files = live?.files ?? project.files;
  return { kind: 'site', url, project, files, page: pageAt(files, url.pathname) };
}

export interface DeviceContact {
  contactId: string;
  verified: boolean;
}

export async function contactOfDevice(db: ClientBase, place: Place, hash: string): Promise<DeviceContact | null> {
  const found = await one<{ contact_id: string; verified: boolean }>(
    db,
    `SELECT contact_id, verified FROM (
       (SELECT contact_id, created_at AS at, true AS verified, 0 AS rank FROM sites_submissions
         WHERE sub_account_id = $1 AND account_id = $2 AND device_hash = $3 AND contact_id IS NOT NULL AND status = 'finished' AND deleted_at IS NULL
         ORDER BY created_at DESC, id DESC LIMIT 1)
       UNION ALL
       (SELECT contact_id, at, verified, 1 AS rank FROM sites_device_contacts WHERE sub_account_id = $1 AND account_id = $2 AND visitor_hash = $3)
     ) d ORDER BY at DESC, rank LIMIT 1`,
    [place.subAccountId, place.accountId, hash],
  );
  return found ? { contactId: found.contact_id, verified: found.verified } : null;
}

export async function joinDevice(db: ClientBase, place: Place, hash: string, contactId: string, verified = true): Promise<number> {
  const joined = await db.query(
    `UPDATE sites_visits SET contact_id = $4, unverified = NOT $5::boolean
      WHERE sub_account_id = $1 AND account_id = $2 AND visitor_hash = $3 AND contact_id IS NULL AND ($5::boolean OR kind = 'event')`,
    [place.subAccountId, place.accountId, hash, contactId, verified],
  );
  return joined.rowCount ?? 0;
}

export async function lastClick(db: ClientBase, place: Place, hash: string, now: string): Promise<Click | null> {
  const found = await one<{ click_id: string; click_kind: Click['kind'] }>(
    db,
    `SELECT click_id, click_kind FROM sites_visits WHERE sub_account_id = $1 AND account_id = $2 AND visitor_hash = $3 AND click_id IS NOT NULL AND at > $4::timestamptz AND at <= $5::timestamptz
      ORDER BY at DESC LIMIT 1`,
    [place.subAccountId, place.accountId, hash, new Date(Date.parse(now) - CLICK_KEPT_MS).toISOString(), now],
  );
  return found ? { id: found.click_id, kind: found.click_kind } : null;
}

export async function submissionSource(
  db: ClientBase,
  place: Place,
  pageUrl: string | undefined,
  referrer: string | undefined,
  device: string | null,
  now: string,
): Promise<{ referrer: string | null; utm: Record<string, string>; click: Click | null }> {
  const utm: Record<string, string> = {};
  if (pageUrl) {
    try {
      for (const [key, value] of new URL(pageUrl).searchParams) if (key.startsWith('utm_')) utm[key] = value;
    } catch {
    }
  }
  const click = clickOf(pageUrl) ?? (device === null ? null : await lastClick(db, place, device, now));
  return { referrer: referrer ?? null, utm, click };
}

export async function visitorHosts(db: ClientBase, place: Place, deps: { sitesDomain: string; formBase: string }, also: { tracking?: boolean; forms?: boolean } = {}): Promise<string[]> {
  const found = await db.query<{ host: string }>(
    `SELECT p.site_key || '.' || $3 AS host FROM sites_projects p
      WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.live IS NOT NULL AND p.deleted_at IS NULL AND p.purged_at IS NULL
     UNION SELECT d.host FROM sites_domains d WHERE d.sub_account_id = $1 AND d.account_id = $2 AND d.status = 'verified' AND d.purpose = 'site'
     UNION SELECT 'www.' || d.host FROM sites_domains d WHERE d.sub_account_id = $1 AND d.account_id = $2 AND d.status = 'verified' AND d.root_mode = 'redirect-to-www'
     UNION SELECT unnest(t.hosts) FROM sites_tracking t WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.deleted_at IS NULL AND $4`,
    [place.subAccountId, place.accountId, deps.sitesDomain.toLowerCase(), also.tracking === true],
  );
  const hosts = found.rows.map((r) => r.host.toLowerCase());
  if (also.forms === true) hosts.push(new URL(deps.formBase).host.toLowerCase());
  return [...new Set(hosts)];
}
