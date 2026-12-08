// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { regionalPubsubEndpoint, replayKeptInbound, type ReplayOutcome } from '@mados/journal';
import type { Composition } from './compose.ts';
import { inboundFromEnv } from './compose.ts';
import { errorLine } from './log.ts';

function flag(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
}

export async function inboundReplay(composition: Composition, args: readonly string[]): Promise<number> {
  const since = new Date(flag(args, 'since') ?? '');
  if (Number.isNaN(since.getTime())) throw new Error('usage: main.ts inbound-replay --since <ISO time>');
  const { env } = composition.config;
  const topic = env['MADOS_INBOUND_TOPIC'];
  if (!topic || !inboundFromEnv(env, composition.config.key('inbound-archive'))) throw new Error('MADOS_INBOUND_TOPIC names no topic: nothing was kept');
  const emulator = env['MADOS_INBOUND_ENDPOINT'];
  const token = env['GOOGLE_OAUTH_ACCESS_TOKEN'];
  if (!emulator && !token) throw new Error("GOOGLE_OAUTH_ACCESS_TOKEN: on-call's token reads the topic");
  const region = env['MADOS_RECOVERY_REGION'] ?? '';
  const result = await replayKeptInbound({
    topic,
    endpoint: emulator ?? regionalPubsubEndpoint(region),
    token: emulator ? null : () => Promise.resolve(token ?? ''),
    since,
    take: async (message): Promise<ReplayOutcome> => {
      const answer = await composition.runtime.receiveKept(message);
      if (answer.ok) return answer.operation?.replayed === true ? 'skipped' : 'replayed';
      const code = answer.error.code;
      if (code === 'unauthenticated') return 'refused';
      if (code === 'internal' || code === 'quota_exceeded' || code === 'operation_in_progress') {
        console.error(errorLine('a kept inbound event failed', answer.error, {}, { messageId: (message as { messageId?: string }).messageId }));
        return 'failed';
      }
      return 'rejected';
    },
    onProgress: (sofar) => console.error(JSON.stringify({ severity: 'INFO', message: 'inbound replay', ...sofar })),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result.failed > 0 ? 3 : 0;
}
