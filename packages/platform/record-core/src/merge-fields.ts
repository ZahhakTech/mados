// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { own } from '@mados/shared';
import { format } from '@mados/shared/money';
import { displayPhone } from '@mados/shared/phone';
import type { ToolContext } from '@mados/tools';
import * as z from 'zod';
import { phoneCountry } from './country.ts';
import { BUSINESS_HOURS_FIELDS, CUSTOM_VALUE_FIELD, type MergeSpot } from './merge.ts';
import { actingUser, dbOf, one, placeOf, type Place } from './util.ts';
import type { ClientBase } from 'pg';

type Parts = Readonly<Record<string, unknown>>;

export function mergeKey(name: string): string {
  return name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[-\s]+/g, '_');
}

const address = (c: Parts): Parts => {
  const a = own(c, 'address');
  return a !== null && typeof a === 'object' && !Array.isArray(a) ? (a as Parts) : {};
};
const words = (...parts: unknown[]): string => parts.filter((p): p is string => typeof p === 'string' && p.trim() !== '').join(' ');
const lines = (c: Parts): string[] => {
  const found = own(address(c), 'lines');
  return Array.isArray(found) ? found.filter((l): l is string => typeof l === 'string' && l.trim() !== '') : [];
};

export interface ContactMergeField {
  readonly name: string;
  readonly label: string;
  readonly key: string;
  readonly aliases: readonly string[];
  readonly read: (contact: Parts) => unknown;
}

const camel = (snake: string) => snake.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());

function standard(snake: string, label: string, key: string, read: (c: Parts) => unknown, also: readonly string[] = []): ContactMergeField {
  const spellings = [`contact.${camel(snake)}`, `record.${camel(snake)}`, ...also.map((a) => `contact.${a}`)];
  return { name: `contact.${snake}`, label, key, aliases: [...new Set(spellings)].filter((s) => s !== `contact.${snake}`), read };
}

const prop = (key: string) => (c: Parts) => own(c, key);

export const CONTACT_MERGE_FIELDS: readonly ContactMergeField[] = [
  standard('first_name', 'First name', 'firstName', prop('firstName')),
  standard('last_name', 'Last name', 'lastName', prop('lastName')),
  standard('name', 'Full name', 'firstName', (c) => words(own(c, 'firstName'), own(c, 'lastName')), ['full_name']),
  standard('email', 'Email', 'email', prop('email')),
  standard('phone', 'Phone', 'phone', prop('phone')),
  standard('company_name', 'Company name', 'companyName', prop('companyName')),
  standard('address1', 'Street address', 'address', (c) => lines(c)[0] ?? null, ['street_address']),
  standard('city', 'City', 'city', (c) => {
    const city = own(c, 'city');
    return typeof city === 'string' && city.trim() !== '' ? city : (own(address(c), 'city') ?? city ?? null);
  }),
  standard('state', 'State or region', 'address', (c) => own(address(c), 'region') ?? null, ['region']),
  standard('postal_code', 'Postal code', 'address', (c) => own(address(c), 'postalCode') ?? null, ['postcode', 'zip']),
  standard('country', 'Country', 'address', (c) => own(address(c), 'country') ?? null),
  standard('full_address', 'Full address', 'address', (c) => {
    const a = address(c);
    const where = [words(own(a, 'city')), words(own(a, 'region'), own(a, 'postalCode')), words(own(a, 'country'))].filter((p) => p !== '');
    return [...lines(c), ...where].join(', ');
  }),
  standard('date_of_birth', 'Date of birth', 'dateOfBirth', prop('dateOfBirth')),
  standard('type', 'Type', 'type', prop('type')),
  standard('source', 'Source', 'source', prop('source')),
  standard('time_zone', 'Time zone', 'timeZone', prop('timeZone'), ['timezone']),
  standard('id', 'Contact id', 'id', prop('id')),
];

const STANDARD = new Map<string, ContactMergeField>();
for (const f of CONTACT_MERGE_FIELDS) {
  for (const spelling of [f.name, ...f.aliases]) {
    const key = mergeKey(spelling.slice(spelling.indexOf('.') + 1));
    if (!STANDARD.has(key)) STANDARD.set(key, f);
  }
}

