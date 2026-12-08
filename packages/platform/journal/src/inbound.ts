// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { TokenSource } from './store.ts';

export interface KeptEvent {
  v: 1;
  tool: string;
  input: unknown;
  verified: { connectionId: string; accountId: string; subAccountId: string | null; eventId: string };
  surface: 'web' | 'rest' | 'mcp' | 'cli' | 'workflow' | 'in-app-assistant';
  at: string;
}

export interface PubsubMessage {
  data?: string;
  attributes?: Record<string, string>;
  messageId?: string;
  publishTime?: string;
}

export interface PubsubOptions {
  topic: string;
  endpoint: string;
  token: TokenSource | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const SURFACES = new Set(['web', 'rest', 'mcp', 'cli', 'workflow', 'in-app-assistant']);

const MAX_DATA_BYTES = 9 * 1024 * 1024;

export function regionalPubsubEndpoint(region: string): string {
  if (!/^[a-z]+-[a-z]+\d+$/.test(region)) throw new Error(`${region} is not a Google Cloud region`);
  return `https://${region}-pubsub.googleapis.com`;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function sealOf(key: Buffer, data: string): string {
  return createHmac('sha256', key).update(data, 'utf8').digest('base64url');
}

function call(options: PubsubOptions) {
  const send = options.fetch ?? fetch;
  const base = options.endpoint.replace(/\/+$/, '');
  return async (method: string, path: string, body?: unknown, timeoutMs = options.timeoutMs ?? 5_000): Promise<Response> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (options.token) headers['authorization'] = `Bearer ${await options.token()}`;
    return send(`${base}/v1/${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeoutMs) });
  };
}

async function failed(answer: Response, what: string): Promise<Error> {
  return new Error(`Pub/Sub answered ${answer.status} ${what}: ${(await answer.text().catch(() => '')).slice(0, 300)}`);
}

export function inboundArchive(options: PubsubOptions & { key: Buffer }): { keep(event: KeptEvent): Promise<void>; open(message: unknown): KeptEvent | null } {
  if (options.key.length < 32) throw new Error('the inbound archive is sealed with a key of at least 32 bytes');
  const pubsub = call(options);
  return {
    async keep(event) {
      const data = gzipSync(Buffer.from(JSON.stringify(event), 'utf8')).toString('base64');
      if (data.length > MAX_DATA_BYTES) throw new Error(`an event for ${event.tool} is too large to keep (${data.length} bytes gzipped)`);
      const attributes = { v: '1', tool: event.tool, seal: sealOf(options.key, data) };
      const answer = await pubsub('POST', `${options.topic}:publish`, { messages: [{ data, attributes }] });
      if (!answer.ok) throw await failed(answer, `keeping an event for ${event.tool}`);
    },
    open(message) {
      if (message === null || typeof message !== 'object') return null;
      const { data, attributes } = message as PubsubMessage;
      if (typeof data !== 'string' || data === '' || typeof attributes?.['seal'] !== 'string') return null;
      const given = Buffer.from(attributes['seal'], 'utf8');
      const expected = Buffer.from(sealOf(options.key, data), 'utf8');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
      let event: unknown;
      try {
        event = JSON.parse(gunzipSync(Buffer.from(data, 'base64')).toString('utf8'));
      } catch {
        return null;
      }
      if (!isObject(event) || event['v'] !== 1 || typeof event['tool'] !== 'string' || typeof event['at'] !== 'string' || !SURFACES.has(String(event['surface']))) return null;
      const v = event['verified'];
      if (!isObject(v) || typeof v['connectionId'] !== 'string' || typeof v['accountId'] !== 'string' || typeof v['eventId'] !== 'string') return null;
      if (v['subAccountId'] !== null && typeof v['subAccountId'] !== 'string') return null;
      return event as unknown as KeptEvent;
    },
  };
}

export interface InboundReplayResult {
  replayed: number;
  skipped: number;
  refused: number;
  rejected: number;
  failed: number;
  newest: string | null;
}

export type ReplayOutcome = 'replayed' | 'skipped' | 'refused' | 'rejected' | 'failed';

export async function replayKeptInbound(
  options: PubsubOptions & {
    since: Date;
    take: (message: PubsubMessage) => Promise<ReplayOutcome>;
    subscription?: string;
    idlePulls?: number;
    onProgress?: (result: InboundReplayResult) => void;
  },
): Promise<InboundReplayResult> {
  const pubsub = call(options);
  const project = /^projects\/([^/]+)\/topics\/[^/]+$/.exec(options.topic)?.[1];
  if (project === undefined) throw new Error(`${options.topic} is not a topic's full name (projects/<project>/topics/<topic>)`);
  const subscription = `projects/${project}/subscriptions/${options.subscription ?? `inbound-replay-${randomUUID().slice(0, 13)}`}`;
  const made = await pubsub('PUT', subscription, { topic: options.topic, ackDeadlineSeconds: 300, expirationPolicy: { ttl: '86400s' } });
  if (!made.ok && made.status !== 409) throw await failed(made, `making ${subscription}`);
  const result: InboundReplayResult = { replayed: 0, skipped: 0, refused: 0, rejected: 0, failed: 0, newest: null };
  try {
    const sought = await pubsub('POST', `${subscription}:seek`, { time: options.since.toISOString() });
    if (!sought.ok) throw await failed(sought, `seeking ${subscription} to ${options.since.toISOString()}`);
    const tries = new Map<string, number>();
    let idle = 0;
    while (idle < (options.idlePulls ?? 3)) {
      const pulled = await pubsub('POST', `${subscription}:pull`, { maxMessages: 100 }, 60_000);
      if (!pulled.ok) throw await failed(pulled, `pulling ${subscription}`);
      const received = ((await pulled.json()) as { receivedMessages?: { ackId: string; message: PubsubMessage }[] }).receivedMessages ?? [];
      if (received.length === 0) {
        idle += 1;
        continue;
      }
      idle = 0;
      const done: string[] = [];
      for (const { ackId, message } of received) {
        const id = message.messageId ?? ackId;
        let outcome: ReplayOutcome;
        try {
          outcome = await options.take(message);
        } catch {
          outcome = 'failed';
        }
        if (outcome === 'failed') {
          const n = (tries.get(id) ?? 0) + 1;
          tries.set(id, n);
          if (n < 3) continue;
        }
        result[outcome] += 1;
        if (message.publishTime !== undefined && (result.newest === null || message.publishTime > result.newest)) result.newest = message.publishTime;
        done.push(ackId);
      }
      if (done.length > 0) {
        const acked = await pubsub('POST', `${subscription}:acknowledge`, { ackIds: done });
        if (!acked.ok) throw await failed(acked, `acknowledging on ${subscription}`);
      }
      const again = received.filter(({ ackId }) => !done.includes(ackId)).map(({ ackId }) => ackId);
      if (again.length > 0) await pubsub('POST', `${subscription}:modifyAckDeadline`, { ackIds: again, ackDeadlineSeconds: 0 }).catch(() => undefined);
      options.onProgress?.(result);
    }
  } finally {
    await pubsub('DELETE', subscription).catch(() => undefined);
  }
  return result;
}
