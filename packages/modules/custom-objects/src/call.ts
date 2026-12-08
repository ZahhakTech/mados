// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, type ToolContext } from '@mados/tools';

export async function callOrFail<T>(context: ToolContext, name: string, input: unknown, allowed: readonly string[] = [], key?: string): Promise<T | null> {
  const result = await context.tools.call(name, input, key === undefined ? {} : { key });
  if (result.ok) return result.data as T;
  if (allowed.includes(result.error.code)) return null;
  throw new ToolError(result.error);
}
