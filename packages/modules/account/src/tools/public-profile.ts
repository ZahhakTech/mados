// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, PRINCIPALS, dbOf, notFound, one } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { accountTool } from '../shapes.ts';
import { contactOf, type ClientContact } from '../store.ts';

const PUBLIC_PAGES = ['review-pages.get'] as const;

export function publicProfileTools(): AnyTool[] {
  const get = accountTool({
    name: 'clients.public-profile.get',
    title: "Read the Sub-account's public name, logo and website",
    description:
      "The name, logo (its media library file's id) and website of the Sub-account the call is in, as its public pages show them: the ones Settings > Business profile edits. It runs only inside a public page's own read (the review page), never on its own, and names no other Sub-account.",
    input: z.object({}),
    output: z.object({ name: z.string(), logoFileId: Id.nullable(), website: z.string().nullable() }),
    scope: 'sub-account',
    principals: [...PRINCIPALS, 'visitor'],
    nestedIn: PUBLIC_PAGES,
    tables: [],
    actionClass: 'read',
    permission: { module: 'clients', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const id = context.tenant.subAccountId;
      if (id === null) throw notFound();
      const found = await one<{ name: string; logo_file_id: string | null; contact: Partial<ClientContact> | null }>(
        dbOf(context),
        `SELECT s.name, c.logo_file_id, c.contact FROM sub_accounts s LEFT JOIN client_settings c ON c.sub_account_id = s.id AND c.account_id = s.account_id
          WHERE s.account_id = tenancy.account_id() AND s.id = $1 AND s.purged_at IS NULL`,
        [id],
      );
      if (!found) throw notFound();
      return { name: found.name, logoFileId: found.logo_file_id, website: contactOf(found.contact).website };
    },
  });
  return [get];
}
