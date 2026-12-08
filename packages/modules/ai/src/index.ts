// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { registerKindHooks, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool, Runtime } from '@mados/tools';
import { actionTools } from './agents/actions.ts';
import { logTools } from './agents/log.ts';
import { runtimeTools } from './agents/runtime.ts';
import { agentTools } from './agents/tools.ts';
import { knowledgeTools } from './knowledge/tools.ts';
import { Gateway, type AiSwitchesPort, type ModelChoice, type Pricing } from './gateway.ts';
import { itemUndoTargets, lineKind } from './items.ts';
import { assistantTools } from './tools/assistant.ts';
import { connectorTools, type McpPort, type McpServerSpec } from './tools/connectors.ts';
import { dispatchTools } from './tools/dispatch.ts';
import { memoryTools } from './tools/memory.ts';
import { projectTools } from './tools/projects.ts';
import { skillTools } from './tools/skills.ts';
import type { GroundedSearchPort } from './grounded-search.ts';
import type { BrowserPort, ModelPort, NetworkPort, SearchPort } from './ports.ts';
import type { Pool } from 'pg';
import { draftTools } from './tools/draft.ts';
import { generateTools } from './tools/generate.ts';
import { agentRunTools } from './agents/run.ts';
import { gatewayTools } from './tools/gateway.ts';
import { limitTools } from './tools/limits.ts';
import { mediaTools } from './tools/media.ts';
import { computerTools } from './tools/computer.ts';
import { routineTools } from './tools/routines.ts';
import { searchTools } from './tools/search.ts';
import { settingsTools } from './tools/settings.ts';
import { usageTools } from './tools/usage.ts';
import type { RoomsPort, SipLogin } from './voice/ports.ts';
import { voiceTestCall, voiceTools } from './voice/tools.ts';

export { Gateway, OWN_KEY_PURPOSE, ownKeyAttentionKey, type AiSwitchesPort, type AiUsage, type GatewayAnswer, type GatewayOptions, type GatewayRequest, type ModelChoice, type Pricing, type UsageFeature } from './gateway.ts';
export { MODEL_KINDS, ModelError, failureOf, type ModelFailure, type ModelFile, type ModelKind, type ModelMessage, type ModelPort, type ModelReply, type ModelRequest, type ModelToolSpec, type SearchPage, type SearchPort, type SearchRequest, type TokenUsage, COMPUTER_TOOL, type BrowserAction, type BrowserPort, type BrowserProxy, type BrowserSessionPort, type BrowserView, type NetworkPort } from './ports.ts';
export { SEARCH_TOOL } from './tools/search.ts';
export { GENERATE_TOOL } from './tools/generate.ts';
export { RUN_TOOL } from './agents/run.ts';
export { GATEWAY_TOOL } from './tools/gateway.ts';
export { AGENT_OWN_TOOLS, createLiveAgentSource } from './agents/principal.ts';
export { createAgentRunner, type AgentRunner } from './agents/runner.ts';
export { LIVE_AGENT_TOOLS } from './agents/definition.ts';
export { CONNECTOR_CALL, connectedSpecs, connectionsOf, type McpPort, type McpServerSpec } from './tools/connectors.ts';
export { assistantTenant, runAs } from './assistant/agent.ts';
export { cardReason, draftCard } from './assistant/cards.ts';
export { memoryOf, skillsFor } from './tools/assistant.ts';
export { vertexGroundedSearch, type GroundedAnswer } from './grounded-search.ts';
export { MODEL_SEAM, forModels, ownKeyModelPort, relayModelPort, vertexModelPort } from './adapters.ts';
export { DRAFT_TEXT_LIMIT } from './tools/draft.ts';
export { AI_MEDIA_LIMIT_BYTES } from './tools/media.ts';
export { OWN_KEY_WORDING } from './tools/settings.ts';
export { RoomsUnavailable, roomName, roomSipLogin, roomsConnectionRef, type RoomsPort, type SipLogin } from './voice/ports.ts';
export { SAY_TOPIC, liveKitRoomsPort, liveKitRoomsPortFromEnv, type LiveKitOptions } from './voice/livekit.ts';
export { liveKitSipCarrier, sipKeys, type SipCarrierOptions, type SipVerdict } from './voice/sip-carrier.ts';
export { VOICES, type Voice } from './voice/voices.ts';
export { CALLS_ANSWER, ROOMS_RECEIVE, VOICE_BLOCK_MINUTES } from './voice/tools.ts';
export { RELAY_ROOMS_PROJECT, RELAY_ROOMS_PROVIDER, ROOMS_SEAM, relayRoomsEvent, relayRoomsEvents, relayRoomsPort } from './voice/relay.ts';

export const DEFAULT_MODELS: ModelChoice = {
  text: 'gemini-3.8-flash',
  image: 'gemini-nano-banana-2.1',
  transcribe: 'gemini-3.8-flash',
  speech: 'gemini-2.5-flash-preview-tts',
  embed: 'text-embedding-005',
  video: 'veo-3.1-generate-001',
};

export const DEFAULT_PRO_MODEL = 'gemini-4-argon';

