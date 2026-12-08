// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { inference, type voice } from '@livekit/agents';
import type { CallSetup } from '../call.ts';

export function gptLive(setup: CallSetup, env: NodeJS.ProcessEnv): { session: voice.AgentSessionOptions; sampleRate: number | null } {
  const model = new inference.DuplexModel({
    model: 'openai/gpt-live-1',
    voice: env['GPT_LIVE_VOICE'] ?? 'marin',
    modelOptions: {
      delegation: 'responses',
      responsesOptions: {
        model: env['GPT_LIVE_BACKEND'] ?? 'gpt-6-luna',
        reasoning: { effort: (env['GPT_LIVE_EFFORT'] ?? 'low') as never },
        instructions: setup.instructions,
      },
    },
  });
  return { session: { llm: model }, sampleRate: null };
}
