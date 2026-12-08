// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { arr, askJson, country, day, instant, num, obj, plainText, str, type Fetch } from './http.ts';
import {
  SourceRefusal,
  type ImportSource,
  type SourceAddress,
  type SourceCompany,
  type SourceContact,
  type SourceCredential,
  type SourceField,
  type SourceFieldType,
  type SourceKind,
  type SourceNote,
  type SourceObject,
  type SourceOpportunity,
  type SourceRef,
  type SourceTask,
} from './port.ts';

const BASE = 'https://api.hubapi.com';
const PAGE = 100;

const OBJECTS = {
  company: { path: 'companies', props: ['name', 'domain', 'phone', 'address', 'city', 'state', 'zip', 'country', 'hubspot_owner_id'], with: [] },
  contact: {
    path: 'contacts',
    props: ['email', 'firstname', 'lastname', 'phone', 'mobilephone', 'company', 'address', 'city', 'state', 'zip', 'country', 'date_of_birth', 'hs_timezone', 'hubspot_owner_id', 'hs_email_optout', 'createdate'],
    with: ['companies'],
  },
  opportunity: {
    path: 'deals',
    props: ['dealname', 'amount', 'deal_currency_code', 'pipeline', 'dealstage', 'closedate', 'hubspot_owner_id', 'hs_is_closed', 'hs_is_closed_won', 'createdate'],
    with: ['contacts', 'companies'],
  },
  note: { path: 'notes', props: ['hs_note_body', 'hs_timestamp', 'hubspot_owner_id'], with: ['contacts', 'companies', 'deals'] },
  task: { path: 'tasks', props: ['hs_task_subject', 'hs_task_body', 'hs_task_status', 'hs_timestamp', 'hubspot_owner_id'], with: ['contacts', 'companies', 'deals'] },
} as const;

type Listed = Exclude<SourceKind, 'appointment'>;
const WITH_FIELDS = { contact: 'contacts', company: 'companies', opportunity: 'deals' } as const;

function fieldType(p: Record<string, unknown>): SourceFieldType | null {
  const type = str(p['type']);
  const input = str(p['fieldType']);
  if (type === 'enumeration') return input === 'checkbox' ? 'multiple-choice' : input === 'booleancheckbox' ? 'checkbox' : 'single-choice';
  if (type === 'bool') return 'checkbox';
  if (type === 'number') return p['showCurrencySymbol'] === true ? 'money' : 'number';
  if (type === 'date' || type === 'datetime') return 'date';
  if (type === 'phone_number' || input === 'phonenumber') return 'phone';
  if (type === 'string') return input === 'textarea' ? 'long-text' : 'text';
  return null;
}

