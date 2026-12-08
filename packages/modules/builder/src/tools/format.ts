// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { recordTool } from '@mados/record-core';
import { COMPONENT_SETS, FORMAT_VERSION, KINDS, STARTERS, SUPPORTED_VERSIONS, TOKENS } from '@mados/pages';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { TemplateCardsPage, cardMatches, templateListInput, type TemplateCard } from '@mados/shared/templates';
import { tokensFor } from '../context.ts';
import { ComponentInfo, Kind, Starter, Token } from '../schemas.ts';
import { MODULE } from '../store.ts';

const view = { module: MODULE, action: 'view' } as const;

export function formatTools(): AnyTool[] {
  const formatGet = recordTool({
    name: 'builder.format.get',
    title: 'Read the page format',
    description:
      "The page format every web page, email and print document is written in: its current version and the versions a document may name, the three kinds (web, email, print, each with its own component set: see builder.components.list), and the design tokens as they resolve for this Sub-account's Brand. A document is { format, kind, body }, its body a tree of components { type, props, children? }; a prop { token: \"colour.primary\" } takes a token's value.",
    input: z.object({}),
    output: z.object({ current: z.number().int().positive(), supported: z.array(z.number().int().positive()), kinds: z.array(Kind), tokens: z.array(Token) }),
    tables: [],
    actionClass: 'read',
    permission: view,
    examples: [{}],
    handler: async (_input, context) => {
      const tokens = await tokensFor(context, null);
      return { current: FORMAT_VERSION, supported: [...SUPPORTED_VERSIONS], kinds: [...KINDS], tokens: TOKENS.map((name) => ({ name, value: tokens[name] })) };
    },
  });

  const componentsList = recordTool({
    name: 'builder.components.list',
    title: 'List a component set',
    description:
      'The components one kind of document may hold, each with the props it takes (name, type, whether it is required, the token a colour or font prop takes when unset, and the values a choice takes) and whether it holds children. Email-safe components leave out what mail apps break (forms, video, signature fields: a video-link block is the picture of a video linked to where it plays); a list prop whose items are objects names their fields; print-safe ones add page headers and footers, page breaks and numbers, line items, totals, Record fields and signing fields.',
    input: z.object({ kind: Kind }),
    output: z.object({ kind: Kind, components: z.array(ComponentInfo) }),
    answersCredential: false,
    tables: [],
    actionClass: 'read',
    permission: view,
    examples: [{ kind: 'email' }, { kind: 'print' }],
    handler: (input) => Promise.resolve({
      kind: input.kind,
      components: COMPONENT_SETS[input.kind].map((c) => ({ type: c.type, title: c.title, props: c.props.map((p) => ({ name: p.name, type: p.type, required: p.required, token: p.token, ...(p.choices ? { choices: [...p.choices] } : {}), ...(p.fields ? { fields: p.fields.map((f) => ({ ...f })) } : {}) })), children: c.children })),
    }),
  });

  const startersList = recordTool({
    name: 'builder.starters.list',
    title: 'List the ready layouts',
    description: 'The ready layouts a project can start from (builder.projects.create with starter): an invoice, an estimate and a receipt to print, a receipt email, a notification email and ready emails for a small business (a newsletter, a promotion, a welcome, an appointment reminder, a review request, a reactivation and a holiday greeting, each with its subject), and a blank web page. They take the Brand\'s styles. Also as template cards (cards: category is the kind, print, email or web).',
    input: templateListInput({ kind: Kind.optional() }),
    output: z.object({ starters: z.array(Starter) }).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    permission: view,
    examples: [{}, { kind: 'print' }],
    handler: (input) => {
      const card = (s: (typeof STARTERS)[number]): TemplateCard => ({ id: s.id, type: 'page-starter', name: s.name, description: s.description ?? null, category: s.kind, tags: [], source: 'built-in', updatedAt: null, preview: { kind: 'none' } });
      const found = STARTERS.filter((s) => (input.kind === undefined || s.kind === input.kind) && cardMatches(card(s), input));
      return Promise.resolve({ starters: found.map((s) => structuredClone(s)), cards: found.map(card), nextCursor: null });
    },
  });

  return [formatGet, componentsList, startersList];
}
