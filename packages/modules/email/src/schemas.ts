// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id } from '@mados/record-core';
import * as z from 'zod';
import { BoundedInstant } from '@mados/shared/local-time';

export const Instant = BoundedInstant;
export const Money = z.object({ amountMicros: z.number().int(), currency: z.string() });
export const Purpose = z.union([z.literal('marketing'), z.string().regex(/^informational:[a-z0-9-]+$/)]);
export const ONE_LINE = /^[^\p{Cc}]*$/u;
export const HeaderText = z.string().regex(ONE_LINE, { message: 'Must be one line: no line breaks or other control characters.' });
export const PageInput ={ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() };

export const DnsRecord = z.object({
  kind: z.enum(['spf', 'dkim', 'dmarc', 'mx']),
  host: z.string(),
  type: z.enum(['TXT', 'CNAME', 'MX']),
  value: z.string(),
  status: z.enum(['pending', 'verified', 'missing', 'wrong']),
  problem: z.string().nullable(),
});
export type DnsRecord = z.infer<typeof DnsRecord>;

export const Sender = z.object({
  id: Id,
  address: z.string(),
  displayName: z.string(),
  replyTo: z.string().nullable(),
  photoUrl: z.string().nullable(),
  domainId: Id.nullable(),
  ready: z.boolean(),
  isSubAccountDefault: z.boolean(),
  isMyDefault: z.boolean(),
});
export type Sender = z.infer<typeof Sender>;

export const WarmUp = z.object({
  day: z.number().int().positive(),
  dailyLimit: z.number().int().nonnegative(),
  usedToday: z.number().int().nonnegative(),
  remainingToday: z.number().int().nonnegative(),
  schedule: z.array(z.object({ day: z.number().int().positive(), limit: z.number().int().nonnegative() })),
});

export const Domain = z.object({
  id: Id,
  domain: z.string(),
  replyDomain: z.string(),
  status: z.enum(['pending', 'verified', 'failing']),
  canSend: z.boolean(),
  statusReason: z.string().nullable(),
  records: z.array(DnsRecord),
  senders: z.array(Sender),
  warmUp: WarmUp.nullable(),
  checkedAt: Instant.nullable(),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});

export const ReplySettings = z.object({
  forwardCopyTo: z.string().nullable(),
  replyDomains: z.array(z.object({ domainId: Id, replyDomain: z.string() })),
  neutralReplyDomain: z.string(),
});

export const BounceKind = z.enum(['mailbox-does-not-exist', 'permanent-other', 'unsubscribed-recipient', 'tenant-suppressed', 'validation-suppressed', 'already-suppressed', 'temporary']);
export const EmailStatus = z.enum(['queued', 'sent', 'delivered', 'bounced', 'complained', 'blocked', 'held', 'failed']);
export const BlockReason = z.enum(['consent', 'unsubscribed', 'suppressed', 'wallet-empty', 'invalid-address', 'health-paused', 'warm-up']);
export type BlockReason = z.infer<typeof BlockReason>;
export const ValidationResult = z.enum(['valid', 'invalid', 'risky', 'unknown']);

export const NotSentTo = z.object({ role: z.enum(['cc', 'bcc']), address: z.string(), why: z.string() });
export type NotSentTo = z.infer<typeof NotSentTo>;

export const EmailRecord = z.object({
  id: Id,
  messageId: Id.nullable(),
  contactId: Id.nullable(),
  from: z.string(),
  to: z.array(z.string()),
  subject: z.string(),
  purpose: Purpose,
  topic: z.string().nullable(),
  status: EmailStatus,
  blockReason: BlockReason.nullable(),
  statusDetail: z.string().nullable(),
  notSentTo: z.array(NotSentTo),
  replyTo: z.string().nullable(),
  providerId: z.string().nullable(),
  mailboxId: Id.nullable(),
  via: z.enum(['ours', 'mailbox', 'own-provider']),
  test: z.boolean(),
  sentAt: Instant.nullable(),
  dueAt: Instant.nullable(),
  deliveredAt: Instant.nullable(),
  openedAt: Instant.nullable(),
  clickedAt: Instant.nullable(),
  bounce: z.object({ kind: BounceKind, at: Instant }).nullable(),
  validation: z.object({ result: ValidationResult, checkedAt: Instant }).nullable(),
});

