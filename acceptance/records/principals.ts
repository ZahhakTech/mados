// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { as, developerApp, install } from '../_support/platform.ts';
import { ADMIN, R, done, rest, userId } from '../_support/steps.ts';
import { SMS_TOOLS, entryFor, textAgent, toolCalls, withAgent, type AgentInput } from '../_support/live-agents.ts';
import type { ModelAnswer } from '../../tests/src/fakes-ai.ts';

export const APP_TOOLS = ['developer-apps.create', 'apps.install'] as const;

export async function appIn(h: Harness, expect: Expect, asks: string[], approved?: string[], subAccount = 'Acme') {
  const made = await developerApp(h, expect, `crm app ${randomUUID().slice(0, 8)}`, asks);
  const admin = as(h, subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`, subAccount);
  return install(h, expect, admin, made.developerApp.id, approved === undefined ? {} : { scopes: approved }, subAccount);
}

export function liveAgent(h: Harness, tools: readonly string[], subAccount = 'Acme'): { driver: Driver; id: string } {
  const agent = h.liveAgent(subAccount, { tools });
  return { driver: agent.driver('internal'), id: agent.agent.id };
}

export async function editedByThree(
  h: Harness,
  expect: Expect,
  recordId: string,
  scopes: string[],
  edit: (d: Driver, n: number, who: string) => Promise<void>,
): Promise<void> {
  const app = await appIn(h, expect, scopes);
  const assistant = h.assistant('Sam', { subAccount: 'Acme' });
  await edit(rest(h, 'Sam'), 1, 'Sam');
  await edit(app.driver, 2, 'the App');
  await edit(assistant.driver('mcp'), 3, "Sam's assistant");
  const log = await done(expect, rest(h, ADMIN), R.ActivityList, { recordId }, 'the Admin opens its Activity log');
  const expected = [
    { kind: 'user', id: userId(h, 'Sam'), onBehalfOf: null },
    { kind: 'app', id: app.app.id, onBehalfOf: null },
    { kind: 'connected-assistant', id: assistant.grant.id, onBehalfOf: userId(h, 'Sam') },
  ];
  for (const want of expected) {
    const entry = log.entries.find((e) => e.principal.kind === want.kind && e.principal.id === want.id);
    expect.ok(entry, `an entry names the ${want.kind} ${want.id}; the log holds ${JSON.stringify(log.entries.map((e) => e.principal))}`);
    if (!entry) continue;
    expect.equal(entry.onBehalfOf, want.onBehalfOf, `the ${want.kind}'s entry says on whose behalf it acted`);
    const line = entry.lines.find((l) => l.recordId === recordId);
    expect.ok(line && line.before !== null && line.after !== null && JSON.stringify(line.before) !== JSON.stringify(line.after), `the ${want.kind}'s entry has before and after values`);
  }
}


export function keptFromAgent(expect: Expect, outcome: { ok: boolean }, secrets: readonly string[], what: string): void {
  expect.ok(!outcome.ok, `${what}: refused, got ${JSON.stringify(outcome)}`);
  const code = (outcome as { error?: { code?: string } }).error?.code;
  expect.ok(code === 'forbidden' || code === 'not_found', `${what}: refused as forbidden or not found, got ${code}`);
  const text = JSON.stringify(outcome);
  for (const secret of secrets) expect.ok(!text.includes(secret), `${what}: nothing about ${secret} reaches the Live AI agent`);
}

export const AGENT_TURN_TOOLS = SMS_TOOLS;

export async function agentTries(
  h: Harness,
  expect: Expect,
  definition: AgentInput,
  contact: { id: string; phone: string | null },
  body: string,
  tool: string,
  input: Record<string, unknown>,
  what: string,
): Promise<{ agentId: string; outcome: string }> {
  return withAgent(h, expect, definition, async (agent) => {
    const answers: ModelAnswer[] = [{ tool, input }, { text: 'Thanks, all noted.' }];
    await textAgent(h, expect, contact, body, answers, what);
    const entry = await entryFor(h, expect, agent.id, contact.id, (e) => toolCalls(e, tool).length > 0, `${what}: its ${tool} call in the agent's log`);
    return { agentId: agent.id, outcome: toolCalls(entry, tool)[0]?.outcome ?? 'none' };
  });
}
