// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { arr, askJson, country, day, instant, num, obj, str, type Fetch } from './http.ts';
import {
  SOURCE_TITLES,
  SourceRefusal,
  type DndChannel,
  type ImportSource,
  type SourceAddress,
  type SourceAppointment,
  type SourceBusiness,
  type SourceCalendar,
  type SourceCompany,
  type SourceContact,
  type SourceCredential,
  type SourceField,
  type SourceFieldType,
  type SourceKind,
  type SourceNote,
  type SourceObject,
  type SourceOpportunity,
  type SourcePage,
  type SourceTask,
} from './port.ts';

const NAME = 'gohighlevel';
const BASE = 'https://services.leadconnectorhq.com';
const VERSION = { Version: '2021-07-28' };
const PAGE = 100;
const PER_CONTACT_PAGE = 20;

const FIELD_TYPES: Readonly<Record<string, SourceFieldType>> = {
  TEXT: 'text',
  LARGE_TEXT: 'long-text',
  NUMERICAL: 'number',
  FLOAT: 'number',
  MONETORY: 'money',
  MONETARY: 'money',
  PHONE: 'phone',
  EMAIL: 'email',
  DATE: 'date',
  SINGLE_OPTIONS: 'single-choice',
  RADIO: 'single-choice',
  MULTIPLE_OPTIONS: 'multiple-choice',
  CHECKBOX: 'multiple-choice',
  TEXTBOX_LIST: 'long-text',
};

const DND: Readonly<Record<string, DndChannel>> = { SMS: 'sms', Email: 'email', Call: 'call', WhatsApp: 'whatsapp', FB: 'facebook' };

const BOOKING: Readonly<Record<string, SourceAppointment['status']>> = {
  new: 'booked',
  booked: 'booked',
  confirmed: 'confirmed',
  showed: 'showed',
  noshow: 'no-show',
  cancelled: 'cancelled',
  invalid: 'cancelled',
};

interface Exchanged {
  token: string;
  until: number;
}

