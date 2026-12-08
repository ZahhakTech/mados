// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, OfferedMergeField, listParam, mergeFieldsIn, offeredMergeFields, recordTool, unknownMergeFields } from '@mados/record-core';
import { ToolError, type AnyTool } from '@mados/tools';
import * as z from 'zod';

const TEMPLATE_READ = 'email-templates.get';

const For = z
  .enum(['message', 'email'])
  .default('message')
  .describe(
    'What the text is: "message" (a text, an email written for one person, a bulk send, a snippet, a workflow\'s step) or "email" (an email template or Campaign, whose text may also name an RSS feed\'s items). Both fill a Contact\'s fields, custom values, and the business\'s and the sender\'s fields.',
  );

const isRss = (field: string) => /^rss\./i.test(field.trim());

function texts(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) texts(item, out);
  else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) texts(item, out);
  return out;
}

export function mergeFieldTools(): AnyTool[] {
  const list = recordTool({
    name: 'merge-fields.list',
    title: 'List merge fields',
    description:
      "Every merge field an editor offers here, from the one vocabulary every module fills: a Contact's standard fields ({{contact.first_name}}, {{contact.email}}, the address parts), the custom fields the caller sees ({{contact.<key>}}), the Sub-account's custom values ({{custom_values.<id>}}) and business hours, the business's ({{business.name}}, {{business.phone}}: its default number as written in its country, E.164 in a tel: link) and the sender's ({{user.first_name}}: the User sending, empty where none does, as in a workflow). Each comes with what it holds and the older spellings that read the same value ({{record.firstName}}). Write one with a fallback after a bar: {{contact.first_name|there}}.",
    input: z.object({ for: For }),
    output: z.object({ fields: z.array(OfferedMergeField) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ for: 'message' }, { for: 'email' }],
    handler: async (_input, context) => ({ fields: await offeredMergeFields(context) }),
  });

  const check = recordTool({
    name: 'merge-fields.check',
    title: 'Check merge fields',
    description:
      'Names the merge fields of some text (a message, a subject, a snippet) or of an email template (emailTemplateId: its subject and text) that nothing knows, once each: each would go out empty, or as its fallback. It never refuses: an editor shows them as a warning before a send, a save or a publish, with a way to go ahead.',
    input: z.object({
      texts: listParam(z.string().max(20_000))
        .refine((all) => all.length <= 20, 'At most 20 texts.')
        .optional(),
      emailTemplateId: Id.optional(),
      for: For,
    }),
    output: z.object({ unknown: z.array(z.string()) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ texts: ['Hi {{contact.first_name|there}}, your size is {{contact.shoe_size}}.'] }],
    handler: async (input, context) => {
      const asEmail = { also: isRss };
      const unknown = await unknownMergeFields(context, (input.texts ?? []).flatMap(mergeFieldsIn), input.for === 'email' ? asEmail : {});
      if (input.emailTemplateId !== undefined) {
        const got = await context.tools.call(TEMPLATE_READ, { id: input.emailTemplateId });
        if (!got.ok) throw new ToolError(got.error);
        const template = got.data as { subject?: unknown; document?: unknown };
        for (const field of await unknownMergeFields(context, texts([template.subject, template.document]).flatMap(mergeFieldsIn), asEmail)) unknown.push(field);
      }
      return { unknown: [...new Set(unknown)] };
    },
  });

  return [list, check];
}
