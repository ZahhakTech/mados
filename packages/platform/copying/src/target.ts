// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, type ToolContext } from '@mados/tools';

export const COPY_AT_ACCOUNT_SCOPE = 'Copying into another Sub-account is done at Account scope (without a Sub-account), where both Sub-accounts are in reach.';

export async function copyTarget<From extends string | null>(context: ToolContext, copy: { to: string | undefined; from: From; path: string; as?: string }): Promise<string | From> {
  const target = copy.to ?? copy.from;
  const here = context.tenant.subAccountId;
  if (target === null) {
    if (here === null) return copy.from;
    throw new ToolError({ code: 'not_found', message: 'Not found.' });
  }
  if (target === here) return target;
  const reached = context.reaches !== undefined && (await context.reaches(target));
  if (!reached) throw new ToolError({ code: 'not_found', message: 'Not found.' });
  if (here !== null) throw new ToolError({ code: 'invalid_input', message: COPY_AT_ACCOUNT_SCOPE, fields: [{ path: copy.path, message: COPY_AT_ACCOUNT_SCOPE }] });
  if (copy.as !== undefined) await copyAllowedIn(context, copy.as, target);
  return target;
}

export async function copyAllowedIn(context: ToolContext, tool: string, subAccountId: string): Promise<void> {
  if (subAccountId === context.tenant.subAccountId) return;
  const decided = context.checkFor ? await context.checkFor({ tool, subAccountId }) : null;
  if (decided?.outcome === 'allow') return;
  throw new ToolError({ code: 'forbidden', message: decided?.reason ?? 'Your Role does not allow this in one of those Sub-accounts.' });
}