export function hubspotSource(options: { fetch: Fetch }): ImportSource {
  const custom = new Map<string, Promise<SourceField[]>>();

  const get = (token: string, path: string, query?: Readonly<Record<string, string | number | null | undefined>>) => askJson(options.fetch, BASE, path, token, query ? { query } : {});

  async function account(token: string): Promise<{ id: string; name: string; currency: string | null }> {
    const details = obj(await get(token, '/account-info/v3/details'));
    const id = str(details['portalId']) ?? 'hubspot';
    return { id, name: `HubSpot ${id}`, currency: str(details['companyCurrency']) };
  }

  async function properties(token: string, object: Listed & keyof typeof WITH_FIELDS): Promise<SourceField[]> {
    const key = `${token}:${object}`;
    let held = custom.get(key);
    if (!held) {
      held = (async () =>
        arr(obj(await get(token, `/crm/v3/properties/${WITH_FIELDS[object]}`))['results']).flatMap((item): SourceField[] => {
          const p = obj(item);
          const name = str(p['name']);
          const label = str(p['label']) ?? name;
          const type = fieldType(p);
          if (name === null || label === null || type === null || p['hubspotDefined'] === true || p['calculated'] === true) return [];
          const options = arr(p['options']).flatMap((o) => {
            const t = str(obj(o)['label']) ?? str(obj(o)['value']);
            return t === null ? [] : [t];
          });
          return [{ id: name, object, name: label, type, options }];
        }))();
      held.catch(() => custom.delete(key));
      custom.set(key, held);
    }
    return held;
  }

  function address(p: Record<string, unknown>): SourceAddress | null {
    const a: SourceAddress = { line1: str(p['address']), city: str(p['city']), region: str(p['state']), postalCode: str(p['zip']), country: country(p['country']) };
    return Object.values(a).every((v) => v === null) ? null : a;
  }

  function associated(o: Record<string, unknown>, list: string): string[] {
    return arr(obj(obj(o['associations'])[list])['results']).flatMap((r) => {
      const id = str(obj(r)['id']);
      return id === null ? [] : [id];
    });
  }

  function refs(o: Record<string, unknown>): SourceRef[] {
    return [
      ...associated(o, 'contacts').map((id) => ({ kind: 'contact' as const, id })),
      ...associated(o, 'companies').map((id) => ({ kind: 'company' as const, id })),
      ...associated(o, 'deals').map((id) => ({ kind: 'opportunity' as const, id })),
    ];
  }

  function fieldValues(p: Record<string, unknown>, fields: readonly SourceField[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const f of fields) {
      const value = p[f.id];
      if (value === undefined || value === null || value === '') continue;
      out[f.id] = f.type === 'multiple-choice' && typeof value === 'string' ? value.split(';').filter((v) => v !== '') : value;
    }
    return out;
  }

  function objectOf(kind: Listed, o: Record<string, unknown>, fields: readonly SourceField[]): SourceObject | null {
    const id = str(o['id']);
    if (id === null) return null;
    const p = obj(o['properties']);
    switch (kind) {
      case 'company': {
        const name = str(p['name']) ?? str(p['domain']);
        if (name === null) return null;
        const company: SourceCompany = { kind: 'company', id, name, domain: str(p['domain']), phone: str(p['phone']), email: null, address: address(p), fields: fieldValues(p, fields), ownerId: str(p['hubspot_owner_id']) };
        return company;
      }
      case 'contact': {
        const contact: SourceContact = {
          kind: 'contact',
          id,
          firstName: str(p['firstname']),
          lastName: str(p['lastname']),
          email: str(p['email']),
          phone: str(p['phone']) ?? str(p['mobilephone']),
          companyName: str(p['company']),
          companyId: associated(o, 'companies')[0] ?? null,
          tags: [],
          fields: fieldValues(p, fields),
          ownerId: str(p['hubspot_owner_id']),
          source: null,
          address: address(p),
          dateOfBirth: day(p['date_of_birth']),
          timeZone: str(p['hs_timezone']),
          dnd: { all: false, channels: str(p['hs_email_optout']) === 'true' ? ['email'] : [] },
          createdAt: instant(p['createdate']),
        };
        return contact;
      }
      case 'opportunity': {
        const pipelineId = str(p['pipeline']);
        const stageId = str(p['dealstage']);
        if (pipelineId === null || stageId === null) return null;
        const won = str(p['hs_is_closed_won']) === 'true';
        const closed = str(p['hs_is_closed']) === 'true';
        const deal: SourceOpportunity = {
          kind: 'opportunity',
          id,
          name: str(p['dealname']) ?? id,
          pipelineId,
          stageId,
          status: won ? 'won' : closed ? 'lost' : 'open',
          value: num(p['amount']),
          currency: str(p['deal_currency_code']),
          contactId: associated(o, 'contacts')[0] ?? null,
          companyId: associated(o, 'companies')[0] ?? null,
          ownerId: str(p['hubspot_owner_id']),
          closeDate: day(p['closedate']),
          fields: fieldValues(p, fields),
          createdAt: instant(p['createdate']),
        };
        return deal;
      }
      case 'note': {
        const html = str(p['hs_note_body']);
        if (html === null) return null;
        const body = plainText(html);
        if (body === '') return null;
        const note: SourceNote = { kind: 'note', id, body, about: refs(o), ownerId: str(p['hubspot_owner_id']), at: instant(p['hs_timestamp']) };
        return note;
      }
      case 'task': {
        const title = str(p['hs_task_subject']);
        if (title === null) return null;
        const body = str(p['hs_task_body']);
        const task: SourceTask = {
          kind: 'task',
          id,
          title: title.slice(0, 500),
          body: body === null ? null : plainText(body),
          dueAt: instant(p['hs_timestamp']),
          done: str(p['hs_task_status']) === 'COMPLETED',
          ownerId: str(p['hubspot_owner_id']),
          about: refs(o),
        };
        return task;
      }
    }
  }

  return {
    name: 'hubspot',

    async connect(credential: SourceCredential) {
      try {
        const found = await account(credential.token);
        return { ok: true, business: { id: found.id, name: found.name } };
      } catch (error) {
        if (error instanceof SourceRefusal) return { ok: false, reason: error.message };
        throw error;
      }
    },

    async setup(credential) {
      const { token } = credential;
      const found = await account(token);
      const users: { id: string; name: string; email: string | null }[] = [];
      let after: string | null = null;
      do {
        const answer = obj(await get(token, '/crm/v3/owners/', { limit: PAGE, after }));
        for (const item of arr(answer['results'])) {
          const u = obj(item);
          const id = str(u['id']);
          if (id === null) continue;
          const email = str(u['email'])?.toLowerCase() ?? null;
          users.push({ id, name: [str(u['firstName']), str(u['lastName'])].filter((p) => p !== null).join(' ') || email || id, email });
        }
        after = str(obj(obj(answer['paging'])['next'])['after']);
      } while (after !== null);
      const fields = [...(await properties(token, 'contact')), ...(await properties(token, 'company')), ...(await properties(token, 'opportunity'))];
      const pipelines = arr(obj(await get(token, '/crm/v3/pipelines/deals'))['results']).flatMap((item) => {
        const p = obj(item);
        const id = str(p['id']);
        if (id === null) return [];
        const stages = arr(p['stages'])
          .map(obj)
          .sort((a, b) => (num(a['displayOrder']) ?? 0) - (num(b['displayOrder']) ?? 0))
          .flatMap((s) => {
            const stageId = str(s['id']);
            const probability = num(obj(s['metadata'])['probability']);
            return stageId === null ? [] : [{ id: stageId, name: str(s['label']) ?? stageId, probability: probability === null ? null : Math.round(probability * 100) }];
          });
        return [{ id, name: str(p['label']) ?? id, stages }];
      });
      return { business: { id: found.id, name: found.name }, currency: found.currency, users, fields, pipelines, calendars: [], customValues: [], kinds: ['company', 'contact', 'opportunity', 'note', 'task'], totals: {} };
    },

    async page(credential, kind, cursor) {
      if (kind === 'appointment') return { items: [], next: null };
      const { token } = credential;
      const object = OBJECTS[kind];
      const fields = kind === 'company' || kind === 'contact' || kind === 'opportunity' ? await properties(token, kind) : [];
      const answer = obj(
        await get(token, `/crm/v3/objects/${object.path}`, {
          limit: PAGE,
          after: cursor,
          properties: [...object.props, ...fields.map((f) => f.id)].join(','),
          ...(object.with.length > 0 ? { associations: object.with.join(',') } : {}),
          archived: 'false',
        }),
      );
      const items = arr(answer['results']).flatMap((item) => {
        const made = objectOf(kind, obj(item), fields);
        return made ? [made] : [];
      });
      return { items, next: str(obj(obj(answer['paging'])['next'])['after']) };
    },
  };
}
