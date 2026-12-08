// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ChannelAccount } from './conversations.ts';
import { ChannelKind, Id, Instant } from './shared-stage3.ts';
import { contract, z } from './shared.ts';

export const ChannelAbility = z.enum(['text', 'media', 'templates', 'buttons', 'comments', 'typing', 'calls']);

export const ChannelInfo = z.object({
  channel: ChannelKind,
  name: z.string(),
  tier: z.enum(['built-in', 'app']),
  abilities: z.array(ChannelAbility),
  replyWindowHours: z.number().positive().nullable(),
  personWritesFirst: z.boolean(),
  unavailableIn: z.array(z.string()),
  rules: z.string(),
  connectedAccounts: z.number().int().nonnegative(),
});

export const ChannelList = contract({
  name: 'channels.list',
  input: z.object({ channel: z.string().optional() }),
  output: z.object({ channels: z.array(ChannelInfo) }),
  errors: { forbidden: 'no view in Conversations', invalid_input: 'fields[].path "channel": not a Channel here (the message says so)' },
});

export const ChannelAccountDetail = ChannelAccount.extend({
  businessApp: z.boolean(),
  waiting: z.object({ reason: z.string(), until: Instant.nullable() }).nullable(),
});

export const ChannelAccountGet = contract({
  name: 'channel-accounts.get',
  input: z.object({ id: Id }),
  output: ChannelAccountDetail,
  errors: { forbidden: 'no view in Conversations' },
});

const WidgetKey = z.string().min(1);
const VisitorToken = z.string().min(24);

export const VisitorOpen = contract({
  name: 'live-chat.visitor.open',
  input: z.object({ widgetKey: WidgetKey, visitorToken: VisitorToken.optional(), pageUrl: z.string().optional() }),
  output: z.object({ visitorToken: VisitorToken, resumed: z.boolean() }),
  errors: { invalid_input: 'fields[].path "widgetKey": the widget is disconnected (the message says the chat is not available)', unauthenticated: 'a key that names no widget', forbidden: 'a pageUrl on a website the widget does not allow' },
});

export const VisitorWrite = contract({
  name: 'live-chat.visitor.write',
  input: z.object({ widgetKey: WidgetKey, visitorToken: VisitorToken, body: z.string() }),
  output: z.object({ messageId: Id, at: Instant }),
  errors: {
    invalid_input: 'fields[].path "body": empty, or longer than 5,000 characters (the message names the limit); "widgetKey": the widget is disconnected',
    unauthenticated: 'a visitorToken that names no chat of this widget',
    quota_exceeded: 'too many messages from this visitor at once; retryAfterSeconds says when to try again',
  },
});

export const VisitorDetails = contract({
  name: 'live-chat.visitor.details',
  input: z.object({ widgetKey: WidgetKey, visitorToken: VisitorToken, name: z.string().optional(), email: z.string().optional(), phone: z.string().optional() }),
  output: z.object({ saved: z.literal(true) }),
  errors: { invalid_input: 'fields[].path "email" or "phone": not an address or number', unauthenticated: 'a visitorToken that names no chat of this widget' },
});

export const VisitorMessage = z.object({
  body: z.string(),
  from: z.enum(['visitor', 'staff', 'ai']),
  at: Instant,
  buttons: z.array(z.object({ text: z.string(), value: z.string() })).default([]),
});

export const VisitorRead = contract({
  name: 'live-chat.visitor.read',
  input: z.object({ widgetKey: WidgetKey, visitorToken: VisitorToken }),
  output: z.object({
    messages: z.array(VisitorMessage),
    typing: z.boolean(),
    aiNotice: z.boolean(),
  }),
  errors: { unauthenticated: 'a visitorToken that names no chat of this widget' },
});
