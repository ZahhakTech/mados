// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  BusinessHours,
  ChannelKind,
  Id,
  Instant,
  LocalDate,
  Money,
  PageInput,
  Purpose,
  RecordRef,
  page,
} from './shared-stage3.ts';
import { PrincipalRef, contract, jsonParam, listParam, z } from './shared.ts';

export const ChannelAccountStatus = z.enum(['healthy', 'failing', 'revoked', 'disconnected']);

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
  connectedAt: Instant,
  disconnectedAt: Instant.nullable(),
});

export const LinkedOffer = z.object({ channel: ChannelKind, name: z.string(), externalId: z.string() });

export const ChannelAccountConnect = contract({
  name: 'channel-accounts.connect',
  input: z.object({
    channel: ChannelKind,
    name: z.string().trim().min(1).optional(),
    credentials: z.record(z.string(), z.string()),
    includeLinked: z.boolean().default(false),
  }),
  output: z.object({ connected: z.array(ChannelAccount).min(1), offered: z.array(LinkedOffer) }),
  errors: {
    forbidden: 'no manage-settings in Conversations',
    invalid_input:
      'fields[].path "credentials": the provider rejected them (the message says so), or the account cannot be connected: not a professional or business account, or in a country where the provider does not offer the API (the message names the rule and the place)',
    approval_required: 'an internal agent: connecting changes keys',
  },
});

export const ChannelAccountNumbersConnect = contract({
  name: 'channel-accounts.numbers.connect',
  input: z.object({
    numberId: Id,
    number: z.string(),
    name: z.string().trim().min(1).optional(),
    abilities: z.array(z.enum(['sms', 'mms', 'voice'])).min(1).default(['sms', 'mms', 'voice']),
  }),
  output: ChannelAccount,
  errors: { invalid_input: 'fields[].path "credentials": the number is connected in another Sub-account, or is already connected and healthy here' },
});

export const ChannelAccountDisconnect = contract({
  name: 'channel-accounts.disconnect',
  input: z.object({ id: Id }),
  output: ChannelAccount,
  errors: { forbidden: 'no manage-settings in Conversations', approval_required: 'an internal agent: disconnecting changes keys', invalid_input: 'fields[].path "id": already disconnected' },
});

export const ChannelAccountSignInLink = contract({
  name: 'channel-accounts.sign-in-link',
  input: z.object({ channel: ChannelKind }),
  output: z.object({ available: z.boolean(), url: z.string().nullable() }),
  errors: { forbidden: 'no manage-settings in Conversations' },
});

export const ChannelAccountList = contract({
  name: 'channel-accounts.list',
  input: z.object({ channel: ChannelKind.optional(), includeDisconnected: z.boolean().optional() }),
  output: z.object({ channelAccounts: z.array(ChannelAccount) }),
  errors: {},
});

export const ChannelProviderRegister = contract({
  name: 'channel-providers.register',
  input: z.object({ name: z.string().trim().min(1), webhookUrl: z.url(), abilities: z.array(z.string()).default(['messages']) }),
  output: z.object({
    id: Id,
    channel: ChannelKind,
    name: z.string(),
    webhookUrl: z.url(),
    channelAccount: ChannelAccount,
    signingSecret: z.string().min(16),
  }),
  errors: { forbidden: 'an App without the Channel provider scope (the message names it)' },
});

export const MessageStatus = z.enum([
  'scheduled',
  'queued',
  'sent',
  'delivered',
  'read',
  'undelivered',
  'failed',
  'blocked',
  'cancelled',
  'received',
]);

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
  recordingState: z.enum(['none', 'kept', 'stopped', 'expired', 'not-consented']),
  transcriptNote: z.string().nullable(),
});

export const EntryChannel = z.union([ChannelKind, z.literal('feedback')]);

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
  subject: z.string().nullable(),
  body: z.string(),
  attachments: z.array(Attachment),
  status: MessageStatus,
  statusDetail: z.string().nullable(),
  statusHistory: z.array(z.object({ status: MessageStatus, at: Instant })),
  replyTo: z.string().nullable(),
  mailboxId: Id.nullable(),
  purpose: Purpose.nullable(),
  at: Instant,
  scheduledFor: Instant.nullable(),
  author: PrincipalRef.nullable(),
  writtenByAi: z.boolean(),
  comment: z.object({ postId: z.string(), hidden: z.boolean(), privateReplyId: Id.nullable() }).nullable(),
  inReplyTo: z.object({ kind: z.string(), externalId: z.string() }).nullable(),
  commentReply: z.enum(['public', 'private']).nullable(),
  providerTag: z.string().nullable(),
  call: CallEntry.nullable(),
  rating: z.number().int().min(1).max(5).nullable(),
  ticketId: Id.nullable(),
  editedAt: Instant.nullable(),
  deletedAt: Instant.nullable(),
});

