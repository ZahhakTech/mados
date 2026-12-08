// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { WEEKDAYS, type BusinessChange, type BusinessDetails, type BusinessProfilePort, type OpenSpan, type Weekday } from '../providers.ts';
import { GOOGLE_INFO, GOOGLE_V4, type GoogleLocations } from './google-reviews.ts';
import { Trouble, num, obj, refusalOf, str } from './http.ts';

const LABEL = 'Google Business Profile';
const READ = 'name,title,languageCode,storefrontAddress,categories,regularHours,specialHours,profile,phoneNumbers,websiteUri,metadata';
const DAYS = WEEKDAYS.map((d) => d.toUpperCase());

type Json = Record<string, unknown>;
interface Category {
  name: string;
  displayName: string;
}

const two = (n: number) => String(n).padStart(2, '0');
const clock = (time: unknown): string => {
  const t = obj(time);
  const hours = num(t['hours']) ?? 0;
  return `${two(hours)}:${two(num(t['minutes']) ?? 0)}`;
};
const timeOf = (text: string): { hours: number; minutes: number } => ({ hours: Number(text.slice(0, 2)), minutes: Number(text.slice(3, 5)) });
const dateOf = (d: unknown): string | null => {
  const { year, month, day } = obj(d);
  return typeof year === 'number' && typeof month === 'number' && typeof day === 'number' ? `${year}-${two(month)}-${two(day)}` : null;
};

export function hoursOf(regular: unknown): BusinessDetails['hours'] {
  const periods = obj(regular)['periods'];
  if (!Array.isArray(periods) || periods.length === 0) return {};
  const hours: BusinessDetails['hours'] = Object.fromEntries(WEEKDAYS.map((d) => [d, [] as OpenSpan[]]));
  for (const p of periods.map(obj)) {
    const day = WEEKDAYS[DAYS.indexOf(str(p['openDay']) ?? '')];
    const closeDay = WEEKDAYS[DAYS.indexOf(str(p['closeDay']) ?? '')];
    if (day !== undefined) hours[day]?.push({ opens: clock(p['openTime']), closes: clock(p['closeTime']), ...(closeDay && { closeDay }) });
  }
  return hours;
}

export function periodsOf(hours: BusinessDetails['hours']): Json[] {
  const periods: Json[] = [];
  WEEKDAYS.forEach((day: Weekday, i) => {
    for (const span of hours[day] ?? []) {
      const allDay = span.closeDay === undefined && span.opens === '00:00' && span.closes === '00:00';
      const overnight = !allDay && span.closes <= span.opens;
      periods.push({
        openDay: DAYS[i],
        openTime: timeOf(span.opens),
        closeDay: span.closeDay?.toUpperCase() ?? (overnight ? DAYS[(i + 1) % 7] : DAYS[i]),
        closeTime: allDay ? { hours: 24, minutes: 0 } : timeOf(span.closes),
      });
    }
  });
  return periods;
}

const specialClock = (time: unknown) => clock(time).replace(/^24:00$/, '00:00');

function specialOf(special: unknown): BusinessDetails['specialHours'] {
  const byDate = new Map<string, OpenSpan[]>();
  const periods = obj(special)['specialHourPeriods'];
  for (const p of Array.isArray(periods) ? periods.map(obj) : []) {
    const date = dateOf(p['startDate']);
    if (date === null) continue;
    const spans = byDate.get(date) ?? [];
    if (p['closed'] !== true) spans.push({ opens: specialClock(p['openTime']), closes: specialClock(p['closeTime']) });
    byDate.set(date, spans);
  }
  return [...byDate].sort(([a], [b]) => a.localeCompare(b)).map(([date, spans]) => ({ date, spans }));
}

function specialPeriodsOf(special: BusinessDetails['specialHours']): Json[] {
  const periods: Json[] = [];
  for (const { date, spans } of special) {
    const startDate = { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)), day: Number(date.slice(8, 10)) };
    if (spans.length === 0) periods.push({ startDate, closed: true });
    for (const span of spans) {
      const allDay = span.opens === '00:00' && span.closes === '00:00';
      periods.push({ startDate, endDate: startDate, openTime: timeOf(span.opens), closeTime: allDay ? { hours: 24, minutes: 0 } : timeOf(span.closes) });
    }
  }
  return periods;
}

const categoriesOf = (location: Json): Category[] => {
  const c = obj(location['categories']);
  const more: unknown[] = Array.isArray(c['additionalCategories']) ? c['additionalCategories'] : [];
  return [c['primaryCategory'], ...more].map(obj).flatMap((x) => {
    const name = str(x['name']);
    const displayName = str(x['displayName']);
    return name === undefined || displayName === undefined ? [] : [{ name, displayName }];
  });
};

