// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, PrincipalRef, RecordKind } from '@mados/record-core';
import { EMAIL_VERDICTS } from '@mados/shared';
import * as z from 'zod';
import { BoundedInstant, BoundedLocalDate, isNamedTimeZone } from '@mados/shared/local-time';

export const Instant = BoundedInstant;
export const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a colour as #rrggbb, such as #2563eb');
export const LocalDate = BoundedLocalDate;

export const ChannelKind = z.union([
  z.enum(['sms', 'mms', 'email', 'call', 'whatsapp', 'facebook', 'instagram', 'telegram', 'tiktok', 'live-chat', 'social-comment']),
  z.string().length(45).regex(/^provider:[0-9a-f-]{36}$/),
]);
export type ChannelKind = z.infer<typeof ChannelKind>;

export const EntryChannel = z.union([ChannelKind, z.literal('feedback')]);

export const Purpose = z.union([z.literal('marketing'), z.string().regex(/^informational:[a-z0-9-]+$/)]);

export const Money = z.object({ amountMicros: z.number().int(), currency: z.string().regex(/^[A-Z]{3}$/) });

export const PageInput = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() });

const TimeZone = z.string().refine(isNamedTimeZone, 'a named IANA time zone, such as Europe/London');
const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const Weekday = z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
const OpenWindow = z.object({ opens: LocalTime, closes: z.union([LocalTime, z.literal('24:00')]) });
export const BusinessHours = z.object({
  timeZone: TimeZone,
  weekly: z.array(z.object({ day: Weekday, windows: z.array(OpenWindow).min(1) })),
  exceptions: z.array(z.object({ date: LocalDate, windows: z.array(OpenWindow) })).default([]),
});
export type BusinessHours = z.infer<typeof BusinessHours>;

export const RecordRef = z.object({ kind: RecordKind, id: Id });

export const ChannelAccountStatus = z.enum(['healthy', 'failing', 'revoked', 'disconnected']);

export const WhatsAppStanding = z.object({
  nameStatus: z.enum(['approved', 'available-without-review', 'pending-review', 'declined', 'expired', 'none']).nullable(),
  nameRejection: z.string().nullable(),
  businessVerification: z.enum(['verified', 'pending', 'not-verified', 'rejected', 'expired', 'revoked', 'ineligible', 'failed']).nullable(),
  checkedAt: Instant.nullable(),
});

export const ChannelAccount = z.object({
  id: Id,
  channel: ChannelKind,
  name: z.string(),
  address: z.string().nullable(),
  status: ChannelAccountStatus,
  statusReason: z.string().nullable(),
  abilities: z.array(z.string()),
  displayName: z.string().nullable(),
  quality: z.object({ rating: z.enum(['high', 'medium', 'low']), messagingLimit: z.number().int().nullable(), changedAt: Instant.nullable() }).nullable(),
  standing: WhatsAppStanding.nullable(),
  connectedAt: Instant,
  disconnectedAt: Instant.nullable(),
  refusedSendAt: Instant.nullable(),
});

export const AgentMode = z.enum(['off', 'always', 'outside-hours']);
export const PreChatField = z.enum(['name', 'email', 'phone']);

export const ConsentBox = z.object({
  wording: z.string().trim().min(1).max(1_000),
  channel: z.enum(['sms', 'email']),
  purpose: Purpose,
  required: z.boolean(),
  ticked: z.boolean(),
});
export type ConsentBox = z.infer<typeof ConsentBox>;

export const SpamAction = z.enum(['tag', 'tag-dnd-sms', 'tag-dnd-email', 'tag-dnd-both']);

export const WidgetSettings = z.object({
  allowedHosts: z.array(z.string()),
  preChat: z.array(PreChatField),
  greeting: z.string().nullable(),
  officeHours: BusinessHours.nullable(),
  awayMessage: z.string(),
  agentMode: AgentMode,
  aiNotice: z.string().nullable(),
  color: z.string().nullable(),
  attachments: z.boolean(),
  rating: z.boolean(),
  consent: ConsentBox.nullable(),
  voiceNotes: z.boolean(),
  spam: z.boolean(),
  spamAction: SpamAction,
  open: z.literal(false).optional(),
});
export type WidgetSettings = z.infer<typeof WidgetSettings>;

export const ChannelAccountDetail = ChannelAccount.extend({
  businessApp: z.boolean(),
  waiting: z.object({ reason: z.string(), until: Instant.nullable() }).nullable(),
  widget: WidgetSettings.nullable(),
});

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

export const LinkedOffer = z.object({ channel: ChannelKind, name: z.string(), externalId: z.string() });

export const MessageStatus = z.enum(['scheduled', 'queued', 'sent', 'delivered', 'read', 'undelivered', 'failed', 'blocked', 'cancelled', 'received', 'complained']);
export type MessageStatus = z.infer<typeof MessageStatus>;

