// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { LEAN, connect, rpc } from './attack-mcp-code-mode.ts';
import { ok, rest } from './attack-account.ts';

it('describes appointments, booking pages, AI agents and Client plans through the existing REST and MCP names', async () => {
  const h = await boot();
  try {
    const owner = 'Owner of Harbor';
    type Doc = { summary: string; description: string };
    type OpenApi = { openapi: { paths: Record<string, { get?: Doc; post?: Doc }> } };
    const docs = async (sub: string | null) => ok<OpenApi>(await rest(h, owner, sub).call('api.docs.get', {}), 'read the signed-in REST documentation').openapi.paths;
    const scoped = await docs('Acme');
    const appointment = scoped['/v1/calendars/bookings/reschedule']?.post;
    expect(appointment).toMatchObject({ summary: 'Move an appointment' });
    expect(appointment?.description).toMatch(/appointment/i);
    expect(scoped['/v1/calendars/pages/update']?.post?.description).toMatch(/booking page/i);
    expect(scoped['/v1/live-ai-agents/get']?.get?.summary).toBe('Read an AI agent');
    const account = await docs(null);
    expect(account['/v1/rebilling/get']?.get?.summary).toBe("Read a Sub-account's price list");
    expect(account['/v1/client-plans/list']?.get?.summary).toMatch(/Client plans/);
    const assistant = await connect(h, owner, { subAccountIds: [h.world.subAccount('Acme').id], tools: ['calendars.bookings.reschedule'], access: 'full' });
    const offered = await rpc(h, assistant, 'tools/list', {}, LEAN);
    expect(offered.status).toBe(200);
    const tools = (offered.body['result'] as { tools: { name: string; title: string; description: string }[] }).tools;
    const action = tools.find(tool => tool.name === 'calendars_bookings_reschedule');
    expect(action).toMatchObject({ title: appointment?.summary });
    expect(action?.description).toMatch(/appointment/i);
  } finally { await h.close(); }
}, 120_000);
