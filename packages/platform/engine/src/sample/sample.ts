// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineTool, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import type { WorkflowDefinitionInput } from '../definition.ts';
import type { SendProvider, SendRequest, SendResult } from '../send.ts';

export const SAMPLE_TRIGGER = 'sample.lead-captured';

export function sampleDefinition(options: { waitSeconds?: number; to?: string } = {}): WorkflowDefinitionInput {
  return {
    format: 1,
    trigger: { event: SAMPLE_TRIGGER },
    steps: [
      { kind: 'tool', tool: 'notes.add', input: { body: 'New lead {{record.id}}', tags: ['lead'] } },
      { kind: 'wait', seconds: options.waitSeconds ?? 1 },
      {
        kind: 'send',
        tool: 'sample-messages.compose',
        input: { recordId: '{{record.id}}', to: options.to ?? '+15550100', text: 'Thanks, we got your details.' },
        purpose: 'transactional',
      },
    ],
  };
}

export function createSampleMessageTool(): AnyTool {
  return defineTool({
    name: 'sample-messages.compose',
    title: 'Compose a sample message',
    description: 'Prepares an SMS for a workflow send step to deliver. Sample only.',
    input: z.object({
      recordId: z.uuid().describe('The Contact the message is for.'),
      to: z.string().min(3).max(64).describe('The phone number to send to.'),
      text: z.string().min(1).max(1600).describe('The message.'),
    }),
    output: z.object({ channel: z.literal('sms'), to: z.string(), body: z.string() }),
    scope: 'sub-account',
    tables: ['activity_log'],
    actionClass: 'irreversible',
    undo: { none: 'A message that went cannot be taken back.' },
    caps: {},
    spends: false,
    permission: { module: 'conversations', action: 'send' },
    principals: ['user', 'workflow', 'workflow-ai-step'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A send is not configuration.' },
    examples: [{ recordId: '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b', to: '+15550100', text: 'Hello' }],
    handler: (input, context) => {
      context.activity.event({
        type: 'sample-messages.requested',
        schemaVersion: 1,
        recordKind: 'contact',
        recordId: input.recordId,
        data: { channel: 'sms' },
      });
      return Promise.resolve({ channel: 'sms' as const, to: input.to, body: input.text });
    },
  });
}

export interface MemoryProvider extends SendProvider {
  readonly accepted: SendRequest[];
  fail(...faults: ('refuse' | 'timeout-after-accept' | 'cut-before-accept')[]): void;
}

export function createMemoryProvider(): MemoryProvider {
  const accepted: SendRequest[] = [];
  const faults: ('refuse' | 'timeout-after-accept' | 'cut-before-accept')[] = [];
  return {
    accepted,
    retryWithoutReceipt: true,
    fail(...next) {
      for (const item of next) faults.push(item);
    },
    send(request, { mayWrite }): Promise<SendResult> {
      if (!mayWrite()) return Promise.resolve({ status: 'not_written' });
      const fault = faults.shift();
      if (fault === 'refuse') return Promise.resolve({ status: 'refused', reason: 'The number cannot receive SMS.' });
      if (fault === 'cut-before-accept') return Promise.resolve({ status: 'uncertain' });
      accepted.push(request);
      if (fault === 'timeout-after-accept') return Promise.resolve({ status: 'uncertain' });
      return Promise.resolve({ status: 'sent', providerId: `msg-${accepted.length}` });
    },
    lookup(ref) {
      return Promise.resolve(accepted.some((request) => request.ref === ref));
    },
  };
}