export const Attachment = z.object({
  id: Id,
  fileId: Id.nullable(),
  fileName: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  blocked: z.boolean(),
});

export const CallEntry = z.object({
  callId: Id,
  direction: z.enum(['inbound', 'outbound']),
  result: z.string(),
  durationSeconds: z.number().int().nonnegative().nullable(),
  answeredBy: Id.nullable(),
  recording: z.boolean(),
  transcript: z.string().nullable(),
  outcome: z.string().nullable(),
  spam: z.boolean(),
  logged: z.boolean(),
  recordingState: z.enum(['none', 'kept', 'stopped', 'expired', 'not-consented', 'failed']),
  recordingUnavailable: z.literal(true).optional(),
  noVoicemail: z.literal(true).optional(),
  transcriptNote: z.string().nullable(),
  byAiAgent: z.boolean().nullable().default(null),
});

const Verdict = z.enum(EMAIL_VERDICTS).nullable();
export const SenderAuthenticationShape = z.object({ spf: Verdict, dkim: Verdict, dmarc: Verdict });

export const NotSentTo = z.object({ role: z.enum(['cc', 'bcc']), address: z.string(), why: z.string() });
export type NotSentTo = z.infer<typeof NotSentTo>;

export const SHARED_KINDS = ['post', 'reel', 'story', 'story-reply', 'story-mention', 'link', 'location'] as const;

export const MessageShared = z.object({
  kind: z.enum(SHARED_KINDS),
  title: z.string().nullable(),
  url: z.string().nullable(),
});

