// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { liveKitRoomsPortFromEnv } from '@mados/ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { meetingRoomsFromEnv } from '../src/rooms.ts';

function listen(handle: (path: string, body: string) => { status: number; json: unknown }): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      const answer = handle(request.url ?? '', body);
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer.json));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })));
}

describe('rooms people meet in', () => {
  const joins: string[] = [];
  const created: string[] = [];
  let liveKit: { server: Server; url: string };
  let worker: { server: Server; url: string };
  let env: Record<string, string>;

  beforeAll(async () => {
    liveKit = await listen((path, body) => {
      const name = (JSON.parse(body || '{}') as { name?: string }).name ?? '';
      if (path.endsWith('/CreateRoom')) created.push(name);
      return { status: 200, json: { sid: `RM_${name}`, name } };
    });
    worker = await listen((path, body) => {
      if (path === '/join') joins.push((JSON.parse(body) as { room: string }).room);
      return { status: 200, json: {} };
    });
    env = {
      LIVEKIT_URL: liveKit.url,
      LIVEKIT_API_KEY: 'key',
      LIVEKIT_API_SECRET: 'secret-of-at-least-thirty-two-characters',
      LIVEKIT_PROJECT: 'project',
      VOICE_EVENT_SECRET: 'event-secret',
      LIVEKIT_SIP_DOMAIN: 'sip.example',
      VOICE_WORKER_URL: worker.url,
    };
  });

  afterAll(() => {
    liveKit.server.close();
    worker.server.close();
  });

  it('a webinar room gets no agent participant: the voice worker is never asked to join', async () => {
    const meeting = meetingRoomsFromEnv(env, { mediaBucket: 'media', read: () => Promise.resolve(null) });
    expect(meeting).not.toBeNull();
    await meeting?.createRoom('webinar-session-1', { kind: 'webinar' });
    expect(created).toContain('webinar-session-1');
    expect(joins).not.toContain('webinar-session-1');
  });

  it("a Live AI agent's call room still brings the voice worker in", async () => {
    const calls = liveKitRoomsPortFromEnv(env);
    await calls?.createRoom('call-1');
    expect(joins).toEqual(['call-1']);
  });

  it('without LiveKit there are no meeting rooms', () => {
    expect(meetingRoomsFromEnv({ VOICE_WORKER_URL: worker.url }, { mediaBucket: 'media', read: () => Promise.resolve(null) })).toBeNull();
  });
});