export function googleProfile(google: GoogleLocations): BusinessProfilePort {
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const nameOf = (ref: string) => ref.slice(ref.indexOf('locations/'));

  async function read(access: string, ref: string): Promise<{ location: Json; details: BusinessDetails; pendingReview: boolean }> {
    const location = await google.location({ method: 'GET', url: `${GOOGLE_INFO}/${nameOf(ref)}?${new URLSearchParams({ readMask: READ }).toString()}`, headers: bearer(access) }, "reading the location's details");
    const media = await google.location({ method: 'GET', url: `${GOOGLE_V4}/${ref}/media?pageSize=100`, headers: bearer(access) }, "reading the location's photos");
    const photos = (Array.isArray(media['mediaItems']) ? media['mediaItems'].map(obj) : []).flatMap((m) => {
      const url = str(m['googleUrl']);
      return url === undefined ? [] : [{ url, kind: (str(obj(m['locationAssociation'])['category']) ?? str(m['mediaFormat']) ?? 'photo').toLowerCase() }];
    });
    const details: BusinessDetails = {
      name: str(location['title']) ?? '',
      categories: categoriesOf(location).map((c) => c.displayName),
      hours: hoursOf(location['regularHours']),
      specialHours: specialOf(location['specialHours']),
      description: str(obj(location['profile'])['description']) ?? '',
      phone: str(obj(location['phoneNumbers'])['primaryPhone']) ?? null,
      website: str(location['websiteUri']) ?? null,
      photos,
    };
    return { location, details, pendingReview: obj(location['metadata'])['hasPendingEdits'] === true };
  }

  async function categoryIds(access: string, location: Json, names: readonly string[]): Promise<Category[]> {
    const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
    const held = categoriesOf(location);
    const out: (Category | undefined)[] = names.map((n) => held.find((c) => same(c.displayName, n)));
    if (out.includes(undefined)) {
      const query = { regionCode: str(obj(location['storefrontAddress'])['regionCode']) ?? 'US', languageCode: str(location['languageCode']) ?? 'en', view: 'BASIC', pageSize: '100' };
      let page: string | undefined;
      for (let i = 0; i < 80 && out.includes(undefined); i++) {
        const got = await google.location({ method: 'GET', url: `${GOOGLE_INFO}/categories?${new URLSearchParams({ ...query, ...(page === undefined ? {} : { pageToken: page }) }).toString()}`, headers: bearer(access) }, "reading Google's categories");
        for (const c of Array.isArray(got['categories']) ? got['categories'].map(obj) : []) {
          const name = str(c['name']);
          const displayName = str(c['displayName']);
          if (name === undefined || displayName === undefined) continue;
          names.forEach((n, at) => {
            if (out[at] === undefined && same(displayName, n)) out[at] = { name, displayName };
          });
        }
        page = str(got['nextPageToken']);
        if (page === undefined) break;
      }
    }
    const missing = names.find((_, at) => out[at] === undefined);
    if (missing !== undefined) throw new Trouble('refused', `Google has no category named "${missing}" for this location's country.`);
    return out.filter((c): c is Category => c !== undefined);
  }

  return {
    async get(reference, ref) {
      try {
        const { details, pendingReview } = await read(await google.access(reference), ref);
        return { ok: true, details, pendingReview };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    async update(reference, ref, change: BusinessChange) {
      try {
        const access = await google.access(reference);
        const { location } = await read(access, ref);
        const body: Json = {};
        if (change.name !== undefined) body['title'] = change.name;
        if (change.description !== undefined) body['profile'] = { description: change.description };
        if (change.website !== undefined) body['websiteUri'] = change.website ?? '';
        if (change.phone !== undefined) body['phoneNumbers'] = { ...obj(location['phoneNumbers']), primaryPhone: change.phone ?? '' };
        if (change.hours !== undefined) body['regularHours'] = { periods: periodsOf(change.hours) };
        if (change.specialHours !== undefined) body['specialHours'] = { specialHourPeriods: specialPeriodsOf(change.specialHours) };
        if (change.categories !== undefined) {
          const [primary, ...more] = await categoryIds(access, location, change.categories);
          if (primary === undefined) throw new Trouble('refused', 'A business profile needs a primary category.');
          body['categories'] = { primaryCategory: { name: primary.name }, additionalCategories: more.map((c) => ({ name: c.name })) };
        }
        const mask = Object.keys(body);
        if (mask.length > 0) {
          await google.location(
            { method: 'PATCH', url: `${GOOGLE_INFO}/${nameOf(ref)}?${new URLSearchParams({ updateMask: mask.join(',') }).toString()}`, headers: bearer(access), json: body, timeoutMs: 20_000 },
            'the change',
          );
        }
        const after = await read(access, ref);
        return { ok: true, details: after.details, pendingReview: after.pendingReview };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },
  };
}
