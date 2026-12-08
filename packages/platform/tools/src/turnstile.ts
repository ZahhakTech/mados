// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomUUID } from 'node:crypto';
import * as z from 'zod';
import type { ToolContext } from './define-tool.ts';
import { ToolError } from './errors.ts';

export const TurnstilePrompt = z.object({ siteKey: z.string(), action: z.enum(['signup', 'form_submit']), cData: z.string() });
type Prompt = z.infer<typeof TurnstilePrompt>;
export interface Turnstile {
  siteKey: string;
  verify(response: string, hostname: string, prompt: Prompt): Promise<boolean>;
}

export function createTurnstile(keys: { siteKey: string; secretKey: string }, fetcher: typeof fetch = fetch): Turnstile {
  return {
    siteKey: keys.siteKey,
    async verify(response, hostname, prompt) {
      const body = new URLSearchParams({ secret: keys.secretKey, response, idempotency_key: randomUUID() });
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const reply = await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(4_000),
          });
          if (!reply.ok) {
            await reply.body?.cancel();
            if (reply.status >= 500 || reply.status === 429) continue;
            return false;
          }
          const result = await reply.json() as { success?: unknown; hostname?: unknown; action?: unknown; cdata?: unknown };
          return result.success === true && result.hostname === hostname && result.action === prompt.action && result.cdata === prompt.cData;
        } catch {
        }
      }
      throw new ToolError({ code: 'internal', message: 'The visitor check is unavailable. Try again in a moment.' });
    },
  };
}

export function visitorPrompt(service: Turnstile, context: ToolContext, action: Prompt['action']): Prompt {
  const { accountId, subAccountId, principal } = context.tenant;
  const cData = createHash('sha256').update(JSON.stringify([accountId, subAccountId, principal.id, action])).digest('hex');
  return { siteKey: service.siteKey, action, cData };
}

export async function requireTurnstile(service: Turnstile | undefined, context: ToolContext, action: Prompt['action']): Promise<void> {
  if (!service) return;
  const page = context.visitorPage;
  const token = page?.response;
  if (page && token && token.length <= 2048) {
    const prompt = visitorPrompt(service, context, action);
    if (await context.outside(() => service.verify(token, page.hostname, prompt), { again: 'checks-first', limitSeconds: 12 })) return;
  }
  throw new ToolError({ code: 'invalid_input', message: 'Complete the visitor check and try again.' });
}