export const TemplateValues = z
  .record(z.string().trim().min(1).max(100).regex(/^[a-z0-9_.-]+$/i, 'a merge field name, such as rss.title'), z.string().max(200_000))
  .refine((values) => Object.keys(values).length <= 50, 'At most 50 merge values.');

export const RSS_HTML = /^rss\.(?:[a-z0-9_-]+\.)*html$/i;

export const SpamWarning = z.object({ code: z.string(), message: z.string(), fix: z.string(), blocking: z.boolean() });

export const Preferences = z.object({ address: z.string(), subscribed: z.array(z.string()), pendingConfirmation: z.boolean() });

export const Suppression = z.object({
  id: Id,
  address: z.string(),
  scope: z.enum(['platform', 'sending-business']),
  reason: z.enum(['bounce', 'complaint', 'unsubscribe']),
  bounceKind: BounceKind.nullable(),
  at: Instant,
  expiresAt: Instant.nullable(),
  expired: z.boolean(),
  clearable: z.boolean(),
  clearedAt: Instant.nullable(),
});

export const DomainHealth = z.object({
  domainId: Id.nullable(),
  domain: z.string(),
  sent: z.number().int().nonnegative(),
  deliveryRate: z.number().min(0).max(1),
  bounceRate: z.number().min(0).max(1),
  complaintRate: z.number().min(0).max(1),
  limits: z.object({ bounceRate: z.number(), complaintRate: z.number() }),
  marketing: z.enum(['active', 'paused']),
  pausedReason: z.string().nullable(),
});

export const EmailEvent = z.object({
  id: Id,
  type: z.enum(['accepted', 'delivered', 'deferred', 'bounced', 'complained', 'unsubscribed', 'opened', 'clicked']),
  at: Instant,
  automated: z.boolean(),
  bounceKind: BounceKind.nullable(),
  url: z.string().nullable(),
});

export const ValidationSettings = z.object({
  enabled: z.boolean(),
  risky: z.enum(['send', 'skip']),
  recheckAfterDays: z.number().int().positive(),
  available: z.boolean(),
  priceMicros: z.number().int().nullable(),
});

export const Mailbox = z.object({
  id: Id,
  ownerId: Id,
  provider: z.enum(['gmail', 'outlook', 'imap']),
  address: z.string(),
  visibility: z.enum(['private', 'shared']),
  status: z.enum(['connected', 'needs-reconnect', 'disconnected']),
  statusReason: z.string().nullable(),
  connectedAt: Instant,
  disconnectedAt: Instant.nullable(),
  sendOnly: z.boolean(),
});

export interface Component {
  type: string;
  props: Record<string, unknown>;
  children?: Component[] | undefined;
}
const Leaf = z.object({ type: z.string().min(1), props: z.record(z.string(), z.unknown()) });
export const Component: z.ZodType<Component> = z.lazy(() =>
  z.object({ type: z.string().min(1), props: z.record(z.string(), z.unknown()), children: z.array(z.union([Component, Leaf])).optional() }),
);

export const RenderCheck = z.object({ client: z.string(), device: z.enum(['desktop', 'mobile']), mode: z.enum(['light', 'dark']), passed: z.boolean(), problem: z.string().nullable() });
export type RenderCheck = z.infer<typeof RenderCheck>;

export const TemplateDraft = z.object({
  name: z.string(),
  subject: z.string(),
  document: z.array(Component),
  version: z.number().int().positive().describe('The published version the draft was made from.'),
  savedAt: Instant,
});

export const Template = z.object({
  id: Id,
  name: z.string(),
  subject: z.string(),
  document: z.array(Component),
  version: z.number().int().positive(),
  draft: TemplateDraft.nullable().describe('Changes kept as a draft and not yet published (email-templates.drafts.save); sends use the published template.'),
  detachedBlockIds: z.array(Id),
  usesBrandStyles: z.boolean(),
  checks: z.array(RenderCheck),
  updatedAt: Instant,
});

export const Block = z.object({
  id: Id,
  name: z.string(),
  document: z.array(Component),
  usedBy: z.array(z.object({ id: Id, name: z.string() })),
  version: z.number().int().positive(),
});

export const Attachment = z.object({ fileName: z.string(), contentType: z.string(), contentBase64: z.string() });

export function page<K extends string, T extends z.ZodType>(key: K, item: T) {
  return z.object({ [key]: z.array(item), cursor: z.string().nullable() } as { [P in K]: z.ZodArray<T> } & { cursor: z.ZodNullable<z.ZodString> });
}
