// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { AgentDispatchClient, RoomServiceClient } from 'livekit-server-sdk';

const names = new Set(process.argv.slice(2));
const url = (process.env['LIVEKIT_URL'] ?? '').replace(/^wss:/, 'https:');
const key = process.env['LIVEKIT_API_KEY'] ?? '';
const secret = process.env['LIVEKIT_API_SECRET'] ?? '';
if (names.size === 0 || !url || !key || !secret) throw new Error('usage: LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET set; node dispatched.ts <agent name>...');

const rooms = await new RoomServiceClient(url, key, secret).listRooms();
const dispatches = new AgentDispatchClient(url, key, secret);
let held = 0;
for (const room of rooms) {
  const mine = (await dispatches.listDispatch(room.name)).some((d) => names.has(d.agentName));
  if (mine) held += 1;
}
console.log(held);
