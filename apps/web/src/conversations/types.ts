// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { MessageKey } from '../i18n/translator.ts';

export type ConversationStatus = 'open' | 'snoozed' | 'closed' | 'spam';

export type MessageStatus = 'scheduled' | 'queued' | 'sent' | 'delivered' | 'read' | 'undelivered' | 'failed' | 'blocked' | 'cancelled' | 'received' | 'complained';

export interface Conversation {
  id: string;
  contactId: string;
  channel: string;
  channelAccountId: string | null;
  status: ConversationStatus;
  snoozedUntil: string | null;
  starred: boolean;
  unreadCount: number;
  assigneeId: string | null;
  lastMessage: {
    id: string;
    kind: string;
    direction: string;
    body: string;
    at: string;
    status?: MessageStatus;
    call: { direction: 'inbound' | 'outbound'; result: string; durationSeconds: number | null } | null;
    files?: number;
    shared?: SharedKind | null;
  } | null;
  lastActivityAt: string;
  openTicketId: string | null;
  waitingSince: string | null;
  sla: 'none' | 'within' | 'due-soon' | 'overdue';
  draft: { body: string; savedAt: string; suggested: boolean } | null;
  deletedAt: string | null;
}

export interface ConversationFilter {
  unread?: boolean;
  channel?: string;
  assignee?: string;
  status?: ConversationStatus;
  starred?: boolean;
  openTicket?: boolean;
  tags?: string[];
  followed?: boolean;
  lastDirection?: 'inbound' | 'outbound';
  sla?: 'waiting' | 'due-soon' | 'overdue';
}

export interface CallEntry {
  callId: string;
  direction: 'inbound' | 'outbound';
  result: string;
  durationSeconds: number | null;
  answeredBy: string | null;
  recording: boolean;
  transcript: string | null;
  outcome: string | null;
  spam: boolean;
  logged: boolean;
  recordingUnavailable?: true;
  noVoicemail?: true;
  recordingState: 'none' | 'kept' | 'stopped' | 'expired' | 'not-consented' | 'failed';
  transcriptNote: string | null;
  byAiAgent: boolean | null;
}

export interface Snippet {
  id: string;
  name: string;
  body: string;
  subject: string | null;
  folder: string | null;
  mergeFields: string[];
}

export interface WhatsAppTemplate {
  id: string;
  channelAccountId: string;
  name: string;
  category: 'utility' | 'marketing' | 'authentication';
  language: string;
  status: 'draft' | 'pending' | 'approved' | 'rejected' | 'paused';
  rejectionReason: string | null;
  body: string;
  variables: { name: string; sample?: string }[];
}

export interface ConsentDecision {
  allowed: boolean;
  refusal: 'dnd' | 'withdrawn' | 'no-destination' | null;
  message: string;
  rule: string | null;
  fix: string | null;
}

export interface InboxView {
  id: string;
  name: string;
  filter: ConversationFilter;
  ownerId: string;
  sharedWith: 'nobody' | 'sub-account' | string[];
  unreadCount: number;
}

export interface InboxPage {
  conversations: Conversation[];
  count: number;
  unreadTotal: number;
  views: InboxView[];
  cursor: string | null;
}

export interface AiInfo {
  messageId: string;
  agent: { id: string; name: string; version: number };
  sources: { kind: string; id: string; title: string }[];
  tools: string[];
  cost: { amountMicros: number; currency: string };
}

export type SharedKind = 'post' | 'reel' | 'story' | 'story-reply' | 'story-mention' | 'link' | 'location';

export interface Attachment {
  id: string;
  fileId?: string | null;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  blocked: boolean;
}

export interface Message {
  id: string;
  conversationId: string;
  contactId: string;
  kind: 'message' | 'comment' | 'call' | 'voicemail' | 'feedback';
  direction: 'inbound' | 'outbound' | 'internal';
  channel: string;
  channelAccountId: string | null;
  from: string | null;
  to: string[];
  notSentTo?: { role: 'cc' | 'bcc'; address: string; why: string }[];
  subject: string | null;
  body: string;
  attachments: Attachment[];
  status: MessageStatus;
  statusDetail: string | null;
  statusReason?: string | null;
  at: string;
  scheduledFor: string | null;
  mailboxId: string | null;
  author: { kind: string; id: string } | null;
  writtenByAi: boolean;
  comment: { postId: string; hidden: boolean; privateReplyId: string | null } | null;
  inReplyTo?: { kind: string; externalId: string; quote?: string } | null;
  commentReply?: 'public' | 'private' | null;
  call: CallEntry | null;
  rating: number | null;
  shared?: { kind: SharedKind; title: string | null; url: string | null } | null;
  reactions?: { by: 'contact' | 'business'; emoji: string }[];
  edits?: { body: string; at: string }[];
  unsentAt?: string | null;
  editedAt: string | null;
  deletedAt: string | null;
}

export interface ChannelAccount {
  id: string;
  channel: string;
  name: string;
  address: string | null;
  status: 'healthy' | 'failing' | 'revoked' | 'disconnected';
  statusReason: string | null;
  abilities: string[];
}

export interface SearchHit {
  messageId: string;
  conversationId: string;
  contactId: string;
  channel: string;
  snippet: string;
  at: string;
}

export type TicketStatus = 'open' | 'waiting' | 'solved' | 'closed';
export type SlaState = 'none' | 'running' | 'paused' | 'met' | 'breached';
export type Priority = 'low' | 'normal' | 'high' | 'urgent';

export interface Ticket {
  id: string;
  conversationId: string;
  contactId: string;
  subject: string;
  tags: string[];
  messageIds: string[];
  solvedAt: string | null;
  status: TicketStatus;
  priority: Priority;
  assigneeId: string | null;
  sla: {
    response: { state: SlaState; dueAt: string | null; at: string | null };
    resolution: { state: SlaState; dueAt: string | null; at: string | null };
  };
  createdAt: string;
}

export const CHANNELS = ['sms', 'whatsapp', 'email', 'facebook', 'instagram', 'telegram', 'tiktok', 'live-chat'] as const;

export const STATUSES: readonly ConversationStatus[] = ['open', 'snoozed', 'closed', 'spam'];
export const TICKET_STATUSES: readonly TicketStatus[] = ['open', 'waiting', 'solved', 'closed'];
export const PRIORITIES: readonly Priority[] = ['low', 'normal', 'high', 'urgent'];

export function channelText(channel: string): MessageKey {
  if (channel.startsWith('provider:')) return 'conversations.channel.app';
  return `conversations.channel.${channel}` as MessageKey;
}

export const CONVERSATION_READS = ['conversations.list', 'conversations.get', 'conversations.messages.list', 'conversations.search', 'tickets.list'] as const;

export const GONE: ReadonlySet<string> = new Set(['not_found', 'forbidden']);

export const NOT_SENT: Readonly<Record<string, MessageKey>> = {
  'wallet-empty': 'conversations.notSent.walletEmpty',
  'spending-cap': 'conversations.notSent.spendingCap',
  'sending-paused': 'conversations.notSent.sendingPaused',
};

export const TOP_UP_FIXES: ReadonlySet<string> = new Set(['wallet-empty', 'sending-paused']);
