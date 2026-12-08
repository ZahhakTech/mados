// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { TEMPLATE_LISTS, TEMPLATE_LIST_TOOLS, TemplateCard, TemplateListInput, TemplateTypeSchema } from '@mados/shared/templates';
import { ToolError, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { Id, platformTool } from '../util.ts';

export function templateTools(): AnyTool[] {
  const list = platformTool({
    name: 'templates.list',
    title: 'List templates of a type',
    description:
      'Use this to find templates of one type (email, social, ad, funnel, website, form, document, project, workflow, dashboard and more) as cards; if a type is refused, you lack the right to read it, so pick another type or ask an Admin.',
    input: TemplateListInput.extend({
      type: TemplateTypeSchema,
      subAccountId: Id.optional().describe('At Account scope: the Sub-account whose templates to list, for a type kept per Sub-account.'),
    }),
    output: z.object({ cards: z.array(TemplateCard), nextCursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    callerOwn: true,
    calls: TEMPLATE_LIST_TOOLS,
    examples: [{ type: 'email' }, { type: 'funnel', query: 'lead' }, { type: 'dashboard', source: 'built-in' }],
    handler: async (input, context) => {
      const { type, subAccountId, ...asked } = input;
      const target = TEMPLATE_LISTS[type];
      const given = Object.fromEntries(Object.entries({ ...asked, ...target.input }).filter(([, value]) => value !== undefined));
      const result = await context.tools.call(target.tool, given, subAccountId === undefined ? {} : { subAccountId });
      if (!result.ok) {
        if (result.error.code === 'unknown_tool') throw new ToolError({ code: 'not_found', message: `Templates of type ${type} are not offered here.`, next: 'Pick another type.' });
        if (subAccountId !== undefined && result.error.code === 'not_found' && result.error.next === undefined) throw new ToolError({ ...result.error, next: 'Pass a subAccountId that clients.list names, or leave it out in a Sub-account session.' });
        const atAccount = context.tenant.subAccountId === null && subAccountId === undefined;
        if (atAccount && result.error.code === 'invalid_input') throw new ToolError({ ...result.error, next: `Templates of type ${type} are kept per Sub-account: pass subAccountId, one that clients.list names.` });
        throw new ToolError(result.error);
      }
      const answer = z.object({ cards: z.array(TemplateCard), nextCursor: z.string().nullable().optional() }).parse(result.data);
      return { cards: answer.cards.filter((card) => card.type === type), nextCursor: answer.nextCursor ?? null };
    },
  });
  return [list];
}