export const Send = contract({
  name: 'conversations.send',
  input: z.object({
    contactId: Id.optional(),
    conversationId: Id.optional(),
    channel: ChannelKind.optional(),
    channelAccountId: Id.optional(),
    to: z.string().optional(),
    body: z.string().optional(),
    snippetId: Id.optional(),
    templateId: Id.optional(),
    variables: z.record(z.string(), z.string()).optional(),
    from: z.string().optional(),
    fromName: z.string().trim().min(1).optional(),
    subject: z.string().optional(),
    html: z.string().optional(),
    cc: z.array(z.string()).optional(),
    bcc: z.array(z.string()).optional(),
    attachmentIds: z.array(Id).optional(),
    mediaFileIds: z.array(Id).max(10).optional(),
    reply: z.enum(['public', 'private']).optional(),
    purpose: Purpose.optional(),
    scheduledAt: Instant.optional(),
  }),
  output: Message,
  errors: {
    forbidden: 'no send in Conversations, or an App without the send scope (the message names it), or a Live AI agent sending to anyone but the Contact it is talking to',
    not_found: 'the Contact, conversation, Channel account, sender address, snippet or template is missing or in another Sub-account',
    invalid_input:
      'fields[].path "to": the Contact has nothing to reach on the Channel (the message names what is missing, such as a phone for SMS); "body": empty with no snippet, template or attachment; "attachmentIds": over the Channel\'s size or type limit (the message names the limit and the Channel); "scheduledAt": not in the future; "from": not a verified sender address (the message names it); "channelAccountId": not a Channel account that sends (such as a verified caller-ID number), disconnected, revoked (the provider\'s reason), or outside the provider\'s window or rules (the message names the window, and for WhatsApp offers approved templates); "reply": a second private reply to a comment',
    approval_required: 'an agent outside its Grant\'s Send limit or money cap, or sending many',
  },
});

export const MessageGet = contract({
  name: 'conversations.messages.get',
  input: z.object({ id: Id }),
  output: Message,
  errors: { not_found: 'missing, in another Sub-account, or in a conversation the caller may not see' },
});

export const TextingVolumeGet = contract({
  name: 'conversations.texting-volume.get',
  input: z.object({}),
  output: z.object({ newAccount: z.boolean(), perDay: z.number().int().nullable(), dueToday: z.number().int(), nextDayAt: Instant.nullable() }),
  errors: { forbidden: 'no view in Conversations' },
});

export const MessageList = contract({
  name: 'conversations.messages.list',
  input: z.object({ conversationId: Id, ...PageInput.shape }),
  output: page('messages', Message),
  errors: { not_found: 'the conversation is missing, in another Sub-account, or one the caller may not see' },
});

export const InboundAdd = contract({
  name: 'conversations.inbound.add',
  input: z.object({
    channelAccountId: Id.optional(),
    channel: ChannelKind.optional(),
    name: z.string().trim().min(1).optional(),
    to: z.array(z.string()).optional(),
    cc: z.array(z.string()).optional(),
    subject: z.string().optional(),
    html: z.string().optional(),
    inReplyToMessageId: Id.optional(),
    mailboxId: Id.optional(),
    direction: z.enum(['inbound', 'outbound']).optional(),
    from: z.string().trim().min(1),
    body: z.string().default(''),
    externalId: z.string().min(1),
    at: Instant.optional(),
    attachments: z.array(z.object({ fileName: z.string(), contentType: z.string(), contentBase64: z.string() })).optional(),
  }),
  output: Message,
  errors: {
    forbidden: 'an App without the Channel provider scope, or for a Channel account it did not register (the message names the scope)',
    invalid_input: 'fields[].path "from": missing or empty; "channelAccountId": absent for a Channel other than email; "mailboxId": given for a Channel other than email; "direction": outbound without a mailboxId',
    not_found: 'the Channel account, or the message an email answers, is missing or in another Sub-account; mail from a mailbox (mailboxId) with no Contact that has the address',
  },
});

