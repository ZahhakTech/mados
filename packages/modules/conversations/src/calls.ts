// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Buffer } from 'node:buffer';
import { isE164 } from '@mados/shared/phone';
import { notFound } from '@mados/record-core';
import { ToolError, setupProblem, type CallResult, type ToolContext } from '@mados/tools';
import type { JsonObject } from '@mados/outbox';

export async function callTool(context: ToolContext, name: string, input: unknown, key?: string): Promise<CallResult> {
  return context.tools.call(name, input, key === undefined ? {} : { key });
}

export async function mustCall<T>(context: ToolContext, name: string, input: unknown): Promise<T> {
  const result = await callTool(context, name, input);
  if (!result.ok) throw new ToolError(result.error);
  return result.data as T;
}

export const WHATSAPP_CALLS = 'phone.whatsapp-numbers.add';

export async function takeWhatsAppCalls(context: ToolContext, account: { id: string; number: string; name: string }): Promise<void> {
  await callTool(context, WHATSAPP_CALLS, { channelAccountId: account.id, number: account.number, name: account.name });
}

export const SMS_ESTIMATE = 'phone.sms.estimate';

export interface SmsVerdict {
  footer: string | null;
  lookup: 'needed' | null;
  refuse: string | null;
  stop: { reason: string; attention: { kind: string; title: string; detail: string; about: { kind: string; id: string }; fix: { label: string; tool: string | null; input: JsonObject | null; url: string | null }; right?: { module: string; action: string } } } | null;
}

export async function smsVerdict(context: ToolContext, input: { body: string; contactId: string; channelAccountId: string; to: string; replies?: boolean; mms?: boolean }): Promise<SmsVerdict> {
  const result = await callTool(context, SMS_ESTIMATE, input);
  if (!result.ok) return { footer: null, stop: null, lookup: null, refuse: null };
  const data = result.data as Partial<SmsVerdict>;
  const footer = data.footer ?? null;
  return { footer: footer === null || footer.trim() === '' ? null : footer, stop: data.stop ?? null, lookup: data.lookup ?? null, refuse: data.refuse ?? null };
}

export async function callsOnly(context: ToolContext, channelAccountId: string): Promise<void> {
  const result = await callTool(context, SMS_ESTIMATE, { body: '', channelAccountId });
  if (!result.ok && result.error.code === 'invalid_input') throw new ToolError(result.error);
}

export const PHONE_LOOKUP = 'phone-lookups.run';

export const EMAIL_RETRY = 'email.retry';
export async function lookUpPhone(context: ToolContext, input: { contactId: string; phone: string }): Promise<boolean> {
  return (await callTool(context, PHONE_LOOKUP, input)).ok;
}

export async function textingNumber(context: ToolContext, contactId: string, to: string | null, replies = false): Promise<string | null> {
  const result = await callTool(context, SMS_ESTIMATE, { body: '', contactId, ...(to === null ? {} : { to }), ...(replies ? { replies } : {}) });
  if (!result.ok) return null;
  const from = (result.data as { from?: { channelAccountId?: unknown } | null }).from;
  return typeof from?.channelAccountId === 'string' ? from.channelAccountId : null;
}

export const SMS_INBOUND = 'phone.sms.inbound';

export async function textScreen(context: ToolContext, input: { channelAccountId: string; from: string }): Promise<{ blocked: boolean; fromUser: string | null }> {
  const result = await callTool(context, SMS_INBOUND, input);
  if (!result.ok) return { blocked: false, fromUser: null };
  const data = result.data as { blocked?: unknown; fromUser?: unknown };
  return { blocked: data.blocked === true, fromUser: typeof data.fromUser === 'string' ? data.fromUser : null };
}

export async function forwardedReply(context: ToolContext, input: { channelAccountId: string; from: string; body: string }): Promise<void> {
  const result = await callTool(context, 'phone.texts.reply', input);
  if (!result.ok && result.error.code !== 'unknown_tool') throw new ToolError(result.error);
}

export async function forwardText(context: ToolContext, input: { channelAccountId: string; messageId: string; contactId: string; contactName: string; body: string }): Promise<void> {
  const result = await callTool(context, 'phone.texts.forward', input);
  if (!result.ok && result.error.code !== 'unknown_tool') throw new ToolError(result.error);
}

export interface ContactInfo {
  id: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  emails?: { value: string }[];
  phones?: { value: string }[];
  handles?: { channel: string; value: string }[];
  city?: string | null;
  companyName?: string | null;
  fields?: Record<string, unknown>;
  ownerId: string | null;
  followerIds: string[];
  timeZone?: string | null;
}

export async function contactOf(context: ToolContext, id: string): Promise<ContactInfo | null> {
  const result = await callTool(context, 'contacts.get', { id });
  if (result.ok) return result.data as ContactInfo;
  if (result.error.code === 'not_found') return null;
  throw new ToolError(result.error);
}

