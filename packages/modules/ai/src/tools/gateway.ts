// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, takeDue } from '@mados/engine';
import { changed, dbOf, invalid, json, kept } from '@mados/record-core';
import { estimateAt, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { CALL_KIND, IMAGE_ITEM, TOKENS_ITEM, TOKENS_PRO_ITEM, TURN_CLOSE_TOOL, TURN_REST_EVENT, VIDEO_ITEM, VIDEO_SECONDS, type Gateway } from '../gateway.ts';
import { AiUsage, GatewayInput, MODULE, ModelReply, REPLY_ESTIMATE, aiTool } from './shapes.ts';

export const GATEWAY_TOOL = 'ai.gateway.call';

const EXAMPLE = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

export function gatewayTools(gateway: Gateway): AnyTool[] {
  const call = aiTool({
    name: GATEWAY_TOOL,
    title: 'Call an AI model',
    description:
      "Sends messages (and any tools offered or files attached) to an AI model through the one gateway: the Sub-account's own key when it connected one, else our model, in the first region that answers; at Account scope our model, on the Account's own Wallet balance. The Wallet holds the cost before the call and is charged what was used; a `turn` shares one hold across several calls, and one left open is charged once it has rested an hour. Refused when the feature named is switched off, or when the Wallet cannot cover it.",
    input: GatewayInput,
    output: z.object({ callId: z.uuid(), reply: ModelReply, usage: AiUsage }),
    tables: ['ai_calls', 'ai_cache'],
    scope: 'either',
    actionClass: 'irreversible',
    undo: { none: 'A model call cannot be taken back; what it cost stays charged.', leaves: [CALL_KIND] },
    spends: {
      estimate: (input, price) =>
        estimateAt(price, [input.kind === 'video' ? [VIDEO_ITEM, input.seconds ?? VIDEO_SECONDS] : input.kind === 'image' ? [IMAGE_ITEM, 1] : [input.tier === 'pro' ? TOKENS_PRO_ITEM : TOKENS_ITEM, 1]], REPLY_ESTIMATE),
    },
    permission: { module: MODULE, action: 'create' },
    examples: [{ feature: 'drafting', messages: [{ role: 'user', content: 'Write one short sentence welcoming a new member.' }] }],
    handler: async (input, context) => {
      const answer = await gateway.call(context, {
        feature: input.feature,
        messages: input.messages,
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.tools === undefined ? {} : { tools: input.tools.map((t) => ({ name: t.name, ...(t.description === undefined ? {} : { description: t.description }), ...(t.inputSchema === undefined ? {} : { inputSchema: t.inputSchema }) })) }),
        ...(input.files === undefined ? {} : { files: input.files.map((f) => ({ contentType: f.contentType, contentBase64: f.contentBase64, ...(f.name === undefined ? {} : { name: f.name }) })) }),
        ...(input.agent === undefined ? {} : { agent: input.agent }),
        ...(input.turn === undefined ? {} : { turn: { id: input.turn.id, maxCalls: input.turn.maxCalls } }),
        ...(input.tier === undefined ? {} : { tier: input.tier }),
        ...(input.cacheSource === undefined ? {} : { cacheSource: input.cacheSource }),
        ...(input.voice === undefined ? {} : { voice: input.voice }),
        ...(input.seconds === undefined ? {} : { seconds: input.seconds }),
        ...(input.responseSchema === undefined ? {} : { responseSchema: input.responseSchema }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      });
      return answer;
    },
  });

  const close = aiTool({
    name: TURN_CLOSE_TOOL,
    title: 'Charge a model turn left open',
    description:
      "For the platform's timers only: a turn whose last model call asked for a tool and that no call followed for an hour is closed, and what its calls used settles its Wallet hold, as a turn's last call does.",
    input: DueEvent,
    output: z.object({ closed: z.boolean() }),
    tables: ['ai_calls'],
    actionClass: 'irreversible',
    undo: { none: 'What a turn used stays charged.' },
    principals: ['system'],
    settles: true,
    permission: { module: MODULE, action: 'create' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'Charging for model calls, not setup.' },
    examples: [{ eventId: EXAMPLE, type: TURN_REST_EVENT, recordKind: null, recordId: null, data: { turnKey: EXAMPLE }, activityId: null, occurredAt: '2026-11-09T09:00:00.000Z' }],
    handler: async (input, context) => {
      if (!(await takeDue(dbOf(context), input.eventId))) return kept(context, { closed: false });
      const turnKey = z.uuid().safeParse(input.data['turnKey']);
      if (!turnKey.success) return kept(context, { closed: false });
      if ((await gateway.closeTurn(context, turnKey.data)) !== 'closed') return kept(context, { closed: false });
      changed(context, CALL_KIND, turnKey.data, { value: json({ turnOpen: true }), version: 1 }, { value: json({ turnOpen: false, closedBy: 'rest' }), version: 2 });
      return { closed: true };
    },
  });
  const settle = aiTool({
    name: 'ai.turns.settle',
    title: 'Settle a held model turn',
    description:
      "Only as part of drafting a project with AI (or undoing an AI studio ask that went on as a run): settles a held turn (its model calls shared one Wallet hold and no answer ended it). With charge, what its calls used is charged once, as a turn's last call is; without, the hold is released with nothing charged and its calls are waived (a draft that stopped or was discarded). With callId and no charge, that one call of the turn alone is waived (the answer of a step that lost its run): the turn stays held, and is charged without it.",
    input: z.object({ turnId: z.string().min(1).max(200), charge: z.boolean(), callId: z.uuid().optional() }),
    output: z.object({ settled: z.enum(['charged', 'dropped']).nullable() }),
    tables: ['ai_calls', 'engine.scheduled_event'],
    actionClass: 'irreversible',
    undo: { none: 'A turn charged stays charged, and one dropped stays free.' },
    permission: { module: MODULE, action: 'create' },
    nestedIn: ['sites.projects.generate', 'sites.generations.step', 'sites.generations.finish', 'sites.generations.discard', 'activity-log.undo'],
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'Charging for model calls, not setup.' },
    examples: [{ turnId: 'sites.generation:00000000-0000-7000-8000-000000000000:1', charge: true }],
    handler: async (input, context) => {
      if (input.callId !== undefined && input.charge) throw invalid('callId', 'One call of a turn can only be waived: leave charge off with callId.');
      const done = await gateway.settleTurn(context, input.turnId, input.charge, input.callId);
      if (done === null) return kept(context, { settled: null });
      if (input.callId !== undefined) {
        changed(context, CALL_KIND, input.callId, { value: json({ waived: false }), version: 1 }, { value: json({ waived: true }), version: 2 });
        return { settled: done.settled };
      }
      changed(context, CALL_KIND, done.turnKey, { value: json({ turnOpen: true }), version: 1 }, { value: json({ turnOpen: false, closedBy: done.settled }), version: 2 });
      return { settled: done.settled };
    },
  });
  return [call, close, settle];
}