export const FeedbackAdd = contract({
  name: 'conversations.feedback.add',
  input: z.object({
    contactId: Id,
    body: z.string().trim().min(1).max(20_000),
    rating: z.number().int().min(1).max(5).optional(),
    subject: z.string().trim().min(1).max(500).optional(),
    externalId: z.string().min(1).max(500),
  }),
  output: Message,
  errors: { not_found: 'no such Contact in the Sub-account' },
});

export const CallsAdd = contract({
  name: 'conversations.calls.add',
  input: z.object({
    contactId: Id,
    channelAccountId: Id.optional(),
    kind: z.enum(['call', 'voicemail']).default('call'),
    from: z.string().trim().min(1),
    to: z.string().trim().min(1),
    at: z.string().optional(),
    call: z.object({
      callId: Id,
      direction: z.enum(['inbound', 'outbound']),
      result: z.string(),
      durationSeconds: z.number().int().nonnegative().nullable().optional(),
      answeredBy: Id.nullable().optional(),
      recording: z.boolean().optional(),
      transcript: z.string().nullable().optional(),
      outcome: z.string().nullable().optional(),
      spam: z.boolean().optional(),
      logged: z.boolean().optional(),
      recordingState: z.enum(['none', 'kept', 'stopped', 'expired', 'not-consented']).optional(),
      transcriptNote: z.string().nullable().optional(),
    }),
  }),
  output: Message,
  errors: {
    not_found: 'no such Contact the caller sees, or the Channel account is in another Sub-account',
    invalid_input: 'fields[].path "call.callId": that call is in another Contact\'s conversation',
  },
});

export const StatusReport = contract({
  name: 'conversations.status.report',
  input: z.object({
    messageId: Id,
    status: z.enum(['sent', 'delivered', 'read', 'failed']),
    reason: z.string().optional(),
    errorCode: z.string().optional(),
  }),
  output: Message,
  errors: { not_found: 'not a message of a Channel account the App registered, or in another Sub-account' },
});

export const ChannelAccountStatusReport = contract({
  name: 'channel-accounts.status.report',
  input: z.object({
    channelAccountId: Id,
    status: z.enum(['healthy', 'failing', 'revoked']),
    reason: z.string().trim().min(1).optional(),
    quality: z.object({ rating: z.enum(['high', 'medium', 'low']), messagingLimit: z.number().int().nullable() }).optional(),
  }),
  output: ChannelAccount,
  errors: {
    not_found: 'not a Channel account of the reporting provider connection or App, or in another Sub-account',
    invalid_input: 'fields[].path "reason": missing for failing or revoked; "status": the account is disconnected',
  },
});

export const EventsReceive = contract({
  name: 'conversations.events.receive',
  input: z.object({
    provider: z.string().min(1),
    connection: z.string().min(1),
    payload: z.string().min(2),
    signature: z.string().min(1),
  }),
  output: z.object({
    eventId: z.string(),
    type: z.string(),
    applied: z.boolean(),
    messageId: Id.nullable(),
    channelAccountId: Id.nullable(),
  }),
  errors: {
    unauthenticated: 'a missing or bad signature, a connection that is not live, input that does not parse, or any principal but the provider: nothing is recorded',
  },
});

export const Upload = contract({
  name: 'conversations.attachments.upload',
  input: z.object({
    conversationId: Id,
    fileName: z.string().trim().min(1),
    contentType: z.string().min(1),
    contentBase64: z.string(),
    channel: ChannelKind.optional(),
  }),
  output: Attachment,
  errors: {
    forbidden: 'no send in Conversations',
    invalid_input: 'fields[].path "contentBase64": over the Channel\'s size limit or a type it refuses (the message names the limit and the Channel)',
  },
});

export const DraftSave = contract({
  name: 'conversations.drafts.save',
  input: z.object({ conversationId: Id, body: z.string() }),
  output: z.object({ conversationId: Id, body: z.string(), savedAt: Instant }),
  errors: { forbidden: 'no send in Conversations' },
});

export const ScheduledCancel = contract({
  name: 'conversations.scheduled.cancel',
  input: z.object({ messageId: Id }),
  output: Message,
  errors: { invalid_input: 'fields[].path "messageId": not scheduled, or already sent', forbidden: 'no send in Conversations' },
});

