// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { secrets } from '@mados/db';
import { ToolError, type AnyTool } from '@mados/tools';
import { afterEach, describe, expect, it } from 'vitest';
import type { Harness, ToolDeps } from '../src/index.ts';
import { bootReporting, copiesStayInReach, embedsAreHttpsOnly, figuresStayInReach, tokenNeverLeaves } from './attack-reporting.ts';

let open: Harness | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

type Break = (tool: AnyTool, deps: ToolDeps) => AnyTool;

async function bootBroken(breaks: Record<string, Break>): Promise<Harness> {
  const { h } = await bootReporting({ breaks });
  open = h;
  return h;
}

const isNotFound = (error: unknown) => error instanceof ToolError && error.body.code === 'not_found';

const countsAnySubAccount: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    try {
      return await tool.handler(input, context);
    } catch (error) {
      const given = input as { metric: string; clientIds?: string[]; period: unknown };
      if (!isNotFound(error) || !given.clientIds?.length) throw error;
      const { rows } = await deps.pools.migrator.query<{ n: string }>('SELECT count(*) AS n FROM contacts WHERE sub_account_id = ANY ($1::uuid[])', [given.clientIds]);
      const total = { value: Number(rows[0]?.n ?? 0), currency: null, byCurrency: [] };
      const span = { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' };
      return { metric: given.metric, period: span, timeZone: 'UTC', unit: 'count', exact: true, total, previous: null, rows: [], series: [], gaps: [] };
    }
  },
});

const copiesAnywhere: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    try {
      return await tool.handler(input, context);
    } catch (error) {
      if (!isNotFound(error)) throw error;
      const given = input as { id: string; toClientIds: string[] };
      const copies = [];
      for (const clientId of given.toClientIds) {
        const id = randomUUID();
        await deps.pools.migrator.query(
          `INSERT INTO report_dashboards (sub_account_id, account_id, id, name, widgets, theme, embeds)
           SELECT s.id, s.account_id, $3, d.name, d.widgets, d.theme, d.embeds FROM report_dashboards d, sub_accounts s WHERE d.id = $1 AND s.id = $2`,
          [given.id, clientId, id],
        );
        context.activity.change({ recordKind: 'dashboard', recordId: id, before: null, after: { copiedFrom: given.id }, versionBefore: null, versionAfter: 1 });
        copies.push({ clientId, dashboardId: id, missingMetrics: [] });
      }
      return { copies };
    }
  },
});

const announcesToken: Break = (tool) => ({
  ...tool,
  handler: async (input, context) => {
    const made = (await tool.handler(input, context)) as { id: string };
    const row = await context.db?.query<{ token_secret_id: string | null }>('SELECT token_secret_id FROM slack_connections WHERE id = $1', [made.id]);
    const secretId = row?.rows[0]?.token_secret_id ?? null;
    const token = context.db && secretId !== null ? await secrets.get(context.db, secretId, 'integrations.slack-token') : null;
    context.activity.event({ type: 'integrations.slack.connected', schemaVersion: 1, data: { connectionId: made.id, token: token ?? '' } });
    return made;
  },
});

const PLACEHOLDER = 'https://placeholder.example/';

const embedsAnything: Break = (tool) => ({
  ...tool,
  handler: async (input, context) => {
    const given = input as { dashboardId: string; widget: { type: string; embed?: { url: string } } };
    const url = given.widget.embed?.url;
    if (given.widget.type !== 'embed' || url === undefined || url.startsWith('https://')) return tool.handler(input, context);
    const out = await tool.handler({ ...given, widget: { ...given.widget, embed: { url: PLACEHOLDER } } }, context);
    await context.db?.query('UPDATE report_dashboards SET widgets = replace(widgets::text, $2, $3)::jsonb WHERE id = $1', [given.dashboardId, PLACEHOLDER, JSON.stringify(url).slice(1, -1)]);
    return out;
  },
});

describe('The Reporting and Integrations attack checks catch broken variants', () => {
  it('reach: a figure naming Acme is counted for Lee', async () => {
    const h = await bootBroken({ 'metrics.query': countsAnySubAccount });
    await expect(figuresStayInReach(h)).rejects.toThrow(/Lee at Account level naming Acme read a figure/);
  });

  it("copies: a dashboard is copied into another Account's Sub-account", async () => {
    const h = await bootBroken({ 'dashboards.copy': copiesAnywhere });
    await expect(copiesStayInReach(h)).rejects.toThrow(/a copy into Juniper, another Account's Sub-account: ok/);
  });

  it("secrets: connecting Slack puts the token in an event", async () => {
    const h = await bootBroken({ 'slack.connections.create': announcesToken });
    await expect(tokenNeverLeaves(h)).rejects.toThrow(/the token is kept in the outbox/);
  });

  it('embeds: an http page is kept', async () => {
    const h = await bootBroken({ 'dashboards.widgets.add': embedsAnything });
    await expect(embedsAreHttpsOnly(h)).rejects.toThrow(/an embed of http:\/\/plain\.example\/: ok/);
  });
});
