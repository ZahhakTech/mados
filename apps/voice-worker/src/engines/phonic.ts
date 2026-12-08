// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { llm } from '@livekit/agents';
import * as phonicPlugin from '@livekit/agents-plugin-phonic';
import type { CallSetup } from '../call.ts';

const VOICES = new Set(['sabrina', 'grant', 'landon', 'shelby', 'mason', 'virginia', 'eleanor', 'gabrielle', 'paula', 'nolan', 'tomoya', 'eloise', 'henri', 'kourtney', 'mei', 'stella', 'amelia', 'william', 'joon', 'hana', 'mia', 'derek', 'alice', 'phillip', 'jackson', 'gina', 'michelle']);

export const PHONIC_SAMPLE_RATE = 8_000;

export function phonic(setup: CallSetup, env: NodeJS.ProcessEnv): { model: llm.RealtimeModel; sampleRate: number } {
  const apiKey = env['PHONIC_API_KEY'];
  if (apiKey === undefined || apiKey === '') throw new Error('the voice worker needs PHONIC_API_KEY for the phonic engine');
  const asked = setup.voice.toLowerCase();
  const model = new phonicPlugin.realtime.RealtimeModel({
    apiKey,
    ...(env['PHONIC_MODEL'] ? { model: env['PHONIC_MODEL'] } : {}),
    voice: VOICES.has(asked) ? asked : (env['PHONIC_VOICE'] ?? 'sabrina'),
    defaultLanguage: setup.language.split('-')[0] ?? 'en',
    generateWelcomeMessage: false,
    enableAssistantBackchannel: true,
    generateNoInputPokeText: true,
    noInputPokeSec: 8,
    configsForTools: setup.tools.map((t) => ({ name: t.name, require_speech_before_tool_call: true })),
    extraConfig: {
      turn_taking: env['PHONIC_TURN_TAKING'] ?? 'standard',
      detect_voicemail_tone: setup.direction === 'outbound',
    },
  });
  return { model, sampleRate: PHONIC_SAMPLE_RATE };
}