export const TypingSet = contract({
  name: 'conversations.typing.set',
  input: z.object({ conversationId: Id, typing: z.boolean() }),
  output: z.object({ conversationId: Id, typing: z.boolean(), until: Instant.nullable() }),
  errors: { forbidden: 'no send in Conversations' },
});

export const AiInfo = contract({
  name: 'conversations.messages.ai-info',
  input: z.object({ messageId: Id }),
  output: z.object({
    messageId: Id,
    agent: z.object({ id: Id, name: z.string(), version: z.number().int() }),
    sources: z.array(z.object({ kind: z.string(), id: Id, title: z.string() })),
    tools: z.array(z.string()),
    cost: Money,
  }),
  errors: { invalid_input: 'fields[].path "messageId": the message was not written by AI (the message says so)' },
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
  lastMessage: z.object({ id: Id, kind: z.string(), direction: z.string(), body: z.string(), at: Instant }).nullable(),
  lastActivityAt: Instant,
  openTicketId: Id.nullable(),
  contactVerified: z.boolean(),
  alsoMatchedContactIds: z.array(Id),
  draft: z.object({ body: z.string(), savedAt: Instant }).nullable(),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});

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
  lastActivityAfter: Instant.optional(),
  lastActivityBefore: Instant.optional(),
});

export const View = z.object({
  id: Id,
  name: z.string(),
  filter: ConversationFilter,
  ownerId: Id,
  sharedWith: z.union([z.literal('nobody'), z.literal('sub-account'), z.array(Id)]),
  unreadCount: z.number().int().nonnegative(),
});

export const ConversationList = contract({
  name: 'conversations.list',
  input: z.object({
    filter: jsonParam(ConversationFilter).optional(),
    viewId: Id.optional(),
    trash: z.boolean().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).optional(),
  }),
  output: z.object({
    conversations: z.array(Conversation),
    count: z.number().int().nonnegative(),
    unreadTotal: z.number().int().nonnegative(),
    views: z.array(View),
    cursor: z.string().nullable(),
  }),
  errors: {
    invalid_input: 'fields[].path "limit": over 100 (the message names the limit); "filter.channelAccountId": not found in this Sub-account (the message says so)',
    forbidden: 'no view in Conversations',
  },
});

export const ConversationGet = contract({
  name: 'conversations.get',
  input: z.object({ id: Id, markRead: z.boolean().optional() }),
  output: Conversation,
  errors: { not_found: 'missing, in another Sub-account, out of reach, or of a Contact an "assigned to me only" Role hides' },
});

export const ConversationUpdate = contract({
  name: 'conversations.update',
  input: z.object({ id: Id, status: z.enum(['open', 'closed']).optional(), snoozeUntil: Instant.nullable().optional(), starred: z.boolean().optional() }),
  output: Conversation,
  errors: { forbidden: 'no edit in Conversations', invalid_input: 'fields[].path "snoozeUntil": not in the future' },
});

const Many = z.object({ ids: z.array(Id).min(1).max(500) });
const ManyOut = z.object({ conversations: z.array(Conversation) });

export const MarkRead = contract({
  name: 'conversations.mark-read',
  input: Many,
  output: ManyOut,
  errors: { forbidden: 'no view in Conversations', invalid_input: 'fields[].path "ids.<n>": in the trash (the message says so)' },
});
export const MarkUnread = contract({ ...MarkRead, name: 'conversations.mark-unread' });

export const MarkSpam = contract({
  name: 'conversations.mark-spam',
  input: z.object({ id: Id }),
  output: Conversation,
  errors: { forbidden: 'no edit in Conversations', invalid_input: 'fields[].path "id": the conversation has an open Ticket (the message names it)' },
});
export const MarkNotSpam = contract({ name: 'conversations.mark-not-spam', input: z.object({ id: Id }), output: Conversation, errors: { forbidden: 'no edit in Conversations' } });

export const ConversationDelete = contract({
  name: 'conversations.delete',
  input: Many,
  output: ManyOut,
  errors: { forbidden: 'no delete in Conversations', approval_required: 'an internal agent deleting more than 20 in one call or 100 in 30 days' },
});