export const Message = z.object({
  id: Id,
  conversationId: Id,
  contactId: Id,
  kind: z.enum(['message', 'comment', 'call', 'voicemail', 'feedback']),
  direction: z.enum(['inbound', 'outbound', 'internal']),
  channel: EntryChannel,
  channelAccountId: Id.nullable(),
  from: z.string().nullable(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  bcc: z.array(z.string()),
  notSentTo: z.array(NotSentTo),
  subject: z.string().nullable(),
  body: z.string(),
  attachments: z.array(Attachment),
  status: MessageStatus,
  statusDetail: z.string().nullable(),
  statusReason: z.string().nullable(),
  statusHistory: z.array(z.object({ status: MessageStatus, at: Instant })),
  replyTo: z.string().nullable(),
  mailboxId: Id.nullable(),
  purpose: Purpose.nullable(),
  at: Instant,
  scheduledFor: Instant.nullable(),
  author: PrincipalRef.nullable(),
  writtenByAi: z.boolean(),
  comment: z.object({ postId: z.string(), hidden: z.boolean(), privateReplyId: Id.nullable() }).nullable(),
  inReplyTo: z.object({ kind: z.string(), externalId: z.string(), quote: z.string().optional() }).nullable(),
  shared: MessageShared.nullable(),
  reactions: z.array(z.object({ by: z.enum(['contact', 'business']), emoji: z.string() })),
  edits: z.array(z.object({ body: z.string(), at: Instant })),
  unsentAt: Instant.nullable(),
  commentReply: z.enum(['public', 'private']).nullable(),
  providerTag: z.string().nullable(),
  authentication: SenderAuthenticationShape.nullable(),
  call: CallEntry.nullable(),
  rating: z.number().int().min(1).max(5).nullable(),
  ticketId: Id.nullable(),
  editedAt: Instant.nullable(),
  deletedAt: Instant.nullable(),
});
export type MessageOut = z.input<typeof Message>;

export const ContactProfile = z.object({
  channel: z.enum(['facebook', 'instagram']),
  channelAccountId: Id,
  found: z.boolean(),
  name: z.string().nullable(),
  username: z.string().nullable(),
  pictureUrl: z.string().nullable(),
  profileUrl: z.string().nullable(),
  followerCount: z.number().int().nonnegative().nullable(),
  verified: z.boolean().nullable(),
  followsYou: z.boolean().nullable(),
  youFollow: z.boolean().nullable(),
});

export const CommentPost = z.object({
  found: z.boolean(),
  text: z.string().nullable(),
  imageUrl: z.string().nullable(),
  video: z.boolean(),
  url: z.string().nullable(),
  commentUrl: z.string().nullable(),
  commentMessageId: Id.nullable(),
});

export const ConversationStatus = z.enum(['open', 'snoozed', 'closed', 'spam']);

export const Conversation = z.object({
  id: Id,
  contactId: Id,
  channel: EntryChannel,
  channelAccountId: Id.nullable(),
  status: ConversationStatus,
  snoozedUntil: Instant.nullable(),
  starred: z.boolean(),
  unreadCount: z.number().int().nonnegative(),
  assigneeId: Id.nullable(),
  lastMessage: z
    .object({
      id: Id,
      kind: z.string(),
      direction: z.string(),
      body: z.string(),
      at: Instant,
      status: MessageStatus.optional(),
      call: z.object({ direction: z.enum(['inbound', 'outbound']), result: z.string(), durationSeconds: z.number().int().nonnegative().nullable() }).nullable(),
      files: z.number().int().nonnegative(),
      shared: z.enum(SHARED_KINDS).nullable(),
    })
    .nullable(),
  lastActivityAt: Instant,
  openTicketId: Id.nullable(),
  waitingSince: Instant.nullable(),
  sla: z.enum(['none', 'within', 'due-soon', 'overdue']),
  contactVerified: z.boolean(),
  alsoMatchedContactIds: z.array(Id),
  draft: z.object({ body: z.string(), savedAt: Instant, suggested: z.boolean() }).nullable(),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});
export type ConversationOut = z.input<typeof Conversation>;

export const ConversationFilter = z.object({
  contactId: Id.optional(),
  unread: z.boolean().optional(),
  channel: ChannelKind.optional(),
  channelAccountId: Id.optional(),
  assignee: z.string().optional(),
  status: ConversationStatus.optional(),
  starred: z.boolean().optional(),
  openTicket: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  followed: z.boolean().optional(),
  lastDirection: z.enum(['inbound', 'outbound']).optional(),
  sla: z.enum(['waiting', 'due-soon', 'overdue']).optional(),
  lastActivityAfter: Instant.optional(),
  lastActivityBefore: Instant.optional(),
});
export type ConversationFilter = z.infer<typeof ConversationFilter>;

export const SharedWith = z.union([z.literal('nobody'), z.literal('sub-account'), z.array(Id)]);
export type SharedWith = z.infer<typeof SharedWith>;

export const View = z.object({
  id: Id,
  name: z.string(),
  filter: ConversationFilter,
  ownerId: Id,
  sharedWith: SharedWith,
  unreadCount: z.number().int().nonnegative(),
});

export const Comment = z.object({
  id: Id,
  conversationId: Id,
  body: z.string(),
  authorId: Id,
  internal: z.literal(true),
  mentionIds: z.array(Id),
  unreachedMentionIds: z.array(Id),
  createdAt: Instant,
  editedAt: Instant.nullable(),
  deletedAt: Instant.nullable(),
});

export const Snippet = z.object({
  id: Id,
  name: z.string(),
  body: z.string(),
  subject: z.string().nullable(),
  folder: z.string().nullable(),
  mergeFields: z.array(z.string()),
  createdAt: Instant,
});

export const TicketStatus = z.enum(['open', 'waiting', 'solved', 'closed']);
export const Priority = z.enum(['low', 'normal', 'high', 'urgent']);
export const TargetState = z.enum(['none', 'running', 'paused', 'met', 'breached']);

export const Ticket = z.object({
  id: Id,
  conversationId: Id,
  contactId: Id,
  subject: z.string(),
  status: TicketStatus,
  priority: Priority,
  assigneeId: Id.nullable(),
  tags: z.array(z.string()),
  fields: z.record(z.string(), z.unknown()),
  links: z.array(RecordRef),
  messageIds: z.array(Id),
  sla: z.object({
    response: z.object({ state: TargetState, dueAt: Instant.nullable(), at: Instant.nullable() }),
    resolution: z.object({ state: TargetState, dueAt: Instant.nullable(), at: Instant.nullable() }),
  }),
  createdAt: Instant,
  solvedAt: Instant.nullable(),
  deletedAt: Instant.nullable(),
});

export const SlaTarget = z.object({ priority: Priority, responseMinutes: z.number().int().positive(), resolutionMinutes: z.number().int().positive().nullable() });

export const SlaPolicy = z.object({
  conversationResponseMinutes: z.number().int().positive().nullable(),
  conversationDueSoonMinutes: z.number().int().positive().nullable(),
  conversationChannelMinutes: z.record(z.string(), z.number().int().positive()),
  countAutomation: z.boolean(),
  countAi: z.boolean(),
  tickets: z.array(SlaTarget),
  hours: BusinessHours,
  warnMinutes: z.number().int().positive(),
});

export const Button = z.object({ kind: z.enum(['reply', 'url', 'phone', 'opt-out']), text: z.string().min(1), value: z.string().optional() });
export const Variable = z.object({ name: z.string().min(1), sample: z.string().optional() });
export const Header = z.object({ kind: z.enum(['text', 'image', 'video', 'document']), text: z.string().optional(), fileId: Id.optional() });
export const Card = z.object({ header: Header, body: z.string(), buttons: z.array(Button) });

export const Template = z.object({
  id: Id,
  channelAccountId: Id,
  name: z.string(),
  category: z.enum(['utility', 'marketing', 'authentication']),
  purpose: Purpose,
  language: z.string(),
  status: z.enum(['draft', 'pending', 'approved', 'rejected', 'paused']),
  rejectionReason: z.string().nullable(),
  categoryChanged: z.boolean(),
  header: Header.nullable(),
  body: z.string(),
  variables: z.array(Variable),
  buttons: z.array(Button),
  cards: z.array(Card),
});
