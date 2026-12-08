// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Instant } from './shared-stage3.ts';
import { Id, contract, jsonParam, listParam, z } from './shared.ts';
import { Priority, TargetState, Ticket, TicketStatus } from './conversations.ts';

export const TicketSort = z.enum(['newest', 'oldest', 'next-due']);

export const TicketFilter = z.object({
  status: listParam(TicketStatus).optional(),
  priority: listParam(Priority).optional(),
  assignee: z.union([z.literal('me'), z.literal('nobody'), Id]).optional(),
  sla: listParam(TargetState).optional(),
  contactId: Id.optional(),
  recordId: Id.optional(),
  tags: listParam(z.string()).optional(),
});

export const TicketList = contract({
  name: 'tickets.list',
  input: z.object({
    filter: jsonParam(TicketFilter).optional(),
    sort: TicketSort.optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  }),
  output: z.object({ tickets: z.array(Ticket), count: z.number().int().nonnegative(), cursor: z.string().nullable() }),
  errors: { forbidden: 'no view in Tickets', invalid_input: 'fields[].path "filter.<field>": not a known value (the message lists the values allowed)' },
});

export const ArticleStatus = z.enum(['draft', 'published']);

export const HelpArticle = z.object({
  id: Id,
  title: z.string(),
  body: z.string(),
  category: z.string().nullable(),
  status: ArticleStatus,
  slug: z.string().nullable(),
  url: z.string().nullable(),
  publishedAt: Instant.nullable(),
  updatedAt: Instant,
  deletedAt: Instant.nullable(),
});

export const HelpArticleCreate = contract({
  name: 'help-articles.create',
  input: z.object({
    title: z.string().optional(),
    body: z.string().optional(),
    category: z.string().nullable().optional(),
    status: ArticleStatus.optional(),
  }),
  output: HelpArticle,
  errors: { forbidden: 'no create in the help centre', invalid_input: 'fields[].path "title": a published article needs a title' },
});

export const HelpArticleUpdate = contract({
  name: 'help-articles.update',
  input: z.object({ id: Id, title: z.string().optional(), body: z.string().optional(), category: z.string().nullable().optional(), status: ArticleStatus.optional() }),
  output: HelpArticle,
  errors: { forbidden: 'no edit in the help centre', not_found: 'missing, in the trash or in another Sub-account', invalid_input: 'fields[].path "title": a published article needs a title' },
});

export const HelpArticleGet = contract({
  name: 'help-articles.get',
  input: z.object({ id: Id }),
  output: HelpArticle,
  errors: { not_found: 'missing, in the trash or in another Sub-account' },
});

export const HelpArticleList = contract({
  name: 'help-articles.list',
  input: z.object({
    status: ArticleStatus.optional(),
    category: z.string().optional(),
    query: z.string().optional(),
    trash: z.boolean().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  }),
  output: z.object({ articles: z.array(HelpArticle), count: z.number().int().nonnegative(), cursor: z.string().nullable() }),
  errors: { forbidden: 'no view in the help centre' },
});

export const HelpArticleDelete = contract({
  name: 'help-articles.delete',
  input: z.object({ id: Id }),
  output: HelpArticle,
  errors: { forbidden: 'no delete in the help centre', not_found: 'missing, already in the trash or in another Sub-account' },
});

export const ArticleHit = z.object({ id: Id, title: z.string(), category: z.string().nullable(), url: z.string().nullable(), excerpt: z.string() });

export const HelpArticleSearch = contract({
  name: 'help-articles.search',
  input: z.object({ query: z.string().trim().min(1), limit: z.coerce.number().int().min(1).max(50).optional() }),
  output: z.object({ articles: z.array(ArticleHit) }),
  errors: { forbidden: 'no view in the help centre' },
});

export const HelpCentre = z.object({ id: Id, name: z.string(), public: z.boolean(), slug: z.string(), url: z.string() });

export const HelpCentreGet = contract({ name: 'help-centre.get', input: z.object({}), output: HelpCentre, errors: { forbidden: 'no view in the help centre' } });

export const HelpCentreUpdate = contract({
  name: 'help-centre.update',
  input: z.object({ name: z.string().optional(), public: z.boolean().optional() }),
  output: HelpCentre,
  errors: { forbidden: 'no manage-settings in the help centre', invalid_input: 'fields[].path "name": the name needs text' },
});

export const PublicArticleRef = z.object({ slug: z.string(), title: z.string(), category: z.string().nullable(), excerpt: z.string() });

export const HelpCentreHome = contract({
  name: 'help-centre.home',
  input: z.object({ centre: z.string(), query: z.string().optional() }),
  output: z.object({
    name: z.string(),
    categories: z.array(z.object({ name: z.string().nullable(), articles: z.array(PublicArticleRef) })),
    results: z.array(PublicArticleRef).nullable(),
  }),
  errors: { not_found: 'no such help centre, or it is private' },
});

export const HelpCentreArticleGet = contract({
  name: 'help-centre.articles.get',
  input: z.object({ centre: z.string(), article: z.string() }),
  output: z.object({ slug: z.string(), title: z.string(), body: z.string(), category: z.string().nullable(), updatedAt: Instant }),
  errors: { not_found: 'no such published article in this help centre, or the help centre is private' },
});

export const PortalTicket = z.object({
  id: Id,
  subject: z.string(),
  status: TicketStatus,
  createdAt: Instant,
  messages: z.array(z.object({ id: Id, body: z.string(), direction: z.enum(['inbound', 'outbound']), at: Instant })),
});

export const PortalTicketCreate = contract({
  name: 'portal-tickets.create',
  input: z.object({ subject: z.string().trim().min(1), body: z.string() }),
  output: PortalTicket,
  errors: { not_found: 'the Client portal hides Tickets', invalid_input: 'fields[].path "body": the message needs text' },
});

export const PortalTicketList = contract({ name: 'portal-tickets.list', input: z.object({}), output: z.object({ tickets: z.array(PortalTicket) }), errors: { not_found: 'the Client portal hides Tickets' } });

export const PortalTicketGet = contract({ name: 'portal-tickets.get', input: z.object({ id: Id }), output: PortalTicket, errors: { not_found: "another Contact's Ticket, or the Client portal hides Tickets" } });

export const PortalTicketReply = contract({
  name: 'portal-tickets.reply',
  input: z.object({ id: Id, body: z.string().max(20_000) }),
  output: PortalTicket,
  errors: { not_found: "another Contact's Ticket, or the Client portal hides Tickets", invalid_input: 'fields[].path "body": the reply needs text' },
});

export const TICKET_TRIGGERS = {
  opened: 'ticket.opened',
  statusChanged: 'ticket.status-changed',
  priorityChanged: 'ticket.priority-changed',
  assigned: 'ticket.assigned',
  slaMissed: 'ticket.sla-missed',
} as const;

export const HELPDESK_CONTRACTS = [
  TicketList,
  HelpArticleCreate,
  HelpArticleUpdate,
  HelpArticleGet,
  HelpArticleList,
  HelpArticleDelete,
  HelpArticleSearch,
  HelpCentreGet,
  HelpCentreUpdate,
  HelpCentreHome,
  HelpCentreArticleGet,
  PortalTicketCreate,
  PortalTicketList,
  PortalTicketGet,
  PortalTicketReply,
] as const;
