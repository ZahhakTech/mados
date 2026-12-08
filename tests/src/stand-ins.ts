// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { INTERNAL_AGENTS, defineTool, type AnyTool } from '@mados/tools';
import * as z from 'zod';

export function sensitiveStandIn(): AnyTool {
  return defineTool({
    name: 'standin.erase',
    title: 'Erase for good (stand-in)',
    description: 'Stands in for a permanent erase: a sensitive action an internal agent needs a person to approve. It only records that it ran.',
    input: z.object({ reason: z.string().trim().min(1).max(200).optional().describe('Why, in a few words.') }),
    output: z.object({ erased: z.boolean() }),
    scope: 'either',
    tables: ['activity_log'],
    actionClass: 'irreversible',
    undo: { none: 'Erasing is permanent.' },
    caps: {},
    spends: false,
    permission: { module: 'standin', action: 'delete' },
    principals: ['user', ...INTERNAL_AGENTS],
    sensitive: { kind: 'permanent' },
    consent: false,
    exposure: 'all',
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{}, { reason: 'The person asked to be forgotten.' }],
    mcp: { core: true },
    handler: (_input, context) => {
      context.activity.event({ type: 'standin.erased', schemaVersion: 1, data: {} });
      return Promise.resolve({ erased: true });
    },
  });
}
