// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import * as z from 'zod';

const SID = /^[A-Z]{2}[0-9a-f]{32}$/;
const E164 = /^\+[1-9]\d{6,14}$/;
const NUMBER = /^\d{1,6}$/;
const WORD = /^[\w-]{0,64}$/;
const PARTY = /^(?:\+?[0-9]{1,20}|client:[A-Za-z0-9_]{1,121}|sip:[^\s<>"]{1,256}|anonymous|Anonymous|restricted|unknown|)$/;
const URL_FORM = /^https:\/\/\S{1,2000}$/;

type Forms = Readonly<Record<string, RegExp>>;

const INBOUND: Forms = { MessageSid: SID, AccountSid: SID, From: E164, To: E164, NumMedia: /^(?:\d|10)$/ };

const SENT_FROM = /^(?:\+[1-9]\d{6,14}|(?=[A-Za-z0-9 &+_.-]*[A-Za-z])[A-Za-z0-9 &+_.-]{1,11})$/;

const STATUS: Forms = { MessageSid: SID, AccountSid: SID, From: SENT_FROM, MessageStatus: WORD };

const VOICE: Forms = {
  CallSid: SID,
  AccountSid: SID,
  ParentCallSid: SID,
  From: PARTY,
  To: PARTY,
  CallStatus: WORD,
  CallDuration: NUMBER,
  AnsweredBy: WORD,
  Digits: /^[0-9*#wW]{0,64}$/,
  DialCallSid: SID,
  DialCallStatus: WORD,
  DialCallDuration: NUMBER,
  ErrorCode: NUMBER,
  ErrorMessage: /^[\s\S]{0,500}$/,
  RecordingSid: SID,
  RecordingUrl: URL_FORM,
  RecordingDuration: NUMBER,
  RecordingStatus: WORD,
  ConferenceSid: SID,
};

function reading(forms: Forms, required: readonly string[]): z.ZodType<Record<string, string>> {
  return z.record(z.string(), z.string()).superRefine((params, ctx) => {
    for (const name of required) if (!Object.hasOwn(params, name)) ctx.addIssue({ code: 'custom', message: `without ${name}` });
    for (const [name, form] of Object.entries(forms)) {
      const value = Object.hasOwn(params, name) ? params[name] : undefined;
      if (value !== undefined && !form.test(value)) ctx.addIssue({ code: 'custom', message: `${name} is not in its form` });
    }
  });
}

export const InboundText = reading(INBOUND, ['MessageSid', 'AccountSid', 'From', 'To']);
export const TextStatus = reading(STATUS, ['MessageSid', 'AccountSid', 'From', 'MessageStatus']);
export const VoiceParams = reading(VOICE, ['CallSid', 'AccountSid']);
export const RecordingParams = reading(VOICE, ['AccountSid', 'RecordingSid']);
export const TranscriptionParams = reading({ AccountSid: SID, CallSid: SID, TranscriptionEvent: /^[\w-]{1,64}$/ }, ['AccountSid', 'CallSid', 'TranscriptionEvent']);

const CONVERSATIONS_TAKES = new Set([
  'MessageSid',
  'AccountSid',
  'From',
  'To',
  'Body',
  'NumMedia',
  'MessageStatus',
  'ApiVersion',
  'SmsSid',
  'SmsMessageSid',
  'MessagingServiceSid',
  'SmsStatus',
  'NumSegments',
  'ErrorCode',
  'FromCity',
  'FromState',
  'FromZip',
  'FromCountry',
  'ToCity',
  'ToState',
  'ToZip',
  'ToCountry',
  'OptOutType',
]);

export function forConversations(params: Readonly<Record<string, string>>, status: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(params)) {
    if (CONVERSATIONS_TAKES.has(name) || (!status && /^Media(ContentType|Url)\d+$/.test(name))) out[name] = value;
  }
  if (status) delete out['NumMedia'];
  return out;
}

export function twilioSignature(secret: string, url: string, params: Readonly<Record<string, string>>): string {
  const signed = Object.keys(params)
    .sort()
    .map((name) => `${name}${params[name] ?? ''}`)
    .join('');
  return createHmac('sha1', secret).update(url + signed, 'utf8').digest('base64');
}

export function formParams(body: string): Record<string, string> | null {
  const out = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(body)) {
    if (out.has(name)) return null;
    out.set(name, value);
  }
  return Object.fromEntries(out);
}