export const DEFAULT_OWN_MODELS: Readonly<Record<string, Partial<ModelChoice>>> = {
  openai: { text: 'gpt-5-mini', image: 'gpt-image-1', transcribe: 'gpt-4o-mini-transcribe', speech: 'gpt-4o-mini-tts', embed: 'text-embedding-3-small' },
  anthropic: { text: 'claude-haiku-4-5' },
};

export interface AiOptions {
  provider: ModelPort;
  ownProviders: Readonly<Record<string, ModelPort>>;
  models?: Partial<ModelChoice>;
  ownModels?: Readonly<Record<string, Partial<ModelChoice>>>;
  proModel?: string;
  pricing: Pricing | null;
  switches: AiSwitchesPort | null;
  residency?: (accountId: string) => Promise<readonly string[] | null>;
  callsPerReply?: number;
  maxOutputTokens?: number;
  hedgeAfterMs?: number | null;
  cacheTtlMs?: number;
  runtime?: () => Runtime | null;
  mcpServers?: readonly McpServerSpec[];
  mcp?: McpPort | null;
  search?: SearchPort | GroundedSearchPort | null;
  catalog?: () => readonly AnyTool[];
  migrator?: Pool;
  hookBase?: string;
  browsers?: BrowserPort;
  network?: NetworkPort;
  onError?: (error: unknown) => void;
  rooms?: RoomsPort | null;
  roomLogin?: (room: string) => SipLogin | null;
  pools?: { app: Pool };
  files?: { get(place: { accountId: string; subAccountId: string }, key: string): Promise<Buffer | null> };
}

export interface AiModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  gateway: Gateway;
  drain: () => Promise<void>;
  computerTasks: { sweep: () => Promise<void> };
}

export function createAi(options: AiOptions): AiModule {
  for (const kind of ['chat', 'chat-message', 'preview', 'project', 'skill']) registerKindHooks(lineKind(kind), { private: true });
  const gateway = new Gateway({
    provider: options.provider,
    ownProviders: options.ownProviders,
    models: { ...DEFAULT_MODELS, ...options.models },
    ownModels: options.ownModels ?? DEFAULT_OWN_MODELS,
    pro: options.proModel ?? DEFAULT_PRO_MODEL,
    pricing: options.pricing,
    switches: options.switches,
    ...(options.residency === undefined ? {} : { residency: options.residency }),
    callsPerReply: options.callsPerReply ?? 3,
    ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
    ...(options.hedgeAfterMs === undefined ? {} : { hedgeAfterMs: options.hedgeAfterMs }),
    cacheTtlMs: options.cacheTtlMs ?? 24 * 60 * 60 * 1000,
    search: options.search ?? null,
  });
  const settings = settingsTools(gateway);
  const limits = limitTools();
  const routines = routineTools({
    gateway,
    catalog: options.catalog ?? (() => []),
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    ...(options.migrator === undefined ? {} : { migrator: options.migrator }),
    ...(options.hookBase === undefined ? {} : { hookBase: options.hookBase }),
    servers: options.mcpServers ?? [],
  });
  const computer = computerTools({
    gateway,
    ...(options.browsers === undefined ? {} : { browsers: options.browsers }),
    ...(options.network === undefined ? {} : { network: options.network }),
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    ...(options.migrator === undefined ? {} : { migrator: options.migrator }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  const servers = options.mcpServers ?? [];
  const assistant = { gateway, runtime: options.runtime ?? (() => null), servers, ...(options.migrator === undefined ? {} : { migrator: options.migrator }) };
  const agents = agentTools(gateway);
  const runtime = options.runtime ?? (() => null);
  const voice = { gateway, rooms: options.rooms ?? null, app: options.pools?.app ?? null, runtime, ...(options.files ? { files: options.files } : {}), ...(options.roomLogin ? { roomLogin: options.roomLogin } : {}) };
  const agentWork = [...logTools(), ...actionTools({ network: options.network ?? null }), ...runtimeTools({ runtime, servers, testCall: voiceTestCall(voice), switchedOff: async (place) => (await gateway.options.switches?.of(place))?.['live-agents']?.on === false, model: gateway.options.models.text })];
  const knowledge = knowledgeTools({ network: options.network ?? null, gateway });
  return {
    gateway,
    tools: [
      ...gatewayTools(gateway),
      ...draftTools(gateway),
      ...generateTools({ gateway }),
      ...agentRunTools({ gateway, catalog: options.catalog ?? (() => []), servers: options.mcpServers ?? [], runtime: options.runtime ?? (() => null) }),
      ...settings.tools,
      ...usageTools(),
      ...mediaTools(gateway),
      ...searchTools(gateway),
      ...routines.tools,
      ...computer.tools,
      ...limits.tools,
      ...assistantTools(assistant),
      ...projectTools(),
      ...skillTools(),
      ...memoryTools(),
      ...dispatchTools(assistant),
      ...connectorTools({ servers, mcp: options.mcp ?? null }),
      ...agents.tools,
      ...agentWork,
      ...knowledge.tools,
      ...voiceTools(voice),
    ],
    undoTargets: { ...settings.undoTargets, ...limits.undoTargets, ...itemUndoTargets(), ...agents.undoTargets, ...routines.undoTargets, ...knowledge.undoTargets },
    drain: computer.drain,
    computerTasks: { sweep: computer.sweep },
  };
}
