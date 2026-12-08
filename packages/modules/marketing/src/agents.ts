// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, notByAPerson, type ToolContext } from '@mados/tools';

export function isOutsideAgent(context: Pick<ToolContext, 'tenant' | 'surface'>): boolean {
  const { kind } = context.tenant.principal;
  return kind === 'connected-assistant' || kind === 'app' || (kind === 'user' && (context.surface === 'rest' || context.surface === 'cli'));
}

export function closedToOutsideAgents(network: string, what = 'this'): ToolError {
  return new ToolError({
    code: 'closed_to_surface',
    message: `${network} closes ${what} to outside agents under its terms. A person can do it here, or the business can connect its own developer credentials for ${network}.`,
  });
}

export function holdOutsideAgents(context: Pick<ToolContext, 'tenant' | 'surface'>, network: { label: string; closed: boolean; ownCredentials: boolean }, what?: string): void {
  if (network.closed && !network.ownCredentials && isOutsideAgent(context)) throw closedToOutsideAgents(network.label, what);
}

export function holdAutomatedReplies(context: Pick<ToolContext, 'tenant' | 'surface' | 'throughCode' | 'grantId'>, site: { label: string; automatedReplies?: false }): void {
  if (site.automatedReplies !== false) return;
  if (context.tenant.principal.kind === 'user' && !isOutsideAgent(context) && !notByAPerson(context)) return;
  throw new ToolError({
    code: 'closed_to_surface',
    message: `${site.label} takes no automated replies under its terms: a person posts, edits or deletes a reply on the Reviews page. Save the words as the review's draft with reviews.reply.draft, or have AI write one with reviews.reply.suggest.`,
  });
}
