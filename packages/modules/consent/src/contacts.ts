// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { findRecords, canSee, invalid, notFound, type Place } from '@mados/record-core';
import { normaliseEmail } from '@mados/shared';
import { ToolError, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { channelOf, sameChannel } from './channels.ts';
import type { Destination, PostalAddress } from './schemas.ts';

export interface ContactInfo {
  id: string;
  phone: string | null;
  email: string | null;
  phones: { value: string }[];
  emails: { value: string }[];
  handles: { channel: string; value: string }[];
  address: PostalAddress | null;
  timeZone: string | null;
  dnd: string[];
}

export const ADDRESSES = 'contacts.addresses.get';

export const ADDRESSES_MANY = 'contacts.addresses.list';

export const HOLDERS = 'contacts.holders.find';

export async function holdersDnd(context: ToolContext, destination: { phone: string } | { email: string } | { handle: unknown }): Promise<string[]> {
  if ('handle' in destination) return [];
  const result = await context.tools.call(HOLDERS, 'phone' in destination ? { phone: destination.phone } : { email: destination.email });
  if (!result.ok) throw new ToolError(result.error);
  const holders = (result.data as { holders?: { dnd?: string[] }[] }).holders ?? [];
  return [...new Set(holders.flatMap((h) => h.dnd ?? []))];
}

export async function contactOf(context: ToolContext, id: string, read: 'contacts.get' | typeof ADDRESSES = 'contacts.get'): Promise<ContactInfo> {
  const result = await context.tools.call(read, { id });
  if (!result.ok) {
    if (result.error.code === 'not_found') throw notFound();
    throw new ToolError(result.error);
  }
  const data = result.data as Partial<ContactInfo> & { id: string };
  return {
    id: data.id,
    phone: data.phone ?? null,
    email: data.email ?? null,
    phones: data.phones ?? [],
    emails: data.emails ?? [],
    handles: data.handles ?? [],
    address: data.address ?? null,
    timeZone: data.timeZone ?? null,
    dnd: data.dnd ?? [],
  };
}

export async function requireContact(context: ToolContext, db: ClientBase, place: Place, id: string): Promise<void> {
  const record = (await findRecords(db, place, [id])).get(id);
  if (!record || record.kind !== 'contact' || record.deletedAt !== null || !canSee(context, record)) throw notFound();
}

export async function wasErased(context: ToolContext, id: string): Promise<boolean> {
  const result = await context.tools.call('contacts.erasures.get', { id });
  return result.ok;
}

function phonesOf(contact: ContactInfo): string[] {
  return [...new Set([contact.phone, ...contact.phones.map((p) => p.value)].filter((v): v is string => typeof v === 'string' && v !== ''))];
}

function emailsOf(contact: ContactInfo): string[] {
  const all = [contact.email, ...contact.emails.map((x) => x.value)].map((e) => (e ? normaliseEmail(e) : null));
  return [...new Set(all.filter((e): e is string => e !== null))];
}

function handlesOf(contact: ContactInfo, channel: string | null): Destination[] {
  return contact.handles.filter((h) => channel === null || sameChannel(h.channel, channel)).map((h) => ({ handle: { channel: h.channel, value: h.value } }));
}

export function destinationsOf(contact: ContactInfo, channel: string | null): Destination[] {
  const phones: Destination[] = phonesOf(contact).map((phone) => ({ phone }));
  const emails: Destination[] = emailsOf(contact).map((email) => ({ email }));
  if (channel === null) return [...phones, ...emails, ...handlesOf(contact, null)];
  switch (channelOf(channel).reach) {
    case 'phone':
      return phones;
    case 'email':
      return emails;
    case 'handle':
      return handlesOf(contact, channel);
  }
}

export function primaryFor(contact: ContactInfo, channel: string | null): Destination | null {
  if (channel !== null) {
    const own = destinationsOf(contact, channel)[0];
    if (own) return own;
    if (channelOf(channel).reach !== 'handle') return null;
  }
  return destinationsOf(contact, 'sms')[0] ?? destinationsOf(contact, 'email')[0] ?? null;
}

export function checkDestinationKind(destination: Destination, channel: string | null, path = 'destination'): void {
  const reach = channel === null ? null : channelOf(channel).reach;
  if ('phone' in destination) {
    if (reach === 'email') throw invalid(path, 'An email needs an email address, not a phone number.');
  } else if ('email' in destination) {
    if (reach === 'phone') throw invalid(path, `A ${channel ?? ''} needs a phone number, not an email address.`);
  } else if (channel !== null && !sameChannel(destination.handle.channel, channel)) {
    throw invalid(path, `A ${channel} message goes to the person's ${channel} handle, not a ${destination.handle.channel} one.`);
  }
}

export function holdsDestination(contact: ContactInfo, destination: Destination): boolean {
  if ('phone' in destination) return phonesOf(contact).includes(destination.phone);
  if ('email' in destination) return emailsOf(contact).includes(normaliseEmail(destination.email) ?? destination.email);
  return handlesOf(contact, destination.handle.channel).some((d) => 'handle' in d && d.handle.value === destination.handle.value);
}

export function checkDestination(contact: ContactInfo, destination: Destination, channel: string | null, path = 'destination'): void {
  checkDestinationKind(destination, channel, path);
  if (holdsDestination(contact, destination)) return;
  if ('phone' in destination) throw invalid(path, `${destination.phone} is not one of the Contact's phone numbers.`);
  if ('email' in destination) throw invalid(path, `${destination.email} is not one of the Contact's email addresses.`);
  throw invalid(path, `${destination.handle.value} is not one of the Contact's ${destination.handle.channel} handles.`);
}
