// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { liveKitMeetingRooms } from '@mados/rooms';
import { describe, expect, it } from 'vitest';

const rooms = liveKitMeetingRooms({ url: 'https://rooms.baysidedental.example', apiKey: 'APIharnessKey', apiSecret: 'harness-secret-that-is-long-enough-for-hs256' });

function grantOf(jwt: string): Record<string, unknown> {
  const payload = jwt.split('.')[1];
  if (payload === undefined) throw new Error(`not a JWT: ${jwt.slice(0, 40)}`);
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: string; video?: Record<string, unknown> };
  return { identity: claims.sub, ...(claims.video ?? {}) };
}

const ROOM = 'webinar-0195f3a0-0000-7000-8000-000000000001-0195f3a0-0000-7000-8000-000000000002-1795464000000';

describe("a meeting room's token, as LiveKit reads it", () => {
  it("a watcher's token joins and subscribes and sends chat data, and publishes no audio, video or screen", async () => {
    const grant = grantOf(await rooms.token(ROOM, 'registrant:0195f3a0-0000-7000-8000-000000000003', 'watch'));
    expect(grant).toMatchObject({ identity: 'registrant:0195f3a0-0000-7000-8000-000000000003', room: ROOM, roomJoin: true, canSubscribe: true, canPublish: false, canPublishData: true });
    expect((grant['canPublishSources'] as unknown[] | undefined) ?? [], 'no source it may publish').toEqual([]);
  });

  it("the host's token, asked 'full' or with no access, publishes", async () => {
    for (const access of ['full', undefined] as const) {
      const grant = grantOf(await rooms.token(ROOM, 'host:0195f3a0-0000-7000-8000-000000000004', access));
      expect(grant, `asked ${access ?? 'with no access'}`).toMatchObject({ identity: 'host:0195f3a0-0000-7000-8000-000000000004', room: ROOM, roomJoin: true, canSubscribe: true, canPublish: true });
    }
  });
});