function contactPart(field: string): { key: string; custom: boolean } | null {
  const name = field.trim();
  const lower = name.toLowerCase();
  for (const prefix of ['contact.', 'record.']) {
    if (!lower.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length);
    const custom = rest.toLowerCase().startsWith('fields.');
    const key = mergeKey(custom ? rest.slice('fields.'.length) : rest);
    return key === '' ? null : { key, custom };
  }
  return null;
}

export function contactMergeField(field: string): ContactMergeField | undefined {
  const part = contactPart(field);
  return part === null || part.custom ? undefined : STANDARD.get(part.key);
}

export function contactMergeValue(contact: object | null | undefined, field: string): unknown {
  const part = contactPart(field);
  if (part === null) return undefined;
  const c = (contact ?? {}) as Parts;
  if (!part.custom) {
    const known = STANDARD.get(part.key);
    if (known) return known.read(c);
  }
  const fields = own(c, 'fields');
  if (fields === null || typeof fields !== 'object') return undefined;
  for (const [key, value] of Object.entries(fields as Parts)) if (mergeKey(key) === part.key) return value;
  return undefined;
}

function isMoney(value: unknown): value is { amountMicros: number; currency: string } {
  return value !== null && typeof value === 'object' && typeof own(value as Parts, 'amountMicros') === 'number' && typeof own(value as Parts, 'currency') === 'string';
}

export function mergeText(value: unknown, type?: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (type === 'checkbox' && (value === 'true' || value === 1)) return 'Yes';
  if (type === 'checkbox' && (value === 'false' || value === 0)) return 'No';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (isMoney(value)) return format(value.amountMicros, value.currency);
  if (Array.isArray(value)) return value.map((v) => mergeText(v) ?? '').filter(Boolean).join(', ');
  return null;
}

export function contactMergeText(contact: object | null | undefined, field: string, words?: { spot?: MergeSpot | undefined; country?: string | undefined }): string | null | undefined {
  const value = contactMergeValue(contact, field);
  if (value === undefined) return undefined;
  const text = mergeText(value);
  return text !== null && words?.country !== undefined && contactPhoneField(field) ? phoneAt(text, words.spot, words.country) : text;
}

export function contactPhoneField(field: string): boolean {
  return contactMergeField(field)?.key === 'phone';
}

export async function contactPhoneCountry(db: ClientBase, place: Place, used: readonly string[]): Promise<string | undefined> {
  return used.some(contactPhoneField) ? phoneCountry(db, place) : undefined;
}

export function phoneAt(phone: string, spot: MergeSpot | undefined, country: string | null): string {
  if (spot?.inQuery === true) return encodeURIComponent(phone);
  if (spot?.inLink === true || spot?.asData === true) return phone;
  return displayPhone(phone, country);
}

export const SENDER_MERGE_FIELDS: readonly { name: string; label: string; aliases: readonly string[] }[] = [
  { name: 'user.name', label: 'Your name', aliases: [] },
  { name: 'user.first_name', label: 'Your first name', aliases: ['user.firstName'] },
  { name: 'user.last_name', label: 'Your last name', aliases: ['user.lastName'] },
  { name: 'user.email', label: 'Your email', aliases: [] },
  { name: 'business.name', label: 'Business name', aliases: ['sub_account.name'] },
  { name: 'business.phone', label: 'Business phone', aliases: ['sub_account.phone'] },
];

const SENDER = new Map<string, string>();
for (const f of SENDER_MERGE_FIELDS) for (const spelling of [f.name, ...f.aliases]) SENDER.set(senderKey(spelling), f.name);

function senderKey(field: string): string {
  const [namespace = '', ...rest] = field.trim().split('.');
  return `${mergeKey(namespace)}.${mergeKey(rest.join('.'))}`;
}

export function senderMergeField(field: string): string | undefined {
  return SENDER.get(senderKey(field));
}

const NUMBERS_READ = 'phone-numbers.list';

