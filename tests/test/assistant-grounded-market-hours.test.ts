// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { sweepOperations } from '@mados/tools';
import { afterAll, beforeAll, expect, it } from 'vitest';
import * as z from 'zod';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { ADMIN, OWNER, accountScope, aiUsage, ok, rest } from './attack-ai.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  ok(await accountScope(h).call('wallet.topups.create', { amount: { amountMicros: 80_000_000, currency: 'USD' } }), 'fund the agency fixture');
}, 600_000);
afterAll(async () => { await h?.close(); });

it('the person who asks in the assistant sees the grounded answer, citations and suggestions after one charged search', async () => {
  const query = 'River market opening hours this Saturday';
  const answer = {
    text: 'The river market opens at nine on Saturday.',
    grounding: {
      groundingChunks: [{ web: { uri: 'https://market-hours.example/saturday', title: 'River market hours' } }],
      groundingSupports: [{ segment: { startIndex: 0, endIndex: 43, text: 'The river market opens at nine on Saturday.' }, groundingChunkIndices: [0] }],
      webSearchQueries: ['river market Saturday', 'river market opening time'],
      searchEntryPoint: { renderedContent: '<div><a href="https://www.google.com/search?q=river+market">river market Saturday</a></div>' },
    },
  };
  const queries: string[] = [];
  const usage = { model: 'fixture-flash', region: 'europe-west4', inputTokens: 37, outputTokens: 18, cachedInputTokens: 4 };
  Object.assign(h.fakes.search.provider, {
    answer(question: string, signal: AbortSignal, report?: (u: typeof usage) => void) {
      signal.throwIfAborted();
      queries.push(question);
      report?.(usage);
      return Promise.resolve(answer);
    },
  });
  const browser = await h.browser();
  const ownerPage = await browser.page({ as: OWNER, subAccount: null });
  await ownerPage.goto('/agency/settings/privacy');
  const control = ownerPage.getByRole('switch', { name: 'Let the assistant search the web' });
  await control.waitFor({ state: 'visible' });
  const getChoice = async (who: string, place: string | null) =>
    ok<{ value: boolean; source: string }>(await rest(h, who, place).call('settings.get', { key: 'ai.gemini-web-search' }), 'read the agency search choice');
  const choose = async (enabled: boolean) => {
    const saved = ownerPage.waitForResponse((r) => new URL(r.url()).pathname === '/api/settings/gemini-search/set' && r.request().method() === 'POST');
    await control.click();
    expect((await saved).status()).toBe(200);
    await expect.poll(() => control.isChecked()).toBe(enabled);
    expect((await getChoice(OWNER, null)).value).toBe(enabled);
  };
  expect(await control.isChecked()).toBe(false);
  expect((await getChoice(OWNER, null)).source).toBe('default');
  const refused = await rest(h, ADMIN, 'Acme').call('settings.gemini-search.set', { enabled: true });
  expect(refused.ok).toBe(false);
  const suppressedSearch = async (text: string) => {
    h.fakes.ai.script([{ tool: 'ai.web.search', input: { query: text } }, { text: 'Search is switched off.' }]);
    await rest(h, ADMIN, 'Acme').call('assistant.messages.send', { text });
  };
  const initialSearchIds = new Set((await aiUsage(h)).filter((event) => event.item.includes('search')).map((event) => event.opId));
  await suppressedSearch('Find the river market hours before the agency opts in');
  expect(queries).toEqual([]);
  const currentSearchIds = async () => new Set((await aiUsage(h)).filter((event) => event.item.includes('search') && !initialSearchIds.has(event.opId)).map((event) => event.opId));
  expect((await currentSearchIds()).size).toBe(0);
  await choose(true);
  expect((await getChoice(OWNER, 'Cedar')).value).toBe(true);
  expect((await getChoice('Owner of Kestrel', null)).value).toBe(false);

  h.fakes.ai.script([{ tool: 'ai.web.search', input: { query } }, { text: 'This second model call should never be needed.' }]);
  const previous = new Set((await aiUsage(h)).map((event) => event.opId));
  const modelBefore = h.fakes.ai.calls.length;
  const page = await browser.page({ as: ADMIN, subAccount: 'Acme' });
  await page.goto(browser.path('Acme', 'home'));
  await page.getByTestId('assistant-toggle').click();
  await page.getByTestId('assistant-input').fill(query);
  const pending = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/assistant/messages/send' && r.request().method() === 'POST');
  await page.getByTestId('assistant-send').click();
  const response = await pending;
  expect(response.status()).toBe(200);
  const sent: unknown = await response.json();
  const reply = z.object({ chat: z.object({ id: z.string().uuid() }) });
  const parsed = z.union([z.object({ data: reply }), reply]).parse(sent);
  const chatId = 'data' in parsed ? parsed.data.chat.id : parsed.chat.id;
  const card = page.getByTestId('assistant-grounded-answer');
  await card.getByText(answer.text, { exact: true }).waitFor({ state: 'visible', timeout: 15_000 });
  expect(await card.getByRole('link', { name: 'River market hours' }).getAttribute('href')).toBe(answer.grounding.groundingChunks[0]!.web.uri);
  expect(await card.getByRole('link', { name: 'river market Saturday' }).getAttribute('href')).toBe('https://www.google.com/search?q=river+market');
  expect(queries).toEqual([query]);
  expect(h.fakes.ai.calls.slice(modelBefore).filter((call) => call.kind === 'text' && call.result === 'answered')).toHaveLength(1);

  const saved = ok<{ messages: { groundedAnswer?: typeof answer }[] }>(await rest(h, ADMIN, 'Acme').call('assistant.chats.get', { id: chatId }), 'reopen the conversation');
  expect(saved.messages.at(-1)?.groundedAnswer).toEqual(answer);
  const cli = h.as(ADMIN, { subAccount: 'Acme' }).driver('cli');
  const cliChat = ok<{ messages: { groundedAnswer?: unknown }[] }>(await cli.call('assistant.chats.get', { id: chatId }), 'read the ordinary chat from the same person’s CLI');
  expect(cliChat.messages).toHaveLength(saved.messages.length);
  expect(JSON.stringify(cliChat)).toContain(query);
  expect(JSON.stringify(cliChat)).not.toContain(answer.text);
  expect(JSON.stringify(cliChat)).not.toContain(answer.grounding.groundingChunks[0]!.web.uri);
  expect(JSON.stringify(sent)).not.toContain(answer.text);
  const colleague = await rest(h, 'Sam', 'Acme').call('assistant.chats.get', { id: chatId });
  expect(colleague.ok).toBe(false);
  expect(JSON.stringify(colleague)).not.toContain(answer.text);
  const stored = await h.pools.migrator.query<{ data: unknown }>('SELECT data FROM ai_items WHERE parent_id = $1 AND sub_account_id = $2', [chatId, h.world.subAccount('Acme').id]);
  expect(stored.rows.length).toBeGreaterThan(0);
  expect(JSON.stringify(stored.rows)).not.toContain(answer.text);
  const { rows: measured } = await h.pools.migrator.query(
    `SELECT model, region, input_tokens, output_tokens, cached_input_tokens, reported_grounding_queries FROM ai_calls
     WHERE sub_account_id = $1 AND feature = 'web-search'`, [h.world.subAccount('Acme').id],
  );
  expect(measured).toEqual([{ model: 'fixture-flash', region: 'europe-west4', input_tokens: '37', output_tokens: '18', cached_input_tokens: '4', reported_grounding_queries: 2 }]);
  await expect.poll(async () => {
    const usage = (await aiUsage(h)).filter((event) => !previous.has(event.opId) && event.item.includes('search') && ['settled', 'charged', 'charged_late'].includes(event.outcome));
    return new Set(usage.map((event) => event.opId)).size;
  }, { timeout: 15_000 }).toBe(1);

  const cliQuery = 'Find the river market closing time from my CLI';
  h.fakes.ai.script([{ tool: 'ai.web.search', input: { query: cliQuery } }, { text: 'Search needs the assistant panel.' }]);
  const cliReply = await cli.call('assistant.messages.send', { text: cliQuery });
  expect(JSON.stringify(cliReply)).not.toContain(answer.text);
  expect(queries).toEqual([query]);
  const searchCharges = (await aiUsage(h)).filter((event) => !previous.has(event.opId) && event.item.includes('search'));
  expect(new Set(searchCharges.map((event) => event.opId)).size).toBe(1);

  const parked = Promise.withResolvers<void>();
  const later = 'How late is the market open on Sunday?';
  const calls = h.fakes.ai.calls.length;
  h.fakes.ai.script([{ tool: 'ai.web.search', input: { query: later }, wait: parked.promise }, { text: 'Search is switched off.' }]);
  const pendingTurn = rest(h, ADMIN, 'Acme').call('assistant.messages.send', { text: later });
  try {
    await expect.poll(() => h.fakes.ai.calls.length, { timeout: 15_000 }).toBeGreaterThan(calls);
    await choose(false);
  } finally {
    parked.resolve();
    await pendingTurn;
  }
  expect(queries).toEqual([query]);
  expect((await currentSearchIds()).size).toBe(1);
  await suppressedSearch('Find this week’s market hours after the agency opts out');
  expect(queries).toEqual([query]);
  expect((await currentSearchIds()).size).toBe(1);
  await ownerPage.reload();
  await control.waitFor({ state: 'visible' });
  expect(await control.isChecked()).toBe(false);

  const { rows: deadlines } = await h.pools.migrator.query<{ expires_at: Date }>(
    `SELECT op.expires_at FROM tool_operations op JOIN ai_grounded_answers a
     USING (account_id, sub_account_id, principal_kind, principal_id, operation_id)
     WHERE a.sub_account_id = $1`, [h.world.subAccount('Acme').id],
  );
  expect(deadlines).toHaveLength(1);
  await sweepOperations(h.pools.migrator, { now: new Date(deadlines[0]!.expires_at).getTime() + 1000 });
  const expired = ok<{ messages: { groundedAnswer?: unknown }[] }>(await rest(h, ADMIN, 'Acme').call('assistant.chats.get', { id: chatId }), 'reopen after the search receipt expires');
  expect(expired.messages.at(-1)?.groundedAnswer).toBeNull();
  expect(JSON.stringify(expired)).not.toContain(answer.text);
}, 120_000);
