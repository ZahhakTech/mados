// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, type ToolContext } from '@mados/tools';

export async function callTool<T>(context: ToolContext, name: string, input: unknown, key?: string): Promise<T> {
  const result = await context.tools.call(name, input, key === undefined ? {} : { key });
  if (!result.ok) throw new ToolError(result.error);
  return result.data as T;
}
