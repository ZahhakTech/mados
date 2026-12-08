// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { whatsAppError } from '@mados/shared/whatsapp';
import { TELNYX_STOP } from './telnyx-event.ts';

export function carrierBlockCode(code: string | null | undefined): string | null {
  if (code === TELNYX_STOP) return '40300';
  return code === '21610' ? code : null;
}

export const FAILED_FEE_EXEMPT: ReadonlySet<string> = new Set([
  '12400', '20500', '20504', '30103', '30500', '63010', '63012', '30036', '30002', '30454', '63038', '90010', '30044', '30450', '21408',
  '63013', '63018', '63021', '63024', '63032', '63049', '30008', '30610', '30640',
]);

export const PRECHECK_BILLED: ReadonlySet<string> = new Set(['21211', '21610', '21614']);

export const FAILED_TEXT = 'sms.failed';

export function carrierBlocked(code: string): string {
  return `The carrier refused it because the person opted out by replying STOP (error ${code}): they must text START to get texts again.`;
}

const CARRIER_ERRORS: Readonly<Record<string, string>> = {
  '30003': "The person's phone is unreachable: it is switched off or out of coverage. Try again later, or reach them another way.",
  '30004': 'The person blocked texts from this number, or their carrier did. Reach them another way.',
  '30005': 'The number does not exist or is no longer in service. Check the number.',
  '30006': 'The number cannot receive texts: it is a landline or its carrier is unreachable. Call them instead.',
  '30007': 'The carrier filtered it as likely spam. Make the text clearly from your business, avoid link shorteners and heavy capitals, and make sure the number is in an approved A2P campaign.',
  '30008': 'The carrier could not deliver it and gave no reason. Try again later.',
};

export function carrierError(code: string | null | undefined, reason: string | null | undefined): string | null {
  const known = code ? CARRIER_ERRORS[code] : undefined;
  if (known === undefined) return null;
  return `${known}${reason ? ` (${reason})` : ''} (error ${code})`;
}

export const WHATSAPP_MARKETING_OFF = '131050';

export function optOutReported(channel: string, code: string | null | undefined): boolean {
  return carrierBlockCode(code) !== null || (channel === 'whatsapp' && code === WHATSAPP_MARKETING_OFF);
}

export function deliveryError(channel: string, code: string | null | undefined, reason: string | null | undefined): string | null {
  return channel === 'whatsapp' ? whatsAppError(code, reason) : carrierError(code, reason);
}

export function mmsAsLink(to: string): boolean {
  return /^\+/.test(to) && !to.startsWith('+1');
}

export const SENT_AS_LINK = "Sent as a text with a short-lived link to the file: this phone's carrier does not take MMS from our numbers.";

export const COMMENT_GONE = '100';

export function postAddress(channel: string, postId: string): string | null {
  return channel === 'facebook' && /^[0-9]{1,30}_[0-9]{1,30}$/.test(postId) ? `https://www.facebook.com/${postId}` : null;
}

export const COMMENTS_IN_THREAD: ReadonlySet<string> = new Set(['facebook', 'instagram']);

export type ChannelAbility = 'text' | 'media' | 'templates' | 'buttons' | 'comments' | 'typing' | 'calls';

export interface ChannelRules {
  channel: string;
  name: string;
  tier: 'built-in' | 'app';
  abilities: ChannelAbility[];
  replyWindowHours: number | null;
  humanReplyHours: number | null;
  privateReplyHours: number | null;
  personWritesFirst: boolean;
  unavailableIn: string[];
  rules: string;
  writeFirst: string | null;
  whereUnavailable: string | null;
}