async function businessPhone(context: ToolContext): Promise<string | undefined> {
  if (context.tenant.subAccountId === null) return undefined;
  const listed = await context.tools.call(NUMBERS_READ, {});
  if (!listed.ok) return undefined;
  const numbers = ((listed.data as { numbers?: { number?: unknown; status?: unknown; default?: unknown }[] }).numbers ?? []).filter((n) => n.status === 'active' && typeof n.number === 'string');
  const chosen = numbers.find((n) => n.default === true) ?? numbers[0];
  return typeof chosen?.number === 'string' ? chosen.number : undefined;
}

export async function senderMergeValues(context: ToolContext, db: ClientBase, place: Place, used?: readonly string[]): Promise<(field: string, spot?: MergeSpot) => string | undefined> {
  const named = used === undefined ? null : new Set(used.flatMap((f) => senderMergeField(f) ?? []));
  const wants = (name: string) => named === null || named.has(name);
  const values = new Map<string, string>();
  const dialled = new Map<string, string>();
  const userId = actingUser(context.tenant);
  if (userId !== null && ['user.name', 'user.first_name', 'user.last_name', 'user.email'].some(wants)) {
    const user = await one<{ name: string; first_name: string; last_name: string; email: string }>(db, 'SELECT name, first_name, last_name, email FROM users WHERE account_id = $1 AND id = $2', [place.accountId, userId]);
    if (user) {
      values.set('user.name', user.name);
      values.set('user.first_name', user.first_name);
      values.set('user.last_name', user.last_name);
      values.set('user.email', user.email);
    }
  }
  if (wants('business.name')) {
    const business = await one<{ name: string }>(db, 'SELECT name FROM sub_accounts WHERE id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
    if (business) values.set('business.name', business.name);
  }
  if (named?.has('business.phone') === true) {
    const phone = await businessPhone(context);
    if (phone !== undefined) {
      dialled.set('business.phone', phone);
      values.set('business.phone', displayPhone(phone, await phoneCountry(db, place)));
    }
  }
  return (field, spot) => {
    const name = senderMergeField(field);
    if (name === undefined) return undefined;
    const dial = spot?.inLink === true || spot?.asData === true ? dialled.get(name) : undefined;
    if (dial !== undefined && spot?.inQuery === true) return encodeURIComponent(dial);
    return dial ?? values.get(name);
  };
}

const isHours = (field: string) => BUSINESS_HOURS_FIELDS.includes(field.trim().toLowerCase());
const isCustomValue = (field: string) => field.trim().toLowerCase().startsWith(CUSTOM_VALUE_FIELD);

export function customValueField(field: string): boolean {
  return isCustomValue(field) || isHours(field) || senderMergeField(field) !== undefined;
}

export async function customValuesFor(context: ToolContext, used: readonly string[]): Promise<(field: string, spot?: MergeSpot) => string | undefined> {
  if (!used.some(customValueField)) return () => undefined;
  const values = new Map<string, string>();
  let hours: string | undefined;
  if (used.some((f) => isCustomValue(f) || isHours(f))) {
    const listed = await context.tools.call('custom-values.list', {});
    if (listed.ok) {
      const data = listed.data as { customValues: { id: string; value: string }[]; businessHours?: string | null };
      for (const v of data.customValues) values.set(v.id.toLowerCase(), v.value);
      hours = data.businessHours ?? undefined;
    }
  }
  const sender = used.some((f) => senderMergeField(f) !== undefined) ? await senderMergeValues(context, dbOf(context), placeOf(context.tenant), used) : () => undefined;
  return (field, spot) => {
    const name = field.trim().toLowerCase();
    if (isHours(name)) return hours;
    if (name.startsWith(CUSTOM_VALUE_FIELD)) return values.get(name.slice(CUSTOM_VALUE_FIELD.length));
    return sender(field, spot);
  };
}

export function canonicalMergeField(field: string): string {
  const standardField = contactMergeField(field);
  if (standardField) return standardField.name;
  const part = contactPart(field);
  if (part !== null) return `contact.${part.key}`;
  return senderMergeField(field) ?? field.trim().toLowerCase();
}

export interface MergeNames {
  readonly customFieldKeys: ReadonlySet<string>;
  readonly customValueIds: ReadonlySet<string>;
}

export function knowsMergeField(field: string, names: MergeNames, options: { sender?: boolean } = {}): boolean {
  const lower = field.trim().toLowerCase();
  if (lower.startsWith(CUSTOM_VALUE_FIELD)) return names.customValueIds.has(lower.slice(CUSTOM_VALUE_FIELD.length));
  if (BUSINESS_HOURS_FIELDS.includes(lower)) return true;
  if (options.sender !== false && senderMergeField(field) !== undefined) return true;
  const part = contactPart(field);
  if (part === null) return false;
  if (!part.custom && STANDARD.has(part.key)) return true;
  return names.customFieldKeys.has(part.key);
}

interface CustomFieldShown {
  key: string;
  name: string;
}
interface CustomValueShown {
  id: string;
  name: string;
}

async function customFieldsShown(context: ToolContext): Promise<CustomFieldShown[]> {
  const listed = await context.tools.call('custom-fields.list', { kind: 'contact' });
  if (!listed.ok) return [];
  return ((listed.data as { fields?: { key?: unknown; name?: unknown }[] }).fields ?? []).flatMap((f) => (typeof f.key === 'string' ? [{ key: f.key, name: typeof f.name === 'string' ? f.name : f.key }] : []));
}

async function customValuesShown(context: ToolContext): Promise<CustomValueShown[]> {
  if (context.tenant.subAccountId === null) return [];
  const listed = await context.tools.call('custom-values.list', {});
  if (!listed.ok) return [];
  return ((listed.data as { customValues?: { id?: unknown; name?: unknown }[] }).customValues ?? []).flatMap((v) => (typeof v.id === 'string' ? [{ id: v.id, name: typeof v.name === 'string' ? v.name : v.id }] : []));
}

export async function mergeNamesFor(context: ToolContext, fields?: readonly string[]): Promise<MergeNames> {
  const needsFields = fields === undefined || fields.some((f) => {
    const part = contactPart(f);
    return part !== null && (part.custom || !STANDARD.has(part.key));
  });
  const needsValues = fields === undefined || fields.some((f) => f.trim().toLowerCase().startsWith(CUSTOM_VALUE_FIELD));
  return {
    customFieldKeys: new Set(needsFields ? (await customFieldsShown(context)).map((f) => mergeKey(f.key)) : []),
    customValueIds: new Set(needsValues ? (await customValuesShown(context)).map((v) => v.id.toLowerCase()) : []),
  };
}

export async function unknownMergeFields(context: ToolContext, fields: readonly string[], options: { sender?: boolean; also?: (field: string) => boolean } = {}): Promise<string[]> {
  const asked = [...new Set(fields.map((f) => f.trim()).filter((f) => f !== ''))].filter((f) => !(options.also?.(f) ?? false));
  if (asked.length === 0) return [];
  const names = await mergeNamesFor(context, asked);
  return asked.filter((f) => !knowsMergeField(f, names, options));
}

export const OfferedMergeField = z.object({
  name: z.string(),
  label: z.string(),
  group: z.enum(['contact', 'custom-field', 'custom-value', 'sender']),
  aliases: z.array(z.string()),
});
export type OfferedMergeField = z.infer<typeof OfferedMergeField>;

export async function offeredMergeFields(context: ToolContext, options: { sender?: boolean } = {}): Promise<OfferedMergeField[]> {
  const out: OfferedMergeField[] = CONTACT_MERGE_FIELDS.map((f) => ({ name: f.name, label: f.label, group: 'contact' as const, aliases: [...f.aliases] }));
  for (const f of await customFieldsShown(context)) {
    const key = mergeKey(f.key);
    if (STANDARD.has(key)) continue;
    const spellings = [`contact.${f.key}`, `contact.fields.${f.key}`, `record.fields.${f.key}`].filter((s) => s !== `contact.${key}`);
    out.push({ name: `contact.${key}`, label: f.name, group: 'custom-field', aliases: [...new Set(spellings)] });
  }
  for (const v of await customValuesShown(context)) out.push({ name: `${CUSTOM_VALUE_FIELD}${v.id}`, label: v.name, group: 'custom-value', aliases: [] });
  out.push({ name: 'business.hours', label: 'Business hours', group: 'custom-value', aliases: ['hours'] });
  if (options.sender !== false) for (const f of SENDER_MERGE_FIELDS) out.push({ name: f.name, label: f.label, group: 'sender', aliases: [...f.aliases] });
  return out;
}
