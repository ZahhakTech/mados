// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, contract, z } from './shared.ts';

const Instant = z.iso.datetime({ offset: true });
const Part = z.object({ smartListIds: z.array(Id).optional(), tags: z.array(z.string()).optional(), contactIds: z.array(Id).optional() });
const PartOut = z.object({ smartLists: z.array(z.object({ id: Id, name: z.string() })), tags: z.array(z.string()), contactIds: z.array(Id) });

export const RssSchedule = z.object({ every: z.enum(['day', 'week']), weekday: z.number().int().min(0).max(6).optional(), time: z.string() });

export const RssCampaign = z.object({
  id: Id,
  name: z.string(),
  feedUrl: z.string(),
  feedTitle: z.string(),
  templateId: Id,
  templateName: z.string(),
  subject: z.string(),
  from: z.string().nullable(),
  fromName: z.string().nullable(),
  audience: PartOut.extend({ exclude: PartOut }),
  purpose: z.string(),
  mode: z.enum(['digest', 'each']),
  schedule: z.object({ every: z.enum(['day', 'week']), weekday: z.number().int().nullable(), time: z.string(), timeZone: z.string() }),
  status: z.enum(['active', 'paused', 'waiting-approval']),
  lastCheckedAt: Instant.nullable(),
  lastSentAt: Instant.nullable(),
  nextCheckAt: Instant.nullable(),
  failingSince: Instant.nullable(),
  lastError: z.string().nullable(),
  bulkJobIds: z.array(Id),
  createdAt: Instant,
  updatedAt: Instant,
});

const Fields = {
  name: z.string(),
  feedUrl: z.string(),
  templateId: Id,
  subject: z.string().optional(),
  from: z.string().optional(),
  fromName: z.string().optional(),
  audience: Part.extend({ exclude: Part.optional() }),
  purpose: z.string().optional(),
  mode: z.enum(['digest', 'each']),
  schedule: RssSchedule,
};

export const RssCreate = contract({
  name: 'email-campaigns.rss.create',
  input: z.object(Fields),
  output: RssCampaign,
  errors: { forbidden: 'no create in marketing', invalid_input: 'feedUrl: not a feed, or a private address', approval_required: "an internal agent's RSS email Campaign (bulk-send)" },
});

export const RssUpdate = contract({
  name: 'email-campaigns.rss.update',
  input: z.object({
    id: Id,
    name: z.string().optional(),
    feedUrl: z.string().optional(),
    templateId: Id.optional(),
    subject: z.string().optional(),
    from: z.string().optional(),
    fromName: z.string().optional(),
    audience: Fields.audience.optional(),
    purpose: z.string().optional(),
    mode: Fields.mode.optional(),
    schedule: RssSchedule.optional(),
    active: z.boolean().optional(),
  }),
  output: RssCampaign,
  errors: { approval_required: "an internal agent setting one going, or changing what an active one sends, to whom or when" },
});

export const RssGet = contract({ name: 'email-campaigns.rss.get', input: z.object({ id: Id }), output: RssCampaign, errors: {} });

export const RssList = contract({ name: 'email-campaigns.rss.list', input: z.object({ status: z.enum(['active', 'paused', 'waiting-approval']).optional() }), output: z.object({ campaigns: z.array(RssCampaign) }), errors: {} });