export const BUILT_IN: readonly ChannelRules[] = [
  {
    channel: 'sms',
    name: 'SMS',
    tier: 'built-in',
    abilities: ['text', 'media', 'calls'],
    replyWindowHours: null,
    humanReplyHours: null,
    privateReplyHours: null,
    personWritesFirst: false,
    unavailableIn: [],
    rules: 'Texts go from a connected number to any mobile number with consent. Pictures go as MMS where the carrier takes them. Replies of STOP and the like opt the person out.',
    writeFirst: null,
    whereUnavailable: null,
  },
  {
    channel: 'email',
    name: 'Email',
    tier: 'built-in',
    abilities: ['text', 'media'],
    replyWindowHours: null,
    humanReplyHours: null,
    privateReplyHours: null,
    personWritesFirst: false,
    unavailableIn: [],
    rules: 'Email goes from a verified sender address. Marketing email carries an unsubscribe link; bounces and complaints stop later sends to the address.',
    writeFirst: null,
    whereUnavailable: null,
  },
  {
    channel: 'whatsapp',
    name: 'WhatsApp',
    tier: 'built-in',
    abilities: ['text', 'media', 'templates', 'buttons', 'calls'],
    replyWindowHours: 24,
    humanReplyHours: null,
    privateReplyHours: null,
    personWritesFirst: false,
    unavailableIn: [],
    rules:
      "Free-form replies go within 24 hours of the person's last message. After that, or to start a conversation, only a template WhatsApp approved can go. Meta charges each delivered template by its category (marketing, utility, authentication) and the person's country, a utility one inside the 24 hours too; free-form replies are free for a number's first 1,000 a month. A number can stay on the WhatsApp Business app while connected here.",
    writeFirst: null,
    whereUnavailable: null,
  },
  {
    channel: 'facebook',
    name: 'Messenger',
    tier: 'built-in',
    abilities: ['text', 'media', 'buttons', 'comments'],
    replyWindowHours: 24,
    humanReplyHours: 7 * 24,
    privateReplyHours: 7 * 24,
    personWritesFirst: true,
    unavailableIn: [],
    rules:
      "The person must write first: a page cannot start a conversation. Replies go within 24 hours of the person's last direct message; after that only a person on the team replying in the app may answer, for up to 7 days; an automatic reply, such as an AI agent's or a workflow's, is refused. A comment on the page's posts opens no reply window: it can be answered on the post at any time, or once in private within 7 days of it.",
    writeFirst: 'A reply on Messenger can go from here only after the person writes to your page, and they have not written since the page was connected. Reply from the Messenger app, or wait for their next message.',
    whereUnavailable: null,
  },
  {
    channel: 'instagram',
    name: 'Instagram',
    tier: 'built-in',
    abilities: ['text', 'media', 'comments'],
    replyWindowHours: 24,
    humanReplyHours: 7 * 24,
    privateReplyHours: 7 * 24,
    personWritesFirst: true,
    unavailableIn: [],
    rules:
      "The person must write first: the business cannot start a conversation. Replies go within 24 hours of the person's last direct message; after that only a person on the team replying in the app may answer, for up to 7 days; an automatic reply, such as an AI agent's or a workflow's, is refused. A comment on the account's posts opens no reply window: it can be answered on the post at any time, or once in private within 7 days of it. Only a professional account connects.",
    writeFirst: 'A reply on Instagram can go from here only after the person writes to you, and they have not written since this account was connected. Reply from the Instagram app, or wait for their next message.',
    whereUnavailable: null,
  },
  {
    channel: 'telegram',
    name: 'Telegram',
    tier: 'built-in',
    abilities: ['text', 'media'],
    replyWindowHours: null,
    humanReplyHours: null,
    privateReplyHours: null,
    personWritesFirst: true,
    unavailableIn: [],
    rules: 'The person must write first: they start a chat with the bot, and only then can it reply, with no time limit. A person who blocks the bot gets nothing more from it.',
    writeFirst: 'There is no conversation with this person on Telegram yet. The person must start a chat with the Telegram bot first: a bot cannot write first.',
    whereUnavailable: null,
  },
  {
    channel: 'tiktok',
    name: 'TikTok',
    tier: 'built-in',
    abilities: ['text', 'media', 'comments'],
    replyWindowHours: 48,
    humanReplyHours: null,
    privateReplyHours: null,
    personWritesFirst: true,
    unavailableIn: ['GB', 'EEA', 'CH'],
    rules:
      "The person must write first, and replies must go within TikTok's 48-hour window after their last message. Only business accounts linked to TikTok for Business connect. TikTok does not offer its messaging to accounts registered in the UK, the EEA or Switzerland.",
    writeFirst: 'There is no conversation with this person on TikTok yet. TikTok needs the person to write first: the business cannot start a conversation.',
    whereUnavailable: 'TikTok does not offer its messaging to accounts registered in the UK, the EEA or Switzerland.',
  },
  {
    channel: 'live-chat',
    name: 'live chat',
    tier: 'built-in',
    abilities: ['text', 'media', 'typing'],
    replyWindowHours: null,
    humanReplyHours: null,
    privateReplyHours: null,
    personWritesFirst: true,
    unavailableIn: [],
    rules: 'A visitor starts the chat from the widget on a page. Replies reach only that visitor, on the device they chatted from; internal comments never do.',
    writeFirst: 'There is no conversation with this person on live chat yet. The visitor must start the chat from the widget first.',
    whereUnavailable: null,
  },
];

const BY_CHANNEL = new Map(BUILT_IN.map((c) => [c.channel, c]));

export function rulesOf(channel: string): ChannelRules | null {
  if (channel === 'mms' || channel === 'call') return BY_CHANNEL.get('sms') ?? null;
  return BY_CHANNEL.get(channel) ?? null;
}

export function appChannel(channel: string, name: string, abilities: readonly string[]): ChannelRules {
  const known = new Set<string>(['text', 'media', 'templates', 'buttons', 'comments', 'typing', 'calls']);
  const carried = abilities.map((a) => (a === 'messages' ? 'text' : a)).filter((a): a is ChannelAbility => known.has(a));
  return {
    channel,
    name,
    tier: 'app',
    abilities: carried.length ? [...new Set(carried)] : ['text'],
    replyWindowHours: null,
    humanReplyHours: null,
    privateReplyHours: null,
    personWritesFirst: false,
    unavailableIn: [],
    rules: `${name} is added by an App: the App's server sends and receives its messages, and its own rules apply.`,
    writeFirst: null,
    whereUnavailable: null,
  };
}

export function whatsAppNumbers(id: string): string[] {
  const d = id.replace(/^\+/, '');
  if (/^521\d{10}$/.test(d)) return [`+52${d.slice(3)}`];
  if (/^55\d{2}9[6-9]\d{7}$/.test(d)) return [`+${d}`, `+${d.slice(0, 4)}${d.slice(5)}`];
  if (/^55\d{2}[6-9]\d{7}$/.test(d)) return [`+${d.slice(0, 4)}9${d.slice(4)}`, `+${d}`];
  return [`+${d}`];
}

export function whatsAppForms(number: string): string[] {
  const d = number.replace(/^\+/, '');
  return [...new Set([`+${d}`, ...whatsAppNumbers(number), ...(/^52\d{10}$/.test(d) ? [`+521${d.slice(2)}`] : [])])];
}
