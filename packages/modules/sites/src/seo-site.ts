// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import type { BuiltFile } from './render/render.ts';

export function indexNowKey(key: Buffer, projectId: string): string {
  return createHmac('sha256', key).update(`indexnow:${projectId}`).digest('hex').slice(0, 32);
}

interface ClientRead {
  name?: unknown;
  address?: { lines?: unknown; city?: unknown; region?: unknown; postalCode?: unknown; country?: unknown } | null;
}

interface HoursRead {
  hours?: { weekly?: { day?: unknown; windows?: { opens?: unknown; closes?: unknown }[] }[] } | null;
}

const DAYS: Readonly<Record<string, string>> = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

export function businessData(client: ClientRead, hours: HoursRead | null): Record<string, unknown> | null {
  const name = text(client.name);
  if (name === '') return null;
  const address = client.address ?? null;
  const lines = Array.isArray(address?.lines) ? address.lines.map(text).filter(Boolean) : [];
  const postal =
    address && lines.length > 0
      ? {
          '@type': 'PostalAddress',
          streetAddress: lines.join(', '),
          ...(text(address.city) ? { addressLocality: text(address.city) } : {}),
          ...(text(address.region) ? { addressRegion: text(address.region) } : {}),
          ...(text(address.postalCode) ? { postalCode: text(address.postalCode) } : {}),
          ...(text(address.country) ? { addressCountry: text(address.country) } : {}),
        }
      : null;
  const opening = (hours?.hours?.weekly ?? []).flatMap((day) => {
    const dayName = DAYS[text(day.day)];
    if (!dayName) return [];
    return (day.windows ?? []).filter((w) => text(w.opens) && text(w.closes)).map((w) => ({ '@type': 'OpeningHoursSpecification', dayOfWeek: `https://schema.org/${dayName}`, opens: text(w.opens), closes: text(w.closes) === '24:00' ? '23:59' : text(w.closes) }));
  });
  return { '@type': postal ? 'LocalBusiness' : 'Organization', name, ...(postal ? { address: postal } : {}), ...(opening.length > 0 ? { openingHoursSpecification: opening } : {}) };
}

export function describesBusiness(schema: readonly Record<string, unknown>[] | undefined): boolean {
  const json = JSON.stringify(schema ?? []);
  return /"address"\s*:/.test(json) || /"@type"\s*:\s*"(Organization|LocalBusiness|Corporation)"/.test(json);
}

export function withSiteMeta(files: Record<string, BuiltFile>, extra: Record<string, unknown>): Record<string, BuiltFile> {
  const current = files['_site.json'];
  if (!current) return files;
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(current.body) as Record<string, unknown>;
  } catch {
    return files;
  }
  return { ...files, '_site.json': { ...current, body: JSON.stringify({ ...meta, ...extra }) } };
}
