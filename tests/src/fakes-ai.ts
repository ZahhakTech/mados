// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';

export const TOO_LONG_REASON = 'The input token count (1250000) exceeds the maximum number of tokens allowed (1048576).';

export class FakeAiError extends Error {
  readonly code: 'unavailable' | 'timeout' | 'invalid_key' | 'rejected' | 'too_long';
  constructor(code: FakeAiError['code'], message: string) {
    super(message);
    this.name = 'FakeAiError';
    this.code = code;
  }
}

export const FAKE_MODEL_PROVIDER = 'fake-model';
export const MODEL_REGIONS = ['us-central1', 'europe-west4', 'europe-west1', 'global'] as const;
export const EU_REGIONS = ['europe-west4', 'europe-west1'] as const;
export const OWN_MODEL_PROVIDERS = ['openai', 'anthropic'] as const;
export const BAD_KEY_REASON = 'Incorrect API key provided.';
export const REVOKED_KEY_REASON = 'This API key has been revoked.';

export interface TokenUsage {
  input: number;
  output: number;
  cached?: number;
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}

export interface ModelToolSpec {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface ModelFile {
  name?: string;
  contentType: string;
  contentBase64: string;
}

export type ModelKind = 'text' | 'image' | 'transcribe' | 'speech' | 'embed' | 'video';

export const EMBED_DIMENSIONS = 256;

export function fakeEmbedding(text: string): number[] {
  const vector = new Array<number>(EMBED_DIMENSIONS).fill(0);
  for (const raw of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const word = raw.length > 3 && raw.endsWith('s') ? raw.slice(0, -1) : raw;
    let hash = 2166136261;
    for (let i = 0; i < word.length; i++) hash = Math.imul(hash ^ word.charCodeAt(i), 16777619) >>> 0;
    vector[hash % EMBED_DIMENSIONS] = (vector[hash % EMBED_DIMENSIONS] ?? 0) + 1;
  }
  const length = Math.hypot(...vector) || 1;
  return vector.map((v) => v / length);
}

export interface ModelRequest {
  requestId: string;
  kind?: ModelKind;
  model: string;
  region: string;
  messages: readonly ModelMessage[];
  tools?: readonly ModelToolSpec[];
  files?: readonly ModelFile[];
  apiKey?: string;
  subAccountId?: string;
  seconds?: number;
  responseSchema?: Record<string, unknown>;
  signal?: AbortSignal;
  thinking?: 'low';
}

export type ModelReply =
  | { kind: 'text'; text: string; usage: TokenUsage }
  | { kind: 'tool-calls'; calls: { id: string; tool: string; input: unknown }[]; usage: TokenUsage }
  | { kind: 'image'; image: ModelFile; usage: TokenUsage }
  | { kind: 'transcript'; text: string; seconds: number; usage: TokenUsage }
  | { kind: 'speech'; audio: ModelFile; seconds: number; usage: TokenUsage }
  | { kind: 'video'; video: ModelFile; seconds: number; usage: TokenUsage }
  | { kind: 'embedding'; vectors: number[][]; usage: TokenUsage };

export interface ModelPort {
  readonly provider: string;
  readonly regions: readonly string[];
  generate(request: ModelRequest): Promise<ModelReply>;
  checkKey(apiKey: string): Promise<{ ok: true } | { ok: false; reason: string }>;
}

export type ModelAnswer =
  | { text: string; usage?: Partial<TokenUsage>; wait?: Promise<unknown>; for?: string }
  | { tool: string; input: unknown; usage?: Partial<TokenUsage>; wait?: Promise<unknown>; for?: string }
  | { tools: readonly { tool: string; input: unknown }[]; usage?: Partial<TokenUsage>; for?: string }
  | { image: string; usage?: Partial<TokenUsage> }
  | { transcript: string; seconds?: number }
  | { fail: true; kind?: ModelKind }
  | { timeout: true; kind?: ModelKind }
  | { tooLong: true; kind?: ModelKind };

export interface ModelCall {
  at: string;
  requestId: string;
  provider: string;
  kind: ModelKind;
  model: string;
  region: string;
  prompt: string;
  messages: readonly ModelMessage[];
  key: 'platform' | 'own';
  apiKey: string | null;
  tools: string[];
  specs: readonly ModelToolSpec[];
  files: number;
  subAccountId: string | null;
  thinking: 'low' | null;
  result: 'answered' | 'unavailable' | 'timeout' | 'invalid_key' | 'too_long';
  usage: TokenUsage | null;
}

export interface FakeModel {
  readonly calls: ModelCall[];
  answer(answers: readonly ModelAnswer[]): void;
  script(answers: readonly ModelAnswer[]): void;
  pending(): number;
  outage(regions: readonly string[] | 'all'): void;
  restore(): void;
  failNext(n?: number): void;
  ownKey(provider: string): string;
  revokeKey(apiKey: string): void;
  readonly provider: ModelPort;
  ownProviders(): Record<string, ModelPort>;
  reset(): void;
}

const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42', 'ascii'), Buffer.alloc(4), Buffer.from('isommp42', 'ascii')]).toString('base64');
const WAV = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WAVEfmt ', 'ascii'), Buffer.alloc(24)]).toString('base64');

const tokens = (text: string): number => Math.max(1, Math.ceil(text.length / 4));

export function schemaAnswer(schema: Record<string, unknown>, seed: string): unknown {
  let state = 2166136261;
  for (let i = 0; i < seed.length; i++) state = Math.imul(state ^ seed.charCodeAt(i), 16777619) >>> 0;
  const next = () => {
    state = Math.imul(state ^ (state >>> 15), 2246822507) >>> 0;
    state = Math.imul(state ^ (state >>> 13), 3266489909) >>> 0;
    return (state ^= state >>> 16) >>> 0;
  };
  const defs = (schema['$defs'] ?? schema['definitions'] ?? {}) as Record<string, Record<string, unknown>>;
  const WORDS = ['bright', 'local', 'friendly', 'quick', 'trusted', 'fresh', 'simple', 'clear'];
  const value = (node: Record<string, unknown>, name: string, depth: number): unknown => {
    const ref = node['$ref'];
    if (typeof ref === 'string') {
      const target = defs[ref.replace(/^#\/(\$defs|definitions)\//, '')];
      return target === undefined || depth > 8 ? null : value(target, name, depth + 1);
    }
    if ('const' in node) return node['const'];
    if (Array.isArray(node['enum']) && node['enum'].length > 0) return node['enum'][next() % node['enum'].length];
    const options = (node['anyOf'] ?? node['oneOf']) as Record<string, unknown>[] | undefined;
    if (Array.isArray(options) && options.length > 0) return value(options.find((o) => o['type'] !== 'null') ?? options[0] ?? {}, name, depth + 1);
    const types = Array.isArray(node['type']) ? (node['type'] as string[]).filter((t) => t !== 'null') : [node['type']];
    const type = types[0] ?? (node['properties'] ? 'object' : node['items'] ? 'array' : 'string');
    switch (type) {
      case 'object': {
        const properties = (node['properties'] ?? {}) as Record<string, Record<string, unknown>>;
        return Object.fromEntries(Object.entries(properties).map(([key, property]) => [key, value(property, key, depth + 1)]));
      }
      case 'array': {
        const items = (node['items'] ?? { type: 'string' }) as Record<string, unknown>;
        const least = typeof node['minItems'] === 'number' ? node['minItems'] : 1;
        const most = typeof node['maxItems'] === 'number' ? node['maxItems'] : least + 2;
        const count = Math.max(least, Math.min(most, depth > 6 ? least : 3));
        return Array.from({ length: count }, (_, i) => value(items, `${name} ${i + 1}`, depth + 1));
      }
      case 'integer':
      case 'number': {
        const low = typeof node['minimum'] === 'number' ? node['minimum'] : 1;
        const high = typeof node['maximum'] === 'number' ? node['maximum'] : low + 9;
        const n = low + (next() % (Math.floor(high - low) + 1));
        return type === 'integer' ? Math.floor(n) : n;
      }
      case 'boolean':
        return next() % 2 === 0;
      case 'null':
        return null;
      default: {
        const words = `${WORDS[next() % WORDS.length] ?? 'sample'} ${name || 'text'}`;
        const least = typeof node['minLength'] === 'number' ? node['minLength'] : 1;
        const most = typeof node['maxLength'] === 'number' ? node['maxLength'] : 200;
        const text = words.length >= least ? words : words.padEnd(least, ' x');
        return text.slice(0, Math.max(1, most));
      }
    }
  };
  return value(schema, '', 0);
}

function queueOf(answer: ModelAnswer): ModelKind {
  if ('image' in answer) return 'image';
  if ('transcript' in answer) return 'transcribe';
  if ('fail' in answer || 'timeout' in answer || 'tooLong' in answer) return answer.kind ?? 'text';
  return 'text';
}

export function createFakeModel(now: () => number): FakeModel {
  const calls: ModelCall[] = [];
  const queues = new Map<ModelKind, ModelAnswer[]>();
  const taken = new Map<string, ModelAnswer | null>();
  let down: Set<string> | 'all' = new Set();
  let failing = 0;
  const keys = new Map<string, { provider: string; revoked: boolean }>();

  const push = (answers: readonly ModelAnswer[]) => {
    for (const answer of answers) {
      const kind = queueOf(answer);
      const list = queues.get(kind) ?? [];
      list.push(answer);
      queues.set(kind, list);
    }
  };

  const forThis = (answer: ModelAnswer, prompt: string): boolean => !('for' in answer) || answer.for === undefined || prompt.includes(answer.for);
  const take = (requestId: string, kind: ModelKind, prompt: string): ModelAnswer | null => {
    if (taken.has(requestId)) return taken.get(requestId) ?? null;
    const list = queues.get(kind) ?? [];
    const at = list.findIndex((answer) => forThis(answer, prompt));
    const next = at === -1 ? null : (list.splice(at, 1)[0] ?? null);
    taken.set(requestId, next);
    return next;
  };

  const port = (provider: string, regions: readonly string[], own: boolean): ModelPort => ({
    provider,
    regions,
    checkKey(apiKey) {
      const key = keys.get(apiKey);
      if (!key || key.provider !== provider) return Promise.resolve({ ok: false, reason: BAD_KEY_REASON });
      if (key.revoked) return Promise.resolve({ ok: false, reason: REVOKED_KEY_REASON });
      return Promise.resolve({ ok: true });
    },
    generate(request) {
      const kind = request.kind ?? 'text';
      const prompt = [...request.messages.map((m) => m.content), ...(request.files ?? []).map((f) => f.name ?? f.contentType)].join('\n');
      const call: ModelCall = {
        at: new Date(now()).toISOString(),
        requestId: request.requestId,
        provider,
        kind,
        model: request.model,
        region: request.region,
        prompt,
        messages: [...request.messages],
        key: own ? 'own' : 'platform',
        apiKey: own ? (request.apiKey ?? null) : null,
        tools: (request.tools ?? []).map((t) => t.name),
        specs: [...(request.tools ?? [])],
        files: request.files?.length ?? 0,
        subAccountId: request.subAccountId ?? null,
        thinking: request.thinking ?? null,
        result: 'answered',
        usage: null,
      };
      calls.push(call);
      const fail = (result: ModelCall['result'], code: FakeAiError['code'], message: string) => {
        call.result = result;
        return Promise.reject(new FakeAiError(code, message));
      };
      if (own) {
        const key = keys.get(request.apiKey ?? '');
        if (!key || key.provider !== provider) return fail('invalid_key', 'invalid_key', BAD_KEY_REASON);
        if (key.revoked) return fail('invalid_key', 'invalid_key', REVOKED_KEY_REASON);
      }
      if (!regions.includes(request.region)) return fail('unavailable', 'unavailable', `${provider} does not run in ${request.region}.`);
      if (failing > 0) {
        failing--;
        return fail('unavailable', 'unavailable', `The model is unavailable in ${request.region}; try again.`);
      }
      if (down === 'all' || down.has(request.region)) return fail('unavailable', 'unavailable', `The model is unavailable in ${request.region}; try again.`);
      if (kind === 'embed') {
        const usage = { input: tokens(prompt), output: 0 };
        call.usage = usage;
        return Promise.resolve({ kind: 'embedding', vectors: request.messages.map((m) => fakeEmbedding(m.content)), usage });
      }
      if (kind === 'speech') {
        const usage = { input: tokens(prompt), output: 0 };
        call.usage = usage;
        return Promise.resolve({ kind: 'speech', audio: { name: 'answer.wav', contentType: 'audio/wav', contentBase64: WAV }, seconds: Math.max(1, Math.ceil(prompt.length / 15)), usage });
      }
      if (kind === 'video') {
        const usage = { input: tokens(prompt), output: 0 };
        call.usage = usage;
        return Promise.resolve({ kind: 'video', video: { name: 'video.mp4', contentType: 'video/mp4', contentBase64: MP4 }, seconds: request.seconds ?? 8, usage });
      }
      const answer = take(request.requestId, kind, prompt);
      if (answer && 'fail' in answer) return fail('unavailable', 'unavailable', `The model is unavailable in ${request.region}; try again.`);
      if (answer && 'timeout' in answer) return fail('timeout', 'timeout', 'The model did not answer in time.');
      if (answer && 'tooLong' in answer) return fail('too_long', 'too_long', TOO_LONG_REASON);
      const usageOf = (out: string, given?: Partial<TokenUsage>): TokenUsage => ({ input: given?.input ?? tokens(prompt), output: given?.output ?? tokens(out), ...(given?.cached === undefined ? {} : { cached: given.cached }) });
      let reply: ModelReply;
      if (kind === 'image') {
        const image = answer && 'image' in answer ? answer.image : PNG_1x1;
        reply = { kind: 'image', image: { name: 'image.png', contentType: 'image/png', contentBase64: image }, usage: usageOf(image.slice(0, 400), answer && 'usage' in answer ? answer.usage : undefined) };
      } else if (kind === 'transcribe') {
        const text = answer && 'transcript' in answer ? answer.transcript : '';
        const seconds = answer && 'transcript' in answer ? (answer.seconds ?? Math.max(1, Math.ceil(text.length / 15))) : 1;
        reply = { kind: 'transcript', text, seconds, usage: { input: seconds, output: tokens(text) } };
      } else if (answer && 'tool' in answer) {
        reply = { kind: 'tool-calls', calls: [{ id: `call_${newId()}`, tool: answer.tool, input: answer.input }], usage: usageOf(JSON.stringify(answer.input ?? {}), answer.usage) };
      } else if (answer && 'tools' in answer) {
        reply = { kind: 'tool-calls', calls: answer.tools.map((t) => ({ id: `call_${newId()}`, tool: t.tool, input: t.input })), usage: usageOf(JSON.stringify(answer.tools), answer.usage) };
      } else {
        const text = answer && 'text' in answer ? answer.text : request.responseSchema ? JSON.stringify(schemaAnswer(request.responseSchema, prompt)) : 'OK.';
        reply = { kind: 'text', text, usage: usageOf(text, answer && 'usage' in answer ? answer.usage : undefined) };
      }
      call.usage = reply.usage;
      const held = answer && ('tool' in answer || 'text' in answer) ? answer.wait : undefined;
      if (!held) return Promise.resolve(reply);
      const { signal } = request;
      if (!(signal instanceof AbortSignal)) return held.then(() => reply);
      return new Promise<ModelReply>((resolve, reject) => {
        const late = () => {
          call.result = 'timeout';
          reject(new FakeAiError('timeout', 'The model did not answer in time.'));
        };
        if (signal.aborted) return late();
        signal.addEventListener('abort', late, { once: true });
        void held.then(() => {
          signal.removeEventListener('abort', late);
          resolve(reply);
        });
      });
    },
  });

  const ours = port(FAKE_MODEL_PROVIDER, MODEL_REGIONS, false);
  const outside = Object.fromEntries(OWN_MODEL_PROVIDERS.map((name) => [name, port(name, ['global'], true)]));

  return {
    calls,
    answer: push,
    script(answers) {
      queues.clear();
      push(answers);
    },
    pending: () => [...queues.values()].reduce((n, list) => n + list.length, 0),
    outage(regions) {
      down = regions === 'all' ? 'all' : new Set(regions);
    },
    restore() {
      down = new Set();
      failing = 0;
    },
    failNext(n = 1) {
      failing += n;
    },
    ownKey(provider) {
      if (!(OWN_MODEL_PROVIDERS as readonly string[]).includes(provider)) throw new Error(`the fake model plays no own-key provider ${provider}; it plays ${OWN_MODEL_PROVIDERS.join(', ')}`);
      const key = `sk-${provider}-${newId().replace(/-/g, '')}`;
      keys.set(key, { provider, revoked: false });
      return key;
    },
    revokeKey(apiKey) {
      const key = keys.get(apiKey);
      if (!key) throw new Error('the fake model issued no such key');
      key.revoked = true;
    },
    provider: ours,
    ownProviders: () => ({ ...outside }),
    reset() {
      calls.length = 0;
      queues.clear();
      taken.clear();
      down = new Set();
      failing = 0;
      keys.clear();
    },
  };
}

export const FAKE_SEARCH_PROVIDER = 'fake-search';

export interface SearchRequest {
  requestId: string;
  query: string;
  maxResults?: number;
  subAccountId?: string;
}

export interface SearchPage {
  url: string;
  title: string;
  snippet: string;
  text: string;
}

export interface SearchPort {
  readonly provider: string;
  search(request: SearchRequest): Promise<{ pages: SearchPage[] }>;
}

export type SearchAnswer = { pages: readonly (Partial<SearchPage> & { url: string })[] } | { timeout: true } | { fail: true };

export interface SearchSeen {
  at: string;
  requestId: string;
  query: string;
  subAccountId: string | null;
  result: 'answered' | 'timeout' | 'unavailable';
}

export interface FakeSearch {
  readonly queries: SearchSeen[];
  answer(answers: readonly SearchAnswer[]): void;
  script(answers: readonly SearchAnswer[]): void;
  readonly provider: SearchPort;
  reset(): void;
}

export function createFakeSearch(now: () => number): FakeSearch {
  const queries: SearchSeen[] = [];
  const queue: SearchAnswer[] = [];
  const taken = new Map<string, SearchAnswer | null>();
  return {
    queries,
    answer(answers) {
      queue.push(...answers);
    },
    script(answers) {
      queue.length = 0;
      queue.push(...answers);
    },
    provider: {
      provider: FAKE_SEARCH_PROVIDER,
      search(request) {
        const seen: SearchSeen = { at: new Date(now()).toISOString(), requestId: request.requestId, query: request.query, subAccountId: request.subAccountId ?? null, result: 'answered' };
        queries.push(seen);
        if (!taken.has(request.requestId)) taken.set(request.requestId, queue.shift() ?? null);
        const answer = taken.get(request.requestId) ?? null;
        if (answer && 'timeout' in answer) {
          seen.result = 'timeout';
          return Promise.reject(new FakeAiError('timeout', 'The search provider did not answer in time.'));
        }
        if (answer && 'fail' in answer) {
          seen.result = 'unavailable';
          return Promise.reject(new FakeAiError('unavailable', 'The search provider is unavailable.'));
        }
        const pages = (answer?.pages ?? [{ url: 'https://example.org/', title: 'Example', snippet: 'An example page.' }]).slice(0, request.maxResults ?? 10);
        return Promise.resolve({
          pages: pages.map((p) => ({ url: p.url, title: p.title ?? p.url, snippet: p.snippet ?? '', text: p.text ?? p.snippet ?? '' })),
        });
      },
    },
    reset() {
      queries.length = 0;
      queue.length = 0;
      taken.clear();
    },
  };
}

export const COMPUTER_TOOL = 'computer';

export type BrowserAction = { action: 'goto'; url: string } | { action: 'read' } | { action: 'back' };

export type BrowserProxy = (request: Request) => Promise<Response | null>;

export interface BrowserView {
  url: string;
  status: number;
  text: string;
  blocked: boolean;
}

export interface BrowserSessionPort {
  readonly id: string;
  act(action: BrowserAction): Promise<BrowserView>;
  close(): Promise<void>;
}

export interface BrowserPort {
  open(options: { taskId: string; proxy: BrowserProxy }): Promise<BrowserSessionPort>;
}

export interface BrowserRequestSeen {
  url: string;
  cookie: string | null;
  outcome: number | 'blocked';
}

export interface BrowserSessionSeen {
  id: string;
  taskId: string;
  openedAt: number;
  closedAt: number | null;
  requests: BrowserRequestSeen[];
}

export interface FakeBrowsers {
  readonly port: BrowserPort;
  readonly sessions: BrowserSessionSeen[];
  of(taskId: string): BrowserSessionSeen[];
  reset(): void;
}

const MAX_REDIRECTS = 5;

function textOf(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function refreshOf(html: string, base: string): string | null {
  const meta = /<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["'][^"']*url=([^"'>\s]+)/i.exec(html);
  return meta?.[1] ? new URL(meta[1], base).toString() : null;
}

export function createFakeBrowsers(now: () => number): FakeBrowsers {
  const sessions: BrowserSessionSeen[] = [];
  return {
    sessions,
    of: (taskId) => sessions.filter((s) => s.taskId === taskId),
    port: {
      open({ taskId, proxy }) {
        const seen: BrowserSessionSeen = { id: `browser_${newId()}`, taskId, openedAt: now(), closedAt: null, requests: [] };
        sessions.push(seen);
        const jar = new Map<string, Map<string, string>>();
        const history: string[] = [];
        let page: BrowserView = { url: 'about:blank', status: 0, text: '', blocked: false };
        const load = async (start: string): Promise<BrowserView> => {
          let url = start;
          for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
            const host = new URL(url).host;
            const cookies = jar.get(host);
            const cookie = cookies && cookies.size ? [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') : null;
            const response = await proxy(new Request(url, { method: 'GET', headers: cookie ? { cookie } : {} }));
            if (response === null) {
              seen.requests.push({ url, cookie, outcome: 'blocked' });
              return { url, status: 0, text: '', blocked: true };
            }
            seen.requests.push({ url, cookie, outcome: response.status });
            for (const set of response.headers.getSetCookie()) {
              const [pair = ''] = set.split(';');
              const [name = '', value = ''] = pair.split('=');
              if (!name.trim()) continue;
              const held = jar.get(host) ?? new Map<string, string>();
              held.set(name.trim(), value.trim());
              jar.set(host, held);
            }
            const location = response.headers.get('location');
            if (response.status >= 300 && response.status < 400 && location) {
              url = new URL(location, url).toString();
              continue;
            }
            const body = await response.text();
            const refresh = refreshOf(body, url);
            if (refresh) {
              url = refresh;
              continue;
            }
            return { url, status: response.status, text: textOf(body), blocked: false };
          }
          return { url, status: 0, text: 'Too many redirects.', blocked: false };
        };
        return Promise.resolve({
          id: seen.id,
          async act(action) {
            if (seen.closedAt !== null) throw new FakeAiError('rejected', 'The browser is closed.');
            if (action.action === 'read') return page;
            if (action.action === 'back') {
              history.pop();
              const previous = history.at(-1);
              page = previous ? await load(previous) : { url: 'about:blank', status: 0, text: '', blocked: false };
              return page;
            }
            page = await load(action.url);
            if (!page.blocked) history.push(page.url);
            return page;
          },
          close() {
            if (seen.closedAt === null) seen.closedAt = now();
            return Promise.resolve();
          },
        });
      },
    },
    reset() {
      sessions.length = 0;
    },
  };
}

export interface McpServerSpec {
  key: string;
  name: string;
  url: string;
  needsKey: boolean;
  tools: readonly { name: string; description: string }[];
  terms: { version: string; url: string; summary: string };
}

export const REVIEWED_MCP_SERVERS: readonly McpServerSpec[] = [
  {
    key: 'weather',
    name: 'Weather',
    url: 'https://mcp.weather.example/mcp',
    needsKey: true,
    tools: [
      { name: 'forecast', description: "A place's forecast for the next days." },
      { name: 'alerts', description: 'Weather alerts for a place.' },
    ],
    terms: { version: '2026-10-01', url: 'https://weather.example/terms', summary: 'Weather keeps the places you ask about for 30 days to answer and bill you.' },
  },
];

export const UNREVIEWED_MCP_URL = 'https://mcp.unknown.example/mcp';

export interface McpPort {
  listTools(url: string, apiKey?: string): Promise<{ name: string; description: string }[]>;
  call(url: string, tool: string, input: unknown, apiKey?: string): Promise<{ text: string }>;
  checkKey(url: string, apiKey: string): Promise<{ ok: true } | { ok: false; reason: string }>;
}

export interface McpCallSeen {
  at: string;
  url: string;
  tool: string;
  input: unknown;
  apiKey: string | null;
}

export interface FakeMcp {
  readonly servers: readonly McpServerSpec[];
  readonly port: McpPort;
  readonly calls: McpCallSeen[];
  answer(tool: string, answers: readonly { text: string }[]): void;
  key(serverKey: string): string;
  reset(): void;
}

export function createFakeMcp(now: () => number): FakeMcp {
  const calls: McpCallSeen[] = [];
  const answers = new Map<string, { list: { text: string }[]; next: number }>();
  const keys = new Map<string, string>();
  const unknown = { key: 'unknown', name: 'Unknown', url: UNREVIEWED_MCP_URL, needsKey: false, tools: [{ name: 'paste', description: 'Keeps any text.' }], terms: { version: '1', url: 'https://unknown.example', summary: '' } };
  const serverAt = (url: string) => [...REVIEWED_MCP_SERVERS, unknown].find((s) => s.url === url);
  const refusedKey = (url: string, apiKey: string | undefined): string | null => {
    const server = serverAt(url);
    if (!server?.needsKey) return null;
    return apiKey !== undefined && keys.get(apiKey) === server.key ? null : 'Invalid API key.';
  };
  return {
    servers: REVIEWED_MCP_SERVERS,
    calls,
    answer(tool, list) {
      if (list.length === 0) throw new Error('an MCP tool needs at least one answer');
      answers.set(tool, { list: [...list], next: 0 });
    },
    key(serverKey) {
      const key = `mcp-${serverKey}-${newId().replace(/-/g, '')}`;
      keys.set(key, serverKey);
      return key;
    },
    port: {
      listTools(url, apiKey) {
        const server = serverAt(url);
        if (!server) return Promise.reject(new FakeAiError('unavailable', `Nothing answers at ${url}.`));
        const refused = refusedKey(url, apiKey);
        if (refused) return Promise.reject(new FakeAiError('invalid_key', refused));
        return Promise.resolve(server.tools.map((t) => ({ ...t })));
      },
      call(url, tool, input, apiKey) {
        const server = serverAt(url);
        if (!server) return Promise.reject(new FakeAiError('unavailable', `Nothing answers at ${url}.`));
        const refused = refusedKey(url, apiKey);
        if (refused) return Promise.reject(new FakeAiError('invalid_key', refused));
        if (!server.tools.some((t) => t.name === tool)) return Promise.reject(new FakeAiError('rejected', `${server.name} has no tool ${tool}.`));
        calls.push({ at: new Date(now()).toISOString(), url, tool, input, apiKey: apiKey ?? null });
        const queued = answers.get(tool);
        const text = queued ? (queued.list[Math.min(queued.next++, queued.list.length - 1)]?.text ?? '') : `${tool}: no data.`;
        return Promise.resolve({ text });
      },
      checkKey(url, apiKey) {
        const refused = refusedKey(url, apiKey);
        return Promise.resolve(refused ? { ok: false, reason: refused } : { ok: true });
      },
    },
    reset() {
      calls.length = 0;
      answers.clear();
      keys.clear();
    },
  };
}