export async function contactLooksOf(context: ToolContext, id: string): Promise<{ version: number; firstName: string | null; lastName: string | null; photoFileId: string | null } | null> {
  const result = await callTool(context, 'contacts.get', { id });
  if (!result.ok) {
    if (result.error.code === 'not_found') return null;
    throw new ToolError(result.error);
  }
  const data = result.data as { version: number; firstName?: string | null; lastName?: string | null; photoFileId?: string | null };
  return { version: data.version, firstName: data.firstName ?? null, lastName: data.lastName ?? null, photoFileId: data.photoFileId ?? null };
}

export async function nameContact(context: ToolContext, input: { id: string; version: number; firstName: string | null; lastName: string | null }, purpose = 'network-name'): Promise<number | null> {
  const result = await callTool(context, 'contacts.update', { id: input.id, version: input.version, firstName: input.firstName ?? '', lastName: input.lastName }, purpose);
  return result.ok ? (result.data as { version: number }).version : null;
}

export async function pictureContact(context: ToolContext, input: { id: string; version: number; fileName: string; contentType: string; contentBase64: string }): Promise<boolean> {
  const filed = await callTool(context, 'records.files.upload', { recordId: input.id, name: input.fileName, contentType: input.contentType, contentBase64: input.contentBase64 }, 'network-picture-file');
  if (!filed.ok) return false;
  const set = await callTool(context, 'contacts.update', { id: input.id, version: input.version, photoFileId: (filed.data as { id: string }).id }, 'network-picture');
  if (set.ok) return true;
  throw new ToolError({ code: 'operation_in_progress', message: "The Contact changed while the network's picture of them was filed. Retry.", retryAfterSeconds: 1 });
}

export const ADDRESSES = 'contacts.addresses.get';

export async function reachOf(context: ToolContext, contact: ContactInfo): Promise<ContactInfo> {
  const result = await callTool(context, ADDRESSES, { id: contact.id });
  if (!result.ok) {
    if (result.error.code === 'not_found') throw notFound();
    throw new ToolError(result.error);
  }
  const all = result.data as Pick<ContactInfo, 'email' | 'phone' | 'emails' | 'phones' | 'handles' | 'timeZone'>;
  return { ...contact, email: all.email, phone: all.phone, emails: all.emails ?? [], phones: all.phones ?? [], handles: all.handles ?? [], timeZone: all.timeZone ?? null };
}

export const PERSONALIZE = 'links.personalize';

export async function personalized(context: ToolContext, text: string, contactId: string): Promise<string> {
  if (!text.includes('/go/')) return text;
  const result = await callTool(context, PERSONALIZE, { text, contactId });
  if (!result.ok) return text;
  const out = (result.data as { text?: unknown }).text;
  return typeof out === 'string' ? out : text;
}

export const USER_GET = 'users.get';
export const EMAIL_TEST = 'email.tests.send';

export async function ownAddress(context: ToolContext, userId: string): Promise<string | null> {
  const result = await callTool(context, USER_GET, { id: userId });
  if (!result.ok) return null;
  const email = (result.data as { email?: unknown }).email;
  return typeof email === 'string' && email !== '' ? email : null;
}

export async function sendTestEmail(context: ToolContext, input: { to: string; subject: string; text: string }): Promise<void> {
  const result = await callTool(context, EMAIL_TEST, { to: [input.to], subject: input.subject, text: input.text });
  if (!result.ok) throw new ToolError(result.error);
}

export const USERS_HELD = 'users.addresses.held';

export async function usersOwn(context: ToolContext, address: string): Promise<boolean> {
  const result = await callTool(context, USERS_HELD, { address });
  return result.ok && (result.data as { held?: unknown }).held === true;
}

export class UsersOwnAddress extends ToolError {
  constructor() {
    super({ code: 'not_found', message: "That address is one of this Sub-account's own Users', so no Contact is made from what it sent." });
  }
}

export async function contactsWith(context: ToolContext, field: 'phone' | 'email', value: string): Promise<ContactInfo[]> {
  const result = await callTool(context, 'contacts.list', { filter: { field, op: 'is', value }, limit: 20, count: false });
  if (!result.ok) throw new ToolError(result.error);
  return (result.data as { contacts: ContactInfo[] }).contacts;
}

const normalAddress = (address: string): string => address.trim().toLowerCase();

export function isOwnAddress(contact: ContactInfo, address: string): boolean {
  const all = [contact.email, contact.phone, ...(contact.emails ?? []).map((e) => e.value), ...(contact.phones ?? []).map((p) => p.value), ...(contact.handles ?? []).map((h) => h.value)];
  return all.some((own) => typeof own === 'string' && own !== '' && normalAddress(own) === normalAddress(address));
}

export interface ConsentDecision {
  allowed: boolean;
  message: string;
  fix: string | null;
}

