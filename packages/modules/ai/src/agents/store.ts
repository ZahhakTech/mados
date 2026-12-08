// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { json, notFound, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import { readDefinition, stable, type Definition, type LiveAgent } from './definition.ts';

export const AGENT_KIND = 'live-ai-agent';

export interface AgentRow {
  sub_account_id: string;
  account_id: string;
  id: string;
  name: string;
  draft: unknown;
  channel_account_ids: string[];
  status: 'draft' | 'live' | 'unpublished';
  live_version: number | null;
  latest_version: number | null;
  needs: { kind: 'calendar' | 'workflow' | 'knowledge-base' | 'user'; name: string; detail: string }[];
  shared_item_id: string | null;
  permission_version: string;
  version: string;
  created_at: Date;
  deleted_at: Date | null;
}

export interface Agent {
  id: string;
  name: string;
  draft: Definition;
  channelAccountIds: string[];
  status: 'draft' | 'live' | 'unpublished';
  liveVersion: number | null;
  latestVersion: number | null;
  needs: AgentRow['needs'];
  sharedItemId: string | null;
  permissionVersion: number;
  version: number;
  createdAt: Date;
  deletedAt: Date | null;
}

export function agentOf(row: AgentRow, model: string): Agent {
  return {
    id: row.id,
    name: row.name,
    draft: readDefinition(row.draft, model),
    channelAccountIds: row.channel_account_ids,
    status: row.status,
    liveVersion: row.live_version,
    latestVersion: row.latest_version,
    needs: row.needs,
    sharedItemId: row.shared_item_id,
    permissionVersion: Number(row.permission_version),
    version: Number(row.version),
    createdAt: row.created_at,
    deletedAt: row.deleted_at,
  };
}