export function funnelCrmSource(options: { fetch: Fetch; now?: () => number }): ImportSource {
  const now = options.now ?? Date.now;
  const exchanged = new Map<string, Exchanged>();

  const get = (token: string, path: string, query?: Readonly<Record<string, string | number | null | undefined>>) =>
    askJson(options.fetch, BASE, path, token, { headers: VERSION, ...(query ? { query } : {}) });
  const post = (token: string, path: string, json: unknown) => askJson(options.fetch, BASE, path, token, { method: 'POST', headers: VERSION, json });

  function businessOf(credential: SourceCredential): string {
    if (credential.businessId === undefined) throw new SourceRefusal(`Name the ${SOURCE_TITLES[NAME]} sub-account this key reads.`);
    return credential.businessId;
  }

  async function tokenFor(credential: SourceCredential): Promise<string> {
    if (credential.parentId === undefined) return credential.token;
    const businessId = businessOf(credential);
    const key = `${credential.parentId}:${businessId}:${credential.token}`;
    const held = exchanged.get(key);
    if (held && held.until > now()) return held.token;
    const answer = obj(
      await askJson(options.fetch, BASE, '/oauth/locationToken', credential.token, { method: 'POST', headers: VERSION, form: { companyId: credential.parentId, locationId: businessId } }),
    );
    const token = str(answer['access_token']);
    if (token === null) throw new SourceRefusal(`${SOURCE_TITLES[NAME]} gave no token for that sub-account to this key.`);
    const seconds = num(answer['expires_in']) ?? 3600;
    exchanged.set(key, { token, until: now() + Math.max(60, seconds - 300) * 1000 });
    return token;
  }

  async function business(credential: SourceCredential): Promise<SourceBusiness & { timeZone: string | null }> {
    const id = businessOf(credential);
    const found = obj(obj(await get(await tokenFor(credential), `/locations/${encodeURIComponent(id)}`))['location']);
    return { id: str(found['id']) ?? id, name: str(found['name']) ?? id, timeZone: str(found['timezone']) };
  }

  async function businesses(credential: SourceCredential & { parentId: string }): Promise<SourceBusiness[]> {
    const out: SourceBusiness[] = [];
    for (let skip = 0; skip < 10_000; skip += PAGE) {
      const listed = arr(obj(await get(credential.token, '/locations/search', { companyId: credential.parentId, limit: PAGE, skip }))['locations']);
      for (const item of listed) {
        const l = obj(item);
        const id = str(l['id']);
        if (id !== null) out.push({ id, name: str(l['name']) ?? id });
      }
      if (listed.length < PAGE) break;
    }
    return out;
  }

  function address(c: Record<string, unknown>): SourceAddress | null {
    const a: SourceAddress = { line1: str(c['address1'] ?? c['address']), city: str(c['city']), region: str(c['state']), postalCode: str(c['postalCode']), country: country(c['country']) };
    return Object.values(a).every((v) => v === null) ? null : a;
  }

  function fieldValues(list: unknown): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const item of arr(list)) {
      const f = obj(item);
      const id = str(f['id']);
      const value = f['value'] ?? f['fieldValue'] ?? f['field_value'];
      if (id !== null && value !== undefined && value !== null && value !== '') out[id] = value;
    }
    return out;
  }

  function contactOf(c: Record<string, unknown>): SourceContact | null {
    const id = str(c['id']);
    if (id === null) return null;
    const settings = obj(c['dndSettings']);
    const channels = Object.entries(DND).flatMap(([name, channel]) => (str(obj(settings[name])['status']) === 'active' ? [channel] : []));
    return {
      kind: 'contact',
      id,
      firstName: str(c['firstNameRaw'] ?? c['firstName']),
      lastName: str(c['lastNameRaw'] ?? c['lastName']),
      email: str(c['email']),
      phone: str(c['phone']),
      companyName: str(c['companyName']),
      companyId: str(c['businessId']),
      tags: arr(c['tags']).flatMap((t) => (typeof t === 'string' && t.trim() !== '' ? [t.trim()] : [])),
      fields: fieldValues(c['customFields']),
      ownerId: str(c['assignedTo']),
      source: str(c['source']),
      address: address(c),
      dateOfBirth: day(c['dateOfBirth']),
      timeZone: str(c['timezone']),
      dnd: { all: c['dnd'] === true, channels },
      createdAt: instant(c['dateAdded']),
    };
  }

  async function contacts(credential: SourceCredential, cursor: string | null, size: number): Promise<{ contacts: SourceContact[]; next: string | null }> {
    const token = await tokenFor(credential);
    const searchAfter = cursor === null ? undefined : (JSON.parse(cursor) as unknown);
    const answer = obj(await post(token, '/contacts/search', { locationId: businessOf(credential), pageLimit: size, ...(searchAfter === undefined ? {} : { searchAfter }) }));
    const raw = arr(answer['contacts']).map(obj);
    const last = raw.at(-1);
    const after = last === undefined ? undefined : last['searchAfter'];
    return {
      contacts: raw.flatMap((c) => {
        const contact = contactOf(c);
        return contact ? [contact] : [];
      }),
      next: raw.length < size || after === undefined ? null : JSON.stringify(after),
    };
  }

  async function perContact(credential: SourceCredential, kind: 'appointment' | 'note' | 'task', cursor: string | null): Promise<SourcePage> {
    const page = await contacts(credential, cursor, PER_CONTACT_PAGE);
    const token = await tokenFor(credential);
    const items: SourceObject[] = [];
    for (const contact of page.contacts) {
      const path = `/contacts/${encodeURIComponent(contact.id)}/${kind === 'appointment' ? 'appointments' : kind === 'note' ? 'notes' : 'tasks'}`;
      const answer = obj(await get(token, path));
      if (kind === 'appointment') {
        for (const e of arr(answer['events']).map(obj)) {
          const id = str(e['id']);
          const calendarId = str(e['calendarId']);
          const startsAt = instant(e['startTime']);
          if (id === null || calendarId === null || startsAt === null) continue;
          const status = BOOKING[(str(e['appointmentStatus'] ?? e['status']) ?? 'booked').toLowerCase()] ?? 'booked';
          const appointment: SourceAppointment = { kind: 'appointment', id, calendarId, contactId: contact.id, title: str(e['title']), startsAt, endsAt: instant(e['endTime']), status };
          items.push(appointment);
        }
      } else if (kind === 'note') {
        for (const n of arr(answer['notes']).map(obj)) {
          const id = str(n['id']);
          const body = str(n['body']);
          if (id === null || body === null) continue;
          const note: SourceNote = { kind: 'note', id, body, about: [{ kind: 'contact', id: contact.id }], ownerId: str(n['userId']), at: instant(n['dateAdded']) };
          items.push(note);
        }
      } else {
        for (const t of arr(answer['tasks']).map(obj)) {
          const id = str(t['id']);
          const title = str(t['title']) ?? str(t['body']);
          if (id === null || title === null) continue;
          const task: SourceTask = {
            kind: 'task',
            id,
            title: title.slice(0, 500),
            body: str(t['body']),
            dueAt: instant(t['dueDate']),
            done: t['completed'] === true,
            ownerId: str(t['assignedTo']),
            about: [{ kind: 'contact', id: contact.id }],
          };
          items.push(task);
        }
      }
    }
    return { items, next: page.next };
  }

  return {
    name: NAME,

    async connect(credential) {
      try {
        if (credential.parentId !== undefined && credential.businessId === undefined) {
          const choose = await businesses({ ...credential, parentId: credential.parentId });
          if (choose.length === 0) return { ok: false, reason: 'This key reaches no sub-account of that parent account.' };
          return { ok: true, choose };
        }
        if (credential.businessId === undefined) return { ok: false, reason: `Give the id of the ${SOURCE_TITLES[NAME]} sub-account this key reads, or the parent account's id to choose one.` };
        const found = await business(credential);
        return { ok: true, business: { id: found.id, name: found.name } };
      } catch (error) {
        if (error instanceof SourceRefusal) return { ok: false, reason: error.message };
        throw error;
      }
    },

    async setup(credential) {
      const token = await tokenFor(credential);
      const id = businessOf(credential);
      const found = await business(credential);
      const users = arr(obj(await get(token, '/users/', { locationId: id }))['users']).flatMap((item) => {
        const u = obj(item);
        const userId = str(u['id']);
        if (userId === null) return [];
        const name = str(u['name']) ?? ([str(u['firstName']), str(u['lastName'])].filter((p) => p !== null).join(' ') || userId);
        return [{ id: userId, name, email: str(u['email'])?.toLowerCase() ?? null }];
      });
      const fields = arr(obj(await get(token, `/locations/${encodeURIComponent(id)}/customFields`))['customFields']).flatMap((item): SourceField[] => {
        const f = obj(item);
        const fieldId = str(f['id']);
        const name = str(f['name']);
        const type = FIELD_TYPES[str(f['dataType']) ?? ''];
        if (fieldId === null || name === null || type === undefined) return [];
        const model = str(f['model']);
        const options = arr(f['picklistOptions'] ?? f['options']).flatMap((o) => {
          const t = str(typeof o === 'object' && o !== null ? (obj(o)['label'] ?? obj(o)['value']) : o);
          return t === null ? [] : [t];
        });
        return [{ id: fieldId, object: model === 'opportunity' ? 'opportunity' : 'contact', name, type, options }];
      });
      const pipelines = arr(obj(await get(token, '/opportunities/pipelines', { locationId: id }))['pipelines']).flatMap((item) => {
        const p = obj(item);
        const pipelineId = str(p['id']);
        if (pipelineId === null) return [];
        const stages = arr(p['stages'])
          .map(obj)
          .sort((a, b) => (num(a['position']) ?? 0) - (num(b['position']) ?? 0))
          .flatMap((s) => {
            const stageId = str(s['id']);
            return stageId === null ? [] : [{ id: stageId, name: str(s['name']) ?? stageId, probability: null }];
          });
        return [{ id: pipelineId, name: str(p['name']) ?? pipelineId, stages }];
      });
      const calendars = arr(obj(await get(token, '/calendars/', { locationId: id }))['calendars']).flatMap((item): SourceCalendar[] => {
        const c = obj(item);
        const calendarId = str(c['id']);
        if (calendarId === null) return [];
        const minutes = num(c['slotDuration']);
        const unit = str(c['slotDurationUnit']);
        return [{ id: calendarId, name: str(c['name']) ?? calendarId, timeZone: found.timeZone, durationMinutes: minutes === null ? null : unit === 'hours' ? minutes * 60 : minutes }];
      });
      const customValues = arr(obj(await get(token, `/locations/${encodeURIComponent(id)}/customValues`))['customValues']).flatMap((item) => {
        const v = obj(item);
        const valueId = str(v['id']);
        const name = str(v['name']);
        return valueId === null || name === null ? [] : [{ id: valueId, name, value: typeof v['value'] === 'string' ? v['value'] : '' }];
      });
      const totals: Partial<Record<SourceKind, number>> = {};
      const counted = num(obj(await post(token, '/contacts/search', { locationId: id, pageLimit: 1 }))['total']);
      if (counted !== null) totals.contact = counted;
      return { business: { id: found.id, name: found.name }, currency: null, users, fields, pipelines, calendars, customValues, kinds: ['company', 'contact', 'opportunity', 'appointment', 'note', 'task'], totals };
    },

    async page(credential, kind, cursor) {
      const token = await tokenFor(credential);
      const id = businessOf(credential);
      switch (kind) {
        case 'company': {
          if (cursor !== null) return { items: [], next: null };
          const items = arr(obj(await get(token, '/businesses/', { locationId: id }))['businesses']).flatMap((item): SourceCompany[] => {
            const b = obj(item);
            const companyId = str(b['id']);
            const name = str(b['name']);
            if (companyId === null || name === null) return [];
            return [{ kind: 'company', id: companyId, name, domain: str(b['website']), phone: str(b['phone']), email: str(b['email']), address: address(b), fields: {}, ownerId: null }];
          });
          return { items, next: null };
        }
        case 'contact': {
          const page = await contacts(credential, cursor, PAGE);
          return { items: page.contacts, next: page.next };
        }
        case 'opportunity': {
          const after = cursor === null ? null : (JSON.parse(cursor) as { startAfter: unknown; startAfterId: unknown });
          const answer = obj(
            await get(token, '/opportunities/search', {
              location_id: id,
              limit: PAGE,
              ...(after === null ? {} : { startAfter: str(after.startAfter), startAfterId: str(after.startAfterId) }),
            }),
          );
          const raw = arr(answer['opportunities']).map(obj);
          const items = raw.flatMap((o): SourceOpportunity[] => {
            const oppId = str(o['id']);
            const pipelineId = str(o['pipelineId']);
            const stageId = str(o['pipelineStageId']);
            if (oppId === null || pipelineId === null || stageId === null) return [];
            const status = str(o['status']);
            return [
              {
                kind: 'opportunity',
                id: oppId,
                name: str(o['name']) ?? oppId,
                pipelineId,
                stageId,
                status: status === 'won' || status === 'lost' || status === 'abandoned' ? status : 'open',
                value: num(o['monetaryValue']),
                currency: null,
                contactId: str(o['contactId']) ?? str(obj(o['contact'])['id']),
                companyId: null,
                ownerId: str(o['assignedTo']),
                closeDate: null,
                fields: fieldValues(o['customFields']),
                createdAt: instant(o['createdAt']),
              },
            ];
          });
          const meta = obj(answer['meta']);
          const next = raw.length < PAGE || meta['startAfterId'] === undefined || meta['startAfterId'] === null ? null : JSON.stringify({ startAfter: meta['startAfter'], startAfterId: meta['startAfterId'] });
          return { items, next };
        }
        case 'appointment':
        case 'note':
        case 'task':
          return perContact(credential, kind, cursor);
      }
    },
  };
}