export async function consentFor(context: ToolContext, input: { contactId: string | null; destination: Destination | null; channel: string; purpose: string }): Promise<ConsentDecision> {
  const result = await callTool(context, 'consent.check', {
    ...(input.contactId === null ? {} : { contactId: input.contactId }),
    ...(input.destination ? { destination: input.destination } : {}),
    channel: input.channel,
    purpose: input.purpose,
  });
  if (!result.ok) {
    return { allowed: false, message: `Not sent: the consent check could not run (${result.error.message}), and nothing is sent without it.`, fix: null };
  }
  const decision = result.data as { allowed: boolean; message?: string; fix?: string | null };
  return { allowed: decision.allowed === true, message: decision.message ?? '', fix: decision.fix ?? null };
}

export type Destination = { phone: string } | { email: string } | { handle: { channel: string; value: string } };

const PHONE_REACH = new Set(['sms', 'mms', 'whatsapp', 'call']);

export const consentChannel = (channel: string): string => (channel === 'mms' ? 'sms' : channel);

export function destinationFor(channel: string, address: string): Destination {
  if (PHONE_REACH.has(channel)) return { phone: address };
  if (channel === 'email') return { email: address.toLowerCase() };
  if (isE164(address)) return { phone: address };
  if (/^[^\s@]+@[^\s@]+$/.test(address)) return { email: address.toLowerCase() };
  return { handle: { channel: consentChannel(channel), value: address } };
}

export const MAY_OPT_OUT = 'It starts with an opt-out word but says more, so nothing was opted out. If they want no more messages, turn on Do Not Disturb.';

export interface ConsentReading {
  who: { contactId: string; destination: Destination; channel: string; at: string };
  words: string;
  reply: { meaning: 'opt-out' | 'opt-in' | 'none'; withdraws: string[]; everyPurpose?: boolean; carrierBlocked: boolean; blocksTexts?: boolean; startsWithOptOut?: boolean };
}

export async function consentRead(context: ToolContext, m: { contactId: string; channel: string; from: string; body: string; at: string; carrier?: 'STOP' | 'START' }): Promise<ConsentReading | null> {
  const words = m.body.trim();
  if (words === '' && m.carrier === undefined) return null;
  const destination = destinationFor(m.channel, m.from);
  const channel = consentChannel(m.channel);
  const carrier = m.carrier === undefined ? {} : { carrier: m.carrier === 'STOP' ? 'opt-out' : 'opt-in' };
  const read = await callTool(context, 'consent.replies.read', { contactId: m.contactId, destination, channel, reply: (words === '' ? m.carrier ?? '' : words).slice(0, 2000), ...carrier });
  if (!read.ok) return null;
  return { who: { contactId: m.contactId, destination, channel, at: m.at }, words, reply: read.data as ConsentReading['reply'] };
}

export const PRIVATE_REPLY_WORDS = 'An email reply in a private mailbox';

export async function consentApply(context: ToolContext, reading: ConsentReading, options: { privateMail?: boolean } = {}): Promise<void> {
  const { who, reply } = reading;
  const words = options.privateMail === true ? undefined : reading.words;
  const said = words === undefined ? {} : { words };
  if (reply.meaning === 'opt-out') {
    for (const purpose of reply.withdraws) await callTool(context, 'consent.withdraw', { ...who, kind: 'opt-out', purpose, method: 'keyword', ...said });
    if (reply.everyPurpose === true) await callTool(context, 'consent.withdraw', { ...who, kind: 'opt-out', everyPurpose: true, method: 'keyword', ...said });
    if (reply.blocksTexts === true) await callTool(context, 'consent.withdraw', { ...who, kind: 'carrier-block', method: 'keyword', ...said });
  } else if (reply.meaning === 'opt-in') {
    if (reply.carrierBlocked) await callTool(context, 'consent.record', { ...who, kind: 'carrier-unblock', source: 'keyword', ...said });
    await callTool(context, 'consent.confirm', { ...who, reply: words ?? PRIVATE_REPLY_WORDS });
  }
}


export const MEDIA_FILE = 'media.files.get';
export const MEDIA_CONTENT = 'media.files.content';

export interface LibraryFile {
  fileName: string;
  contentType: string;
  content: Buffer;
}

export async function libraryFile(context: ToolContext, id: string, path: string, check: (contentType: string, size: number) => void): Promise<LibraryFile> {
  const gone = () => setupProblem(new ToolError({ code: 'invalid_input', message: 'There is no such file in the media library.', fields: [{ path, message: 'Not in the media library.' }] }));
  const got = await callTool(context, MEDIA_FILE, { id });
  if (!got.ok) throw got.error.code === 'not_found' ? gone() : new ToolError(got.error);
  const file = got.data as { contentType?: unknown; size?: unknown };
  check(typeof file.contentType === 'string' ? file.contentType : '', typeof file.size === 'number' ? file.size : 0);
  const read = await callTool(context, MEDIA_CONTENT, { id });
  if (!read.ok) throw read.error.code === 'not_found' ? gone() : new ToolError(read.error);
  const data = read.data as { name: string; contentType: string; contentBase64: string };
  const content = Buffer.from(data.contentBase64, 'base64');
  check(data.contentType, content.length);
  return { fileName: data.name, contentType: data.contentType, content };
}
