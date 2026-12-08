// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { liveKitMeetingRooms, type LiveRooms } from '@mados/rooms';

export function meetingRoomsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  recordings: { mediaBucket: string; read(bucket: string, object: string): Promise<Buffer | null> },
): LiveRooms | null {
  const url = env['LIVEKIT_URL'];
  if (url === undefined || url === '') return null;
  const need = (name: string): string => {
    const value = env[name];
    if (value === undefined || value === '') throw new Error(`LiveKit is set up (LIVEKIT_URL) but ${name} is missing`);
    return value;
  };
  const bucket = env['MADOS_LIVE_RECORDINGS_BUCKET'] || recordings.mediaBucket;
  const credentials = env['LIVEKIT_EGRESS_GCP_CREDENTIALS'];
  return liveKitMeetingRooms({
    url: env['LIVEKIT_API_URL'] || url,
    apiKey: need('LIVEKIT_API_KEY'),
    apiSecret: need('LIVEKIT_API_SECRET'),
    recordings: {
      bucket,
      prefix: env['MADOS_LIVE_RECORDINGS_PREFIX'] || 'live-recordings',
      ...(credentials ? { credentials } : {}),
      read: (object) => recordings.read(bucket, object),
    },
  });
}
