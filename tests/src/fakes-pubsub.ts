// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface FakePubsubMessage {
  messageId: string;
  data: string;
  attributes: Record<string, string>;
  publishTime: string;
  topic: string;
}

export interface FakePubsub {
  readonly url: string;
  readonly messages: readonly FakePubsubMessage[];
  readonly refused: number;
  readonly waiting: number;
  down(off: boolean): void;
  hold(): void;
  release(): void;
  close(): Promise<void>;
}

const running = new Map<string, FakePubsub>();

export function fakePubsubAt(url: string): FakePubsub {
  const found = running.get(url);
  if (!found) throw new Error(`no fake Pub/Sub runs at ${url} in this process`);
  return found;
}

interface Subscription {
  topic: string;
  acked: Set<string>;
  out: Map<string, string>;
  from: string;
}

async function bodyOf(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (text === '') return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function answer(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

export async function startFakePubsub(): Promise<FakePubsub> {
  const messages: FakePubsubMessage[] = [];
  const subscriptions = new Map<string, Subscription>();
  let off = false;
  let refused = 0;
  let held = false;
  const waiters: (() => void)[] = [];
  let ids = 0;
  let acks = 0;

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://pubsub.local').pathname).replace(/^\/v1\//, '');
    const method = request.method ?? 'GET';
    const body = await bodyOf(request);
    const topicCall = /^(projects\/[^/]+\/topics\/[^/:]+):publish$/.exec(path);
    if (topicCall && method === 'POST') {
      if (held) await new Promise<void>((resolve) => waiters.push(resolve));
      if (off) {
        refused += 1;
        return answer(response, 503, { error: { code: 503, message: 'The service is currently unavailable.', status: 'UNAVAILABLE' } });
      }
      const given = Array.isArray(body['messages']) ? (body['messages'] as { data?: string; attributes?: Record<string, string> }[]) : [];
      const messageIds = given.map((m) => {
        const messageId = String(++ids);
        messages.push({ messageId, data: m.data ?? '', attributes: { ...(m.attributes ?? {}) }, publishTime: new Date().toISOString(), topic: topicCall[1] ?? '' });
        return messageId;
      });
      return answer(response, 200, { messageIds });
    }
    const sub = /^(projects\/[^/]+\/subscriptions\/[^/:]+)(?::(seek|pull|acknowledge|modifyAckDeadline))?$/.exec(path);
    if (sub) {
      const name = sub[1] ?? '';
      const verb = sub[2];
      if (verb === undefined && method === 'PUT') {
        if (subscriptions.has(name)) return answer(response, 409, { error: { code: 409, message: 'Resource already exists in the project', status: 'ALREADY_EXISTS' } });
        subscriptions.set(name, { topic: typeof body['topic'] === 'string' ? body['topic'] : '', acked: new Set(), out: new Map(), from: new Date().toISOString() });
        return answer(response, 200, { name, topic: body['topic'] });
      }
      const found = subscriptions.get(name);
      if (!found) return answer(response, 404, { error: { code: 404, message: 'Resource not found', status: 'NOT_FOUND' } });
      if (verb === undefined && method === 'DELETE') {
        subscriptions.delete(name);
        return answer(response, 200, {});
      }
      if (verb === 'seek') {
        found.from = new Date(typeof body['time'] === 'string' ? body['time'] : '').toISOString();
        found.acked.clear();
        found.out.clear();
        return answer(response, 200, {});
      }
      if (verb === 'pull') {
        const max = Number(body['maxMessages'] ?? 100);
        const outIds = new Set(found.out.values());
        const ready = messages.filter((m) => m.topic === found.topic && m.publishTime >= found.from && !found.acked.has(m.messageId) && !outIds.has(m.messageId)).slice(0, max);
        const receivedMessages = ready.map((m) => {
          const ackId = `ack-${++acks}`;
          found.out.set(ackId, m.messageId);
          return { ackId, message: { data: m.data, attributes: m.attributes, messageId: m.messageId, publishTime: m.publishTime } };
        });
        return answer(response, 200, receivedMessages.length ? { receivedMessages } : {});
      }
      const ackIds = Array.isArray(body['ackIds']) ? (body['ackIds'] as string[]) : [];
      if (verb === 'acknowledge') {
        for (const ackId of ackIds) {
          const id = found.out.get(ackId);
          if (id !== undefined) found.acked.add(id);
          found.out.delete(ackId);
        }
        return answer(response, 200, {});
      }
      if (verb === 'modifyAckDeadline') {
        if (Number(body['ackDeadlineSeconds'] ?? 0) === 0) for (const ackId of ackIds) found.out.delete(ackId);
        return answer(response, 200, {});
      }
    }
    return answer(response, 404, { error: { code: 404, message: `the fake Pub/Sub answers no ${method} ${path}`, status: 'NOT_FOUND' } });
  };

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => answer(response, 500, { error: { code: 500, message: error instanceof Error ? error.message : String(error) } }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`;
  const fake: FakePubsub = {
    url,
    get messages() {
      return messages;
    },
    get refused() {
      return refused;
    },
    get waiting() {
      return waiters.length;
    },
    down(value) {
      off = value;
    },
    hold() {
      held = true;
    },
    release() {
      held = false;
      for (const go of waiters.splice(0)) go();
    },
    async close() {
      fake.release();
      running.delete(url);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  running.set(url, fake);
  return fake;
}
