// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AnyTool } from './define-tool.ts';
import { ToolError } from './errors.ts';

export const PORTAL_PARTS_READ = 'memberships.portal.parts';

export function guardPortalPart(tool: AnyTool): AnyTool {
  const part = tool.portalPart;
  if (part === undefined) return tool;
  return {
    ...tool,
    handler: async (input, context) => {
      if (context.tenant.principal.kind === 'member') {
        const read = await context.tools.call(PORTAL_PARTS_READ, {});
        if (!read.ok || (read.data as { parts?: Record<string, unknown> }).parts?.[part] !== true) throw new ToolError({ code: 'not_found', message: 'Not found.' });
      }
      return tool.handler(input, context);
    },
  };
}
