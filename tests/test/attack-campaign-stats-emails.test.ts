// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  h.currentStep = 'attack-campaign-stats-emails';
  await check('the sender is ready');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = <T = void>(name: string) => attackCheck<T>('campaign-stats-emails.ts', name, { h, expect: acceptanceExpect });

const TOOLS = ['email-campaigns.statistics.get', 'email-campaigns.results.get', 'email-logs.stats', 'email-logs.summary'] as const;

async function described(): Promise<Record<string, string>> {
  const session = h.assistant('Sam', { subAccount: 'Acme' });
  const token = (await session.token('mcp')) ?? '';
  const response = await h.fetch(`https://${session.host}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'actions_search', arguments: { detail: 'full', names: TOOLS.map((t) => t.replace(/[.-]/g, '_')) } } }),
  });
  const body = (await response.json()) as { result?: { structuredContent?: { actions?: { name: string; description: string }[]; unknown?: string[] } } };
  const out: Record<string, string> = {};
  for (const a of body.result?.structuredContent?.actions ?? []) out[TOOLS.find((t) => t.replace(/[.-]/g, '_') === a.name) ?? a.name] = a.description;
  console.log(`CAMPAIGN-STATS-EMAILS described ${JSON.stringify({ ...out, unknown: body.result?.structuredContent?.unknown ?? [] })}`);
  return out;
}

describe('what an assistant is told the emails figure counts, over MCP', () => {
  it("regression: the Statistics' description says emails counts every email made for the recipients, whether it went or not, cancelled ones too", async () => {
    const statistics = (await described())['email-campaigns.statistics.get'] ?? '';
    expect(statistics, 'actions_search serves email-campaigns.statistics.get').not.toBe('');
    expect(statistics).toMatch(/recipients \(emails: whether each went or not, cancelled ones too\)/);
  });

  it("regression: a Campaign's own results (email-campaigns.results.get) are described over MCP with emails as every email made for the recipients, whether it went or not, cancelled ones too", async () => {
    const results = (await described())['email-campaigns.results.get'] ?? '';
    expect(results, 'actions_search serves email-campaigns.results.get').not.toBe('');
    expect(results).toMatch(/recipients \(emails: whether each went or not, cancelled ones too\)/);
  });

  it("regression: Email's own figures by day (email-logs.stats), which an assistant finds too, are described with emails as every email made for the recipients, whether it went or not, cancelled ones too, beside sent", async () => {
    const stats = (await described())['email-logs.stats'] ?? '';
    expect(stats, 'actions_search serves email-logs.stats').not.toBe('');
    expect(stats).toMatch(/recipients \(emails: whether each went or not, cancelled ones too\)/);
  });
});

describe('the emails figure counts the cancelled emails, sent does not', () => {
  it("a Campaign held for a later day then cancelled keeps both its emails in its results and in the Statistics' emails; sent counts only the other Campaign's two, which went", async () => {
    const seen = await check<{
      reached: number;
      heldBefore: string[];
      heldAfter: string[];
      results: Record<'whole' | 'heldBeforeCancel' | 'cancelled', { emails: number; failed: number[] }>;
      statistics: Record<'before' | 'after', { emails: number | null; sent: number | null }>;
    }>('a Campaign sent whole and another held then cancelled');
    console.log(`CAMPAIGN-STATS-EMAILS cancelled ${JSON.stringify(seen)}`);
    expect({ reached: seen.reached, heldBefore: seen.heldBefore, heldAfter: seen.heldAfter }, 'guard: the whole one reached its two readers; the other two were held, then cancelled').toEqual({
      reached: 2,
      heldBefore: ['held', 'held'],
      heldAfter: ['failed', 'failed'],
    });
    expect(
      { whole: seen.results.whole.emails, heldBeforeCancel: seen.results.heldBeforeCancel.emails, cancelled: seen.results.cancelled.emails },
      "each Campaign's results count its two recipients' emails, the cancelled ones too",
    ).toEqual({ whole: 2, heldBeforeCancel: 2, cancelled: 2 });
    const { before, after } = seen.statistics;
    expect({ emails: (after.emails ?? 0) - (before.emails ?? 0), sent: (after.sent ?? 0) - (before.sent ?? 0) }, "the Statistics' emails grew by all four, sent by the two that went").toEqual({ emails: 4, sent: 2 });
  }, 6 * 60_000);
});