export const ConversationRestore = contract({
  name: 'conversations.restore',
  input: z.object({ id: Id }),
  output: Conversation,
  errors: { forbidden: 'no delete in Conversations', invalid_input: 'fields[].path "id": no longer in the trash (the message says so)' },
});

export const Assign = contract({
  name: 'conversations.assign',
  input: z.object({ id: Id, assigneeId: Id.nullable() }),
  output: Conversation,
  errors: { forbidden: 'no edit in Conversations', invalid_input: 'fields[].path "assigneeId": the User does not reach the Sub-account or may not view Conversations (the message names them)' },
});

export const Search = contract({
  name: 'conversations.search',
  input: z.object({
    q: z.string(),
    channel: ChannelKind.optional(),
    from: Instant.optional(),
    to: Instant.optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  }),
  output: z.object({
    hits: z.array(z.object({ messageId: Id, conversationId: Id, contactId: Id, channel: EntryChannel, snippet: z.string(), at: Instant })),
    count: z.number().int().nonnegative(),
    cursor: z.string().nullable(),
  }),
  errors: { invalid_input: 'fields[].path "q": empty (the message says a query is needed)' },
});

export const Export = contract({
  name: 'conversations.export',
  input: z.object({ conversationIds: z.array(Id).min(1), format: z.enum(['pdf', 'csv']), from: LocalDate.optional(), to: LocalDate.optional() }),
  output: z.object({ fileId: Id, url: z.url(), expiresAt: Instant, entryCount: z.number().int().nonnegative() }),
  errors: {
    forbidden: 'no export in Conversations, or an App without the export scope (the message names it)',
    invalid_input: 'fields[].path "to": the range ends before it starts (the message names the range)',
    approval_required: 'an internal agent exporting many conversations: a bulk export',
  },
});

export const ViewSave = contract({
  name: 'conversations.views.save',
  input: z.object({ id: Id.optional(), name: z.string().trim().min(1), filter: ConversationFilter }),
  output: View,
  errors: { invalid_input: 'fields[].path "name": the caller already has a view of that name', forbidden: 'changing a shared view the caller did not make, without being an Admin' },
});

export const ViewShare = contract({
  name: 'conversations.views.share',
  input: z.object({ id: Id, with: z.union([z.literal('nobody'), z.literal('sub-account'), z.array(Id)]) }),
  output: View,
  errors: { forbidden: 'not the view\'s creator or an Admin' },
});

export const ViewDelete = contract({ name: 'conversations.views.delete', input: z.object({ id: Id }), output: View, errors: { forbidden: 'not the view\'s creator or an Admin' } });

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

export const CommentAdd = contract({
  name: 'conversations.comments.add',
  input: z.object({ conversationId: Id, body: z.string(), mentionIds: z.array(Id).default([]) }),
  output: Comment,
  errors: { forbidden: 'no edit in Conversations', invalid_input: 'fields[].path "body": empty' },
});

export const CommentUpdate = contract({
  name: 'conversations.comments.update',
  input: z.object({ id: Id, body: z.string() }),
  output: Comment,
  errors: { forbidden: 'not the comment\'s author', invalid_input: 'fields[].path "body": empty' },
});

export const CommentDelete = contract({ name: 'conversations.comments.delete', input: z.object({ id: Id }), output: Comment, errors: { forbidden: 'not the author or an Admin' } });

export const Snippet = z.object({
  id: Id,
  name: z.string(),
  body: z.string(),
  folder: z.string().nullable(),
  mergeFields: z.array(z.string()),
  createdAt: Instant,
});

export const SnippetCreate = contract({
  name: 'conversations.snippets.create',
  input: z.object({ name: z.string().trim().min(1), body: z.string().min(1), folder: z.string().optional() }),
  output: Snippet,
  errors: { forbidden: 'no manage-settings in Conversations', invalid_input: 'fields[].path "body": an unknown merge field (the message names it); "name": taken' },
});
export const SnippetUpdate = contract({
  name: 'conversations.snippets.update',
  input: z.object({ id: Id, name: z.string().trim().min(1).optional(), body: z.string().min(1).optional(), folder: z.string().nullable().optional() }),
  output: Snippet,
  errors: { forbidden: 'no manage-settings in Conversations', invalid_input: 'fields[].path "body": an unknown merge field (the message names it)' },
});
export const SnippetDelete = contract({ name: 'conversations.snippets.delete', input: z.object({ id: Id }), output: Snippet, errors: { forbidden: 'no manage-settings in Conversations' } });
export const SnippetList = contract({ name: 'conversations.snippets.list', input: z.object({ folder: z.string().optional() }), output: z.object({ snippets: z.array(Snippet) }), errors: {} });

