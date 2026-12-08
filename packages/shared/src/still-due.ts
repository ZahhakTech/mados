// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const STILL_DUE_TOOLS = ['calendars.reminders.due', 'calendars.notices.due', 'conversations.scheduled.due', 'payments.product-reviews.due'] as const;

export interface StillDue {
  tool: string;
  input: Record<string, unknown>;
}

export type StillDueAsk = (tool: string, input: Record<string, unknown>) => Promise<{ ok: true; data: unknown } | { ok: false; error: { message: string } }>;

export async function stillDueStop(still: StillDue | null | undefined, ask: StillDueAsk): Promise<string | null> {
  if (!still || !(STILL_DUE_TOOLS as readonly string[]).includes(still.tool)) return null;
  const asked = await ask(still.tool, still.input);
  if (!asked.ok) return `Not sent: whether it is still due could not be checked as it was leaving (${asked.error.message}).`;
  const answer = asked.data as { due?: boolean; reason?: string | null };
  return answer.due === true ? null : `Not sent: ${answer.reason ?? 'it is no longer due'}.`;
}
