// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createRequire } from 'node:module';
import { vertexGroundedSearch } from '@mados/ai';
import { expect, it } from 'vitest';

const question = 'When are the two local markets open?';
const answer = 'The river market opens Saturday. Oak Square opens Sunday.';
const grounding = {
  groundingChunks: [
    { web: { uri: 'https://river-market.example/hours', title: 'River market' } },
    { web: { uri: 'https://oak-square.example/hours', title: 'Oak Square' } },
  ],
  groundingSupports: [
    { segment: { startIndex: 0, endIndex: 32, text: 'The river market opens Saturday.' }, groundingChunkIndices: [0] },
    { segment: { startIndex: 33, endIndex: 57, text: 'Oak Square opens Sunday.' }, groundingChunkIndices: [1] },
  ],
  webSearchQueries: ['river market hours', 'oak square hours'],
  searchEntryPoint: { renderedContent: '<div>Market opening hours</div>' },
};

type Options = Parameters<typeof vertexGroundedSearch>[0];
type AuthClient = NonNullable<NonNullable<Options['googleAuthOptions']>['authClient']>;

function localAuth() {
  const fromAi = createRequire(import.meta.resolve('@mados/ai'));
  const fromVertex = createRequire(fromAi.resolve('@ai-sdk/google-vertex'));
  const { OAuth2Client } = fromVertex('google-auth-library') as { OAuth2Client: new () => AuthClient };
  const client = new OAuth2Client();
  client.setCredentials({ access_token: 'synthetic-market-fixture', expiry_date: Date.now() + 3_600_000 });
  return client;
}

function provider(fetch: NonNullable<Options['fetch']>) {
  return vertexGroundedSearch({ project: 'market-fixture', region: 'europe-west4', model: 'gemini-2.5-flash', googleAuthOptions: { authClient: localAuth() }, fetch });
}

function response(metadata: unknown) {
  return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: answer }] }, finishReason: 'STOP', groundingMetadata: metadata }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 12, cachedContentTokenCount: 4, totalTokenCount: 22 } });
}

it('submits only the question to the regional model and returns its answer, ordered citations and Search suggestions intact', async () => {
  const requests: { url: string; method: string; body: unknown }[] = [];
  const search = provider(async (url, init) => {
    const req = new Request(url, init);
    requests.push({ url: req.url, method: req.method, body: await req.json() });
    return response(grounding);
  });
  const usage: unknown[] = [];
  const result = await search.answer(question, new AbortController().signal, (row) => usage.push(row));
  expect(usage).toEqual([{ model: 'gemini-2.5-flash', region: 'europe-west4', inputTokens: 10, outputTokens: 12, cachedInputTokens: 4 }]);
  expect(requests).toHaveLength(1);
  const request = requests[0]!;
  expect(new URL(request.url).hostname).toBe('europe-west4-aiplatform.googleapis.com');
  expect(new URL(request.url).pathname).toContain('/projects/market-fixture/locations/europe-west4/publishers/google/models/gemini-2.5-flash:generateContent');
  expect(request.method).toBe('POST');
  expect(request.body).toMatchObject({ contents: [{ role: 'user', parts: [{ text: question }] }], tools: [{ googleSearch: {} }] });
  expect(request.body).not.toHaveProperty('systemInstruction');
  expect(result).toEqual({ text: answer, grounding });
});

it('refuses an ungrounded answer even when the model confidently returns text', async () => {
  const search = provider(() => Promise.resolve(response({ webSearchQueries: ['markets'] })));
  await expect(search.answer(question, new AbortController().signal)).rejects.toThrow();
});

it('an already cancelled search never asks the provider', async () => {
  let calls = 0;
  const search = provider(() => { calls++; return Promise.resolve(response(grounding)); });
  await expect(search.answer(question, AbortSignal.abort())).rejects.toThrow();
  expect(calls).toBe(0);
});