export const CommentHide = contract({
  name: 'social-comments.hide',
  input: z.object({ messageId: Id }),
  output: Message,
  errors: { forbidden: 'no edit in Conversations', invalid_input: 'fields[].path "messageId": not a social comment' },
});
export const CommentUnhide = contract({ ...CommentHide, name: 'social-comments.unhide' });

export const TicketStatus = z.enum(['open', 'waiting', 'solved', 'closed']);
export const Priority = z.enum(['low', 'normal', 'high', 'urgent']);
export const TargetState = z.enum(['none', 'running', 'paused', 'met', 'breached']);

export const Ticket = z.object({
  id: Id,
  conversationId: Id,
  contactId: Id,
  status: TicketStatus,
  priority: Priority,
  assigneeId: Id.nullable(),
  links: z.array(RecordRef),
  messageIds: z.array(Id),
  sla: z.object({
    response: z.object({ state: TargetState, dueAt: Instant.nullable(), at: Instant.nullable() }),
    resolution: z.object({ state: TargetState, dueAt: Instant.nullable(), at: Instant.nullable() }),
  }),
  createdAt: Instant,
  solvedAt: Instant.nullable(),
  deletedAt: Instant.nullable(),
  subject: z.string().optional(),
  tags: z.array(z.string()).optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
});

export const TicketCreate = contract({
  name: 'tickets.create',
  input: z.object({ conversationId: Id, priority: Priority.optional(), assigneeId: Id.optional(), links: z.array(RecordRef).optional() }),
  output: Ticket,
  errors: { forbidden: 'no create in Tickets', invalid_input: 'fields[].path "conversationId": it already holds an open Ticket (the message names it)' },
});

export const TicketGet = contract({ name: 'tickets.get', input: z.object({ id: Id }), output: Ticket, errors: { not_found: 'missing, in the trash, in another Sub-account, or out of reach' } });

export const TicketUpdate = contract({
  name: 'tickets.update',
  input: z.object({
    id: Id,
    status: TicketStatus.optional(),
    priority: Priority.optional(),
    assigneeId: Id.nullable().optional(),
    subject: z.string().optional(),
    fields: z.record(z.string(), z.unknown()).optional(),
  }),
  output: Ticket,
  errors: {
    forbidden: 'no edit in Tickets',
    invalid_input:
      'fields[].path "status": a closed Ticket must be reopened first (the message says so); "assigneeId": the User cannot work in the Sub-account; "subject": it needs text; "fields.<key>": unknown, or the wrong type for the field',
  },
});

export const SlaTarget = z.object({ priority: Priority, responseMinutes: z.number().int().positive(), resolutionMinutes: z.number().int().positive().nullable() });

export const SlaPolicy = z.object({
  conversationResponseMinutes: z.number().int().positive().nullable(),
  tickets: z.array(SlaTarget),
  hours: BusinessHours,
  warnMinutes: z.number().int().positive(),
});

export const SlaSet = contract({
  name: 'sla-policies.set',
  input: z.object({
    conversationResponseMinutes: z.number().int().positive().nullable().optional(),
    tickets: z.array(SlaTarget).optional(),
    hours: BusinessHours.optional(),
    warnMinutes: z.number().int().positive().optional(),
  }),
  output: SlaPolicy,
  errors: { forbidden: 'no manage-settings in Tickets', invalid_input: 'fields[].path "tickets.<n>.resolutionMinutes": shorter than the response target (the message says resolution cannot be due before the response)' },
});

export const SlaReport = contract({
  name: 'sla.report',
  input: z.object({ from: Instant.optional(), to: Instant.optional() }),
  output: z.object({
    met: z.number().int().nonnegative(),
    breached: z.number().int().nonnegative(),
    rows: z.array(z.object({ ticketId: Id.nullable(), conversationId: Id, target: z.enum(['response', 'resolution']), state: TargetState, dueAt: Instant.nullable(), at: Instant.nullable() })),
  }),
  errors: {},
});

