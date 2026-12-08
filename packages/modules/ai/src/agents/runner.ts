// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import { TURN_TOOL, agentTenant } from './runtime.ts';

export interface AgentRunner {
  drain(): Promise<void>;
  stop(): Promise<void>;
}

interface Claimed {
  sub_account_id: string;
  account_id: string;
  id: string;
  conversation_id: string | null;
  contact_id: string | null;
  agent_id: string | null;
}

const RETRIES = 5;

export function createAgentRunner(options: { migrator: Pool; runtime: () => Runtime; pollMs?: number; onError?: (error: unknown) => void }): AgentRunner {
  const { migrator } = options;
  let stopped = false;
  let running: Promise<void> | null = null;

  async function claim(): Promise<Claimed | null> {
    const { rows } = await migrator.query<Claimed>(
      `WITH next AS (
         SELECT sub_account_id, account_id, id FROM ai_agent_work
          WHERE done_at IS NULL AND attempts < $1 AND (taken_at IS NULL OR taken_at < now() - interval '2 minutes')
          ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
       UPDATE ai_agent_work w SET taken_at = now(), attempts = w.attempts + 1 FROM next
        WHERE w.sub_account_id = next.sub_account_id AND w.account_id = next.account_id AND w.id = next.id
       RETURNING w.sub_account_id, w.account_id, w.id, w.conversation_id, w.contact_id, w.agent_id`,
      [RETRIES],
    );
    return rows[0] ?? null;
  }

  async function finish(work: Claimed, error: string | null): Promise<void> {
    await migrator.query('UPDATE ai_agent_work SET done_at = now(), error = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [work.sub_account_id, work.account_id, work.id, error]);
  }

  async function runOne(work: Claimed): Promise<void> {
    if (work.contact_id === null || (work.conversation_id === null && work.agent_id === null)) return finish(work, 'Nothing to answer.');
    const { rows } =
      work.conversation_id === null
        ? await migrator.query<{ agent_id: string; permission_version: string }>(
            'SELECT a.id AS agent_id, a.permission_version::text FROM ai_agents a WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.id = $3 AND a.deleted_at IS NULL',
            [work.sub_account_id, work.account_id, work.agent_id],
          )
        : await migrator.query<{ agent_id: string; permission_version: string }>(
            `SELECT t.agent_id, a.permission_version::text FROM ai_agent_threads t
               JOIN ai_agents a ON a.sub_account_id = t.sub_account_id AND a.account_id = t.account_id AND a.id = t.agent_id
              WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.conversation_id = $3 AND a.deleted_at IS NULL`,
            [work.sub_account_id, work.account_id, work.conversation_id],
          );
    const agent = rows[0];
    if (!agent) return finish(work, 'No agent answers this conversation.');
    const result = await options.runtime().run(
      TURN_TOOL,
      { workId: work.id },
      { tenant: agentTenant(work.account_id, work.sub_account_id, agent.agent_id, Number(agent.permission_version), work.contact_id), surface: 'workflow', operationId: `agent-turn.${work.id}` },
    );
    if (result.ok) return finish(work, null);
    if (result.error.code === 'internal' || result.error.code === 'operation_in_progress') {
      options.onError?.(new Error(`a Live AI agent turn failed: ${result.error.message}`));
      return;
    }
    return finish(work, result.error.message);
  }

  async function drainOnce(): Promise<void> {
    for (;;) {
      if (stopped) return;
      const work = await claim();
      if (work === null) return;
      try {
        await runOne(work);
      } catch (error) {
        options.onError?.(error);
      }
    }
  }

  function drain(): Promise<void> {
    running ??= drainOnce().finally(() => {
      running = null;
    });
    return running;
  }

  const timer = setInterval(() => {
    if (!stopped) drain().catch((error: unknown) => options.onError?.(error));
  }, options.pollMs ?? 100);
  timer.unref?.();

  return {
    drain,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running?.catch(() => undefined);
    },
  };
}
