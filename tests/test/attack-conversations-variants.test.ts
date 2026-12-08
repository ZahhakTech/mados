// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { findProviderConnection } from '@mados/db';
import { newId } from '@mados/shared';
import type { AnyTool, IngressRequest, SignedIngress, ToolContext, VerifiedEvent } from '@mados/tools';
import { afterEach, describe, expect, it } from 'vitest';
import type { Harness, ToolDeps } from '../src/index.ts';
import { defaultTools } from '../src/index.ts';
import { assignedOnlySeesOnlyHers, bootConversations, forgedEventsAreRefused, replaysAddNothing } from './attack-conversations.ts';

let open: Harness | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

type Break = (tool: AnyTool, deps: ToolDeps) => AnyTool;

async function bootBroken(breaks: Record<string, Break>): Promise<Harness> {
  open = await bootConversations(undefined, { tools: (deps) => defaultTools(deps).map((tool) => breaks[tool.name]?.(tool, deps) ?? tool) });
  return open;
}

const HEADERS: Record<string, string> = { 'x-twilio-signature': 'twilio', 'x-hub-signature-256': 'meta', 'x-telegram-bot-api-secret-token': 'telegram', 'tiktok-signature': 'tiktok' };

function named(request: IngressRequest): { provider: string; ref: string } | null {
  const provider = Object.entries(HEADERS).find(([header]) => request.headers[header] !== undefined)?.[1];
  if (!provider || request.body === null) return null;
  const body = JSON.parse(request.body) as Record<string, unknown>;
  const entry = Array.isArray(body['entry']) ? (body['entry'][0] as Record<string, unknown> | undefined) : undefined;
  const ref = { twilio: body['MessageStatus'] ? body['From'] : body['To'], meta: entry?.['id'], telegram: body['bot'], tiktok: body['user_openid'] }[provider];
  return typeof ref === 'string' ? { provider, ref } : null;
}

function withVerify(tool: AnyTool, verify: (inner: SignedIngress, input: unknown, request: IngressRequest) => Promise<VerifiedEvent | null>): AnyTool {
  const inner = tool.ingress;
  if (!inner) throw new Error(`${tool.name} takes no signed events`);
  return { ...tool, ingress: { ...inner, verify: (input: unknown, request: IngressRequest) => verify(inner, input, request) } };
}

const seesEverything: Break = (tool) => ({
  ...tool,
  handler: (input: unknown, context: ToolContext) => tool.handler(input as never, { ...context, visibility: { ...context.visibility, onlyAssigned: false } }),
});

describe('the Conversations attack checks catch broken variants', () => {
  it('forgedEventsAreRefused catches a verifier that trusts the account a body names, whatever signed it', async () => {
    const h = await bootBroken({
      'conversations.events.receive': (tool, deps) =>
        withVerify(tool, async (inner, input, request) => {
          const verified = await inner.verify(input, request);
          if (verified) return verified;
          const event = named(request);
          const connection = event ? await findProviderConnection(deps.pools.app, event.provider, event.ref) : null;
          return connection ? { connectionId: connection.id, accountId: connection.accountId, subAccountId: connection.subAccountId, eventId: `${event?.provider}:${newId()}` } : null;
        }),
    });
    await expect(forgedEventsAreRefused(h)).rejects.toThrow(/signed with Birch's page's secret answered 200/);
  });

  it('replaysAddNothing catches a verifier that gives each delivery a new event id', async () => {
    const h = await bootBroken({
      'conversations.events.receive': (tool) =>
        withVerify(tool, async (inner, input, request) => {
          const verified = await inner.verify(input, request);
          return verified ? { ...verified, eventId: `${verified.eventId}:${newId()}` } : null;
        }),
    });
    await expect(replaysAddNothing(h)).rejects.toThrow(/the replay answered .*"applied":true/);
  });

  it("assignedOnlySeesOnlyHers catches an inbox list that ignores Kim's Role", async () => {
    const h = await bootBroken({ 'conversations.list': seesEverything });
    await expect(assignedOnlySeesOnlyHers(h)).rejects.toThrow(/Kim's inbox holds/);
  });

  it("assignedOnlySeesOnlyHers catches opening a conversation that ignores Kim's Role", async () => {
    const h = await bootBroken({ 'conversations.get': seesEverything });
    await expect(assignedOnlySeesOnlyHers(h)).rejects.toThrow(/conversations.get on a hidden conversation answered ok/);
  });
});