export const Button = z.object({ kind: z.enum(['reply', 'url', 'phone', 'opt-out']), text: z.string().min(1), value: z.string().optional() });
export const Variable = z.object({ name: z.string().min(1), sample: z.string().optional() });
export const Header = z.object({ kind: z.enum(['text', 'image', 'video', 'document']), text: z.string().optional(), fileId: Id.optional() });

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
  body: z.string(),
  variables: z.array(Variable),
  buttons: z.array(Button),
  cards: z.array(z.object({ header: Header, body: z.string(), buttons: z.array(Button) })),
});

const TemplateValues = {
  name: z.string().regex(/^[a-z0-9_]+$/),
  category: z.enum(['utility', 'marketing', 'authentication']),
  language: z.string().default('en'),
  header: Header.optional(),
  body: z.string().min(1),
  variables: z.array(Variable).default([]),
  buttons: z.array(Button).default([]),
  cards: z.array(z.object({ header: Header, body: z.string(), buttons: z.array(Button) })).optional(),
};

export const TemplateCreate = contract({
  name: 'whatsapp-templates.create',
  input: z.object({ channelAccountId: Id, ...TemplateValues, submit: z.boolean().default(true) }),
  output: Template,
  errors: {
    forbidden: 'no manage-settings in Conversations',
    invalid_input: 'fields[].path "variables.<n>.sample": a variable with no sample value (the message names it); "cards": fewer than 2 or more than 10 cards, or cards with different buttons (the message says every card needs the same buttons); "name": taken',
  },
});

export const TemplateUpdate = contract({
  name: 'whatsapp-templates.update',
  input: z.object({ id: Id, body: z.string().min(1).optional(), variables: z.array(Variable).optional(), buttons: z.array(Button).optional(), header: Header.optional(), submit: z.boolean().default(true) }),
  output: Template,
  errors: { forbidden: 'no manage-settings in Conversations', invalid_input: 'fields[].path "variables.<n>.sample": missing' },
});

export const TemplateDelete = contract({ name: 'whatsapp-templates.delete', input: z.object({ id: Id }), output: Template, errors: { forbidden: 'no manage-settings in Conversations' } });

export const TemplateList = contract({
  name: 'whatsapp-templates.list',
  input: z.object({ channelAccountId: Id.optional(), status: listParam(z.string()).optional() }),
  output: z.object({ templates: z.array(Template) }),
  errors: {},
});

export const TemplateReviewReport = contract({
  name: 'whatsapp-templates.review.report',
  input: z.object({
    channelAccountId: Id,
    name: z.string().min(1),
    language: z.string().default('en'),
    outcome: z.enum(['approved', 'rejected', 'paused', 'category-changed']),
    reason: z.string().trim().min(1).optional(),
    category: z.enum(['utility', 'marketing', 'authentication']).optional(),
  }),
  output: Template,
  errors: {
    not_found: 'no template of that name and language on the Channel account, or in another Sub-account',
    invalid_input: 'fields[].path "reason": missing for rejected or paused; "category": missing for category-changed',
  },
});

export const CONVERSATIONS_CONTRACTS = [
  ChannelAccountConnect,
  ChannelAccountNumbersConnect,
  ChannelAccountDisconnect,
  ChannelAccountList,
  ChannelProviderRegister,
  ChannelAccountStatusReport,
  EventsReceive,
  Send,
  MessageGet,
  TextingVolumeGet,
  MessageList,
  InboundAdd,
  CallsAdd,
  StatusReport,
  Upload,
  DraftSave,
  ScheduledCancel,
  TypingSet,
  AiInfo,
  ConversationList,
  ConversationGet,
  ConversationUpdate,
  MarkRead,
  MarkUnread,
  MarkSpam,
  MarkNotSpam,
  ConversationDelete,
  ConversationRestore,
  Assign,
  Search,
  Export,
  ViewSave,
  ViewShare,
  ViewDelete,
  CommentAdd,
  CommentUpdate,
  CommentDelete,
  SnippetCreate,
  SnippetUpdate,
  SnippetDelete,
  SnippetList,
  CommentHide,
  CommentUnhide,
  TicketCreate,
  TicketGet,
  TicketUpdate,
  SlaSet,
  SlaReport,
  TemplateCreate,
  TemplateUpdate,
  TemplateDelete,
  TemplateList,
  TemplateReviewReport,
] as const;