export async function loadAgent(db: ClientBase, place: Place, id: string, model: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<Agent> {
  const row = await one<AgentRow>(db, `SELECT * FROM ai_agents WHERE sub_account_id = $1 AND account_id = $2 AND id = $3${options.lock ? ' FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  if (!row) throw notFound();
  if (row.deleted_at !== null && options.trash !== true) throw notFound();
  return agentOf(row, model);
}

export async function versionOf(db: ClientBase, place: Place, agentId: string, version: number, model: string): Promise<Definition | null> {
  const row = await one<{ definition: unknown }>(db, 'SELECT definition FROM ai_agent_versions WHERE sub_account_id = $1 AND account_id = $2 AND agent_id = $3 AND version = $4', [
    place.subAccountId,
    place.accountId,
    agentId,
    version,
  ]);
  return row ? readDefinition(row.definition, model) : null;
}

function snapshot(agent: Agent): Record<string, unknown> {
  return {
    name: agent.name,
    definition: agent.draft,
    channelAccountIds: agent.channelAccountIds,
    status: agent.status,
    liveVersion: agent.liveVersion,
    latestVersion: agent.latestVersion,
    needs: agent.needs,
    sharedItemId: agent.sharedItemId,
    deletedAt: agent.deletedAt?.toISOString() ?? null,
  };
}

export async function saveAgent(context: ToolContext, db: ClientBase, place: Place, before: Agent | null, next: Omit<Agent, 'version' | 'permissionVersion' | 'createdAt'> & { createdAt?: Date }): Promise<Agent> {
  const toolsChanged = before === null || stable(before.draft.tools) !== stable(next.draft.tools) || before.liveVersion !== next.liveVersion || stable(before.channelAccountIds) !== stable(next.channelAccountIds);
  const version = (before?.version ?? 0) + 1;
  const permissionVersion = (before?.permissionVersion ?? 0) + (toolsChanged ? 1 : 0) || 1;
  const row = await one<AgentRow>(
    db,
    `INSERT INTO ai_agents (sub_account_id, account_id, id, name, draft, channel_account_ids, status, live_version, latest_version, needs, shared_item_id, permission_version, version, created_at, deleted_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::uuid[], $7, $8, $9, $10::jsonb, $11, $12, $13, coalesce($14::timestamptz, now()), $15)
     ON CONFLICT (sub_account_id, account_id, id) DO UPDATE SET name = EXCLUDED.name, draft = EXCLUDED.draft, channel_account_ids = EXCLUDED.channel_account_ids,
       status = EXCLUDED.status, live_version = EXCLUDED.live_version, latest_version = EXCLUDED.latest_version, needs = EXCLUDED.needs,
       shared_item_id = EXCLUDED.shared_item_id, permission_version = EXCLUDED.permission_version, version = EXCLUDED.version, deleted_at = EXCLUDED.deleted_at
     RETURNING *`,
    [
      place.subAccountId,
      place.accountId,
      next.id,
      next.name,
      JSON.stringify(next.draft),
      next.channelAccountIds,
      next.status,
      next.liveVersion,
      next.latestVersion,
      JSON.stringify(next.needs),
      next.sharedItemId,
      permissionVersion,
      version,
      next.createdAt ?? null,
      next.deletedAt,
    ],
  );
  if (!row) throw new Error('an agent came back empty');
  const saved = agentOf(row, next.draft.model);
  context.activity.change({
    recordKind: AGENT_KIND,
    recordId: saved.id,
    before: before === null ? null : json(snapshot(before)),
    after: json(snapshot(saved)),
    versionBefore: before?.version ?? null,
    versionAfter: saved.version,
  });
  return saved;
}

export async function agentOut(db: ClientBase, place: Place, agent: Agent): Promise<z.input<typeof LiveAgent>> {
  const latest = agent.latestVersion === null ? null : await versionOf(db, place, agent.id, agent.latestVersion, agent.draft.model);
  return {
    id: agent.id,
    name: agent.name,
    status: agent.status,
    liveVersion: agent.liveVersion,
    latestVersion: agent.latestVersion,
    draftChanged: latest === null || stable(latest) !== stable(agent.draft),
    ...agent.draft,
    channelAccountIds: agent.channelAccountIds,
    needs: agent.needs,
    sharedItemId: agent.sharedItemId,
    createdAt: agent.createdAt.toISOString(),
    deletedAt: agent.deletedAt?.toISOString() ?? null,
  };
}

export async function answering(db: ClientBase, place: Place, channelAccountIds: readonly string[], except: string | null): Promise<{ id: string; name: string; channel_account_ids: string[] }[]> {
  if (channelAccountIds.length === 0) return [];
  return rows(
    db,
    `SELECT id, name, channel_account_ids FROM ai_agents WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
       AND channel_account_ids && $3::uuid[] AND ($4::uuid IS NULL OR id <> $4) ORDER BY created_at`,
    [place.subAccountId, place.accountId, channelAccountIds, except],
  );
}

export function agentUndoTarget(): RecordUndoTarget {
  return {
    async lockVersion(db, place, id) {
      const row = await one<{ version: string }>(db, 'SELECT version::text FROM ai_agents WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
      return row ? Number(row.version) : null;
    },
    async restore(db, place, id, state) {
      const s = (state ?? null) as Record<string, unknown> | null;
      if (s === null) {
        const row = await one<{ version: string }>(
          db,
          'UPDATE ai_agents SET deleted_at = coalesce(deleted_at, now()), channel_account_ids = $4, live_version = NULL, version = version + 1, permission_version = permission_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text',
          [place.subAccountId, place.accountId, id, []],
        );
        return { version: Number(row?.version ?? 1) };
      }
      const row = await one<{ version: string }>(
        db,
        `UPDATE ai_agents SET name = $4, draft = $5::jsonb, channel_account_ids = $6::uuid[], status = $7, live_version = $8, latest_version = $9, needs = $10::jsonb,
                shared_item_id = $11, deleted_at = $12, version = version + 1, permission_version = permission_version + 1
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text`,
        [
          place.subAccountId,
          place.accountId,
          id,
          s['name'],
          JSON.stringify(s['definition'] ?? {}),
          (s['channelAccountIds']) ?? [],
          s['status'] ?? 'draft',
          s['liveVersion'] ?? null,
          s['latestVersion'] ?? null,
          JSON.stringify(s['needs'] ?? []),
          s['sharedItemId'] ?? null,
          s['deletedAt'] ?? null,
        ],
      );
      return { version: Number(row?.version ?? 1) };
    },
  };
}
