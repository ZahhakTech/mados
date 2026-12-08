// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelPort, ModelRequest } from '@mados/ai';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const AI_PACKAGE = fileURLToPath(new URL('../../packages/modules/ai/', import.meta.url));
const VERTEX_ENTRY = realpathSync(join(AI_PACKAGE, 'node_modules/@ai-sdk/google-vertex/dist/index.mjs'));

interface Seen {
  model: string;
  providerOptions: unknown;
  tools: number;
}
const seen: Seen[] = [];

function recordingModel(modelId: string) {
  return {
    specificationVersion: 'v3' as const,
    provider: 'google.vertex.chat',
    modelId,
    supportedUrls: {},
    doGenerate(options: { providerOptions?: unknown; tools?: unknown[] }) {
      seen.push({ model: modelId, providerOptions: options.providerOptions ?? null, tools: options.tools?.length ?? 0 });
      return Promise.resolve({
        content: [{ type: 'text' as const, text: 'Done.' }],
        finishReason: { unified: 'stop' as const, raw: 'STOP' },
        usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 2, text: 2, reasoning: undefined } },
        warnings: [],
      });
    },
    doStream() {
      return Promise.reject(new Error('not streamed'));
    },
  };
}

let port: ModelPort;
let everyday = '';
let larger = '';
beforeAll(async () => {
  vi.resetModules();
  vi.doMock(VERTEX_ENTRY, () => ({
    createVertex: () => Object.assign((modelId: string) => recordingModel(modelId), { image: () => null, textEmbeddingModel: () => null, video: () => null }),
  }));
  const ai = await import('@mados/ai');
  port = ai.vertexModelPort({ project: 'harness-project', regions: ['us-central1'] });
  everyday = ai.DEFAULT_MODELS.text;
  larger = ai.DEFAULT_PRO_MODEL;
});
afterAll(() => {
  vi.doUnmock(VERTEX_ENTRY);
  vi.resetModules();
});

const TOOL = { name: 'contacts.get', description: 'Reads a Contact.', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } };

async function sent(model: string, extra: Partial<ModelRequest>): Promise<Seen> {
  const before = seen.length;
  const request: ModelRequest = { requestId: `r${before}`, model, region: 'us-central1', messages: [{ role: 'user', content: 'Who is Nora?' }], ...extra };
  const reply = await port.generate(request);
  expect(reply.kind, 'the stand-in answered').toBe('text');
  const call = seen[before];
  if (!call) throw new Error('the model was not called');
  return call;
}

const LOW = { vertex: { thinkingConfig: { thinkingLevel: 'low' } } };

describe("the Vertex adapter's thinking level", () => {
  it("asked to think briefly, with tools, on our everyday Gemini Flash: thinkingLevel 'low' goes", async () => {
    const got = await sent(everyday, { thinking: 'low', tools: [TOOL] });
    expect({ tools: got.tools, providerOptions: got.providerOptions }).toEqual({ tools: 1, providerOptions: LOW });
  });

  it('with tools on a Gemini Flash but not asked to: nothing goes', async () => {
    const got = await sent(everyday, { tools: [TOOL] });
    expect(got.providerOptions).toBeNull();
  });

  it('asked to, on a Gemini Flash, with no tools offered: nothing goes', async () => {
    const got = await sent(everyday, { thinking: 'low' });
    expect(got.providerOptions).toBeNull();
  });

  it('asked to, with tools, on a Flash-Lite or on our larger model: nothing goes', async () => {
    const lite = await sent(`${everyday}-lite`, { thinking: 'low', tools: [TOOL] });
    const pro = await sent(larger, { thinking: 'low', tools: [TOOL] });
    expect({ lite: lite.providerOptions, pro: pro.providerOptions }).toEqual({ lite: null, pro: null });
  });
});
